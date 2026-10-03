import { Vec3 } from 'vec3'
import type { BotBody } from '../actuators/ActionDispatcher.ts'
import { freeSlots, junkToToss, type Reserved } from '../actuators/Inventory.ts'
import { amounts, blockName, BuildCommands } from '../build/BuildCommands.ts'
import type { BuildHands } from '../build/BuildHands.ts'
import { BuildJob } from '../build/BuildJob.ts'
import { BuildPlanner } from '../build/BuildPlanner.ts'
import { CellStatus, type Site } from '../build/Site.ts'
import type { BlockClassifier } from '../perception/BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'
import type { ExcavationPayload } from '../modes/ExcavationMode.ts'
import type { InteractionPayload, P3 } from '../modes/InteractionMode.ts'
import type { WayfindingPayload } from '../modes/WayfindingMode.ts'
import { type Blackboard, Mode, type TaskComplete } from './Blackboard.ts'
import { COOKED, GROUPS, ItemKnowledge, matches, MEAT_OF, type MiningSource, UNSAFE_FOOD } from './ItemKnowledge.ts'
import type { CombatPayload, ModeDesignator, ModeRequest } from './ModeDesignator.ts'
import type { GoalSpec, InstructionContext, InstructionPlanner } from './planners/InstructionPlanner.ts'
import type { PreyGuard } from './PreyGuard.ts'
import { RulePlanner } from './planners/RulePlanner.ts'
import { Resolver, type Step } from './Resolver.ts'

/** Consecutive chunk hops without getting 4+ blocks closer before a destination is abandoned. */
const MAX_STALE_HOPS = 3
/** Consecutive failed tasks on one goal before the planner is asked for advice. */
const ADVISE_AFTER_FAILURES = 4
/** Give up on a goal after this many failures (advice included). */
const MAX_GOAL_FAILURES = 12
/** How far to look for ores / stone. */
const ORE_SEARCH = 128
const STONE_SEARCH = 48
const TREE_SEARCH = 64
/** Walk on the surface first when the target is further than this horizontally. */
const WALK_FIRST = 10
/** Overworld level where each ore is most common: where to strip-mine when none is in sight. */
const ORE_LEVELS: Array<[RegExp, number]> = [
  [/diamond|redstone/, -58], [/gold/, -16], [/lapis/, 0], [/iron|emerald/, 16], [/copper|coal/, 48],
]
/** Length of one strip-mine leg; a new leg continues from wherever the last one ended. */
const PROSPECT_LEG = 32
/** While strip-mining, how close a newly uncovered ore must be to break off and mine it. */
const PROSPECT_SPOT = 24
/** With nothing to eat, go and get food once the food bar is this low (of 20). */
const HUNT_AT_FOOD = 12
/** Eat anything safe, raw meat included, at or below this. */
const STARVING = 6
/** Meat to bring back per food run (a cow drops 1-3 beef). */
const FOOD_RUN = 5
/** How far to look for animals, and when to stop walking and start the chase. */
const HUNT_SEARCH = 48
const HUNT_CLOSE = 8
/** Leave an animal that got away alone for this long (ticks). */
const PREY_AVOID_TICKS = 1200
/** While working, drop the junk once this few inventory slots are left (at most every TIDY_EVERY ticks). */
const TIDY_AT = 2
const TIDY_EVERY = 400

export interface Goal extends GoalSpec {
  done: boolean
  failures: number
  /** Added by ORC_AI itself (a food run), not asked for by the player. */
  auto?: 'food'
}

/** Preset used when ORC_AI runs autonomously with no player goals. */
export const DEFAULT_GOALS: GoalSpec[] = [
  { item: 'wooden_pickaxe', count: 1 },
  { item: 'stone_pickaxe', count: 1 },
  { item: 'iron_pickaxe', count: 1 },
  { item: 'diamond', count: 3 },
]

/** One-shot instruction from outside (RPC bridge), executed before goals. */
export type Directive =
  | { type: 'goto'; x: number; z: number; arriveRadius?: number }
  | { type: 'mine'; x: number; y: number; z: number }
  | { type: 'harvest_tree' }
  | { type: 'explore' }
  | { type: 'idle' }

export interface OrchestratorOptions {
  /** Work through DEFAULT_GOALS when the player has not set any (default false: wait for instructions). */
  autonomous?: boolean
  planner?: InstructionPlanner
  /** Strategic loop period in ticks (default 20 = 1 Hz). */
  periodTicks?: number
  /** Sends a chat line to the player(s). */
  say?: (msg: string) => void
  /** Decides which animals are fair game; without one every animal is (no world to check builds against). */
  guard?: PreyGuard
  /**
   * Go and get food when hungry even with no goals (default true). Off for a
   * body the player shares: while the agent is idle, the player is playing.
   */
  feedWhenIdle?: boolean
  /** A body that can show and track schematic build sites (the mod): enables /chimera build. */
  build?: BuildHands
  /** The world as the agent sees it, for planning builds. */
  world?: { voxels: VoxelSource; classifier: BlockClassifier }
}

interface Inflight {
  taskId: string
  req: ModeRequest
  goal: Goal | null
  /** What the task was for, used to blacklist targets on failure. */
  target?: { x: number; y: number; z: number; walk?: boolean }
  /** A strip-mining leg: block ids that, once uncovered nearby, end the leg early. */
  prospect?: number[]
  /** A hunt (walking to or fighting an animal): the animal's entity id. */
  prey?: number
  /** A step of the build job. */
  build?: boolean
}

type Request = ModeRequest & { target?: Inflight['target']; prospect?: number[]; prey?: number; build?: boolean }

/**
 * ORC_AI: the slow (1 Hz) strategic loop. It never touches controls; it
 * keeps an ordered goal list, asks the Resolver for the next concrete step,
 * turns that into a ModeRequest, and reacts to TASK_COMPLETE.
 *
 * Player instructions arrive as free text (chat, stdin, RPC) and are turned
 * into goals by an InstructionPlanner (Gemini, or the offline rule parser).
 * When a goal keeps failing, the planner is asked for advice (explore, skip,
 * retry, abort) instead of looping forever.
 */
export class Orchestrator {
  goals: Goal[] = []
  autonomous: boolean
  /** The player took control back: start nothing new until resumed (goals are kept). */
  paused = false
  planner: InstructionPlanner
  readonly knowledge: ItemKnowledge
  private readonly resolver: Resolver
  private directive: Directive | null = null
  private inflight: Inflight | null = null
  private wake = true
  private seq = 0
  private lastEat = -Infinity
  private lastTidy = -Infinity
  private exploreHeading = Math.random() * Math.PI * 2
  private prospectHeading = Math.floor(Math.random() * 4) * (Math.PI / 2)
  /** Targets that failed recently: key -> tick until which to avoid. */
  private readonly avoid = new Map<string, number>()
  /** Targets the surface walk could not reach: excavate to them directly next time. */
  private readonly walkFailed = new Set<string>()
  private hop: { key: string; best: number; stale: number } | null = null
  /** The player being fought on the player's say-so (/chimera pvp <name>). */
  private duel: string | null = null
  private advising = false
  /** The planner advised exploring: the next gather step wanders instead of searching. */
  private forceExplore = false
  private readonly period: number
  private readonly say: (msg: string) => void
  private lastBlocked = ''
  private readonly guard: PreyGuard | null
  private readonly feedWhenIdle: boolean
  /** A hunted animal died here: pick up its drops next. */
  private collectAt: P3 | null = null
  /** Animals that got away: entity id -> tick until which to leave them be. */
  private readonly avoidPrey = new Map<number, number>()
  /** Protected animals already reported, so the log says it once. */
  private readonly spared = new Set<number>()
  /** /chimera build ...: schematics and their ghost. Null on a body that cannot build. */
  readonly build: BuildCommands | null
  private readonly buildHands: BuildHands | null
  private readonly world: OrchestratorOptions['world'] | null
  /** The build in progress (after /chimera build go), if any. */
  private buildJob: BuildJob | null = null

  constructor(
    private readonly bot: BotBody,
    private readonly bb: Blackboard,
    private readonly designator: ModeDesignator,
    opts: OrchestratorOptions = {},
  ) {
    this.autonomous = opts.autonomous ?? false
    this.knowledge = ItemKnowledge.for(bot.version)
    this.planner = opts.planner ?? new RulePlanner(this.knowledge)
    this.period = opts.periodTicks ?? 20
    this.say = opts.say ?? ((m) => bb.info(`say: ${m}`))
    this.guard = opts.guard ?? null
    this.feedWhenIdle = opts.feedWhenIdle ?? true
    this.resolver = new Resolver(this.knowledge, {
      inventory: () => bot.inventory.items().map((i) => ({ name: i.name, count: i.count })),
      nearby: (b) => !!bot.findBlock({ matching: bot.registry.blocksByName[b].id, maxDistance: 4 }),
    })
    this.buildHands = opts.build ?? null
    this.world = opts.world ?? null
    this.build = opts.build
      ? new BuildCommands({
          hands: opts.build,
          me: () => ({ position: bot.entity.position, yaw: bot.entity.yaw }),
          have: (item) => this.resolver.count(item),
          canGet: (item, count) => this.resolver.next(item, count).kind !== 'blocked',
          say: (m) => this.say(m),
          start: (site) => this.startBuild(site),
          stop: () => this.stopBuild('Build stopped.'),
          clear: (site, all) => this.startClear(site, all),
          blockName: (text) => blockName(text, (n) => n !== 'air' && !!bot.registry.blocksByName[n]),
        })
      : null
    bb.bus.on('TASK_COMPLETE', (e) => this.onComplete(e))
  }

  /* ------------------------------ inputs ------------------------------ */

  /** Free-text instruction from a player. Resolves to the reply that was sent. */
  async instruct(text: string, from = 'player'): Promise<string> {
    this.bb.info(`instruction from ${from}: ${text}`)
    if (/^\s*pvp(\s|$)/i.test(text)) return this.pvp(text.trim().replace(/^pvp\s*/i, ''))
    if (BuildCommands.matches(text)) {
      // schematic commands take file names literally and answer at once: no planner
      if (this.build) return this.build.handle(text)
      const reply = 'Building from a schematic needs the Chimera Body mod (pnpm start:mod).'
      this.say(reply)
      return reply
    }
    const plan = await this.planner.interpret(text, this.context(from))
    switch (plan.action) {
      case 'stop':
        this.goals = []
        this.directive = null
        this.duel = null
        this.stopBuild('')
        this.designator.cancelAll(`stop from ${from}`)
        this.inflight = null
        break
      case 'status':
        plan.reply = plan.reply || this.status()
        break
      case 'come': {
        const p = this.bot.players?.[from]?.entity?.position
        if (p) this.setDirective({ type: 'goto', x: p.x, z: p.z, arriveRadius: 2 })
        else plan.reply = `I can't see you, ${from}.`
        break
      }
      case 'goto':
        if (plan.x !== undefined && plan.z !== undefined) this.setDirective({ type: 'goto', x: plan.x, z: plan.z })
        break
      case 'explore':
        this.setDirective({ type: 'explore' })
        break
      case 'set_goals':
      case 'append_goals': {
        const fresh = plan.goals.map((g) => ({ ...g, done: false, failures: 0 }))
        if (this.buildJob && !this.buildJob.finished) this.stopBuild('Pausing the build for that. /chimera build go picks it up again.')
        if (plan.action === 'set_goals') {
          this.goals = fresh
          if (this.inflight?.goal) {
            this.designator.cancelAll('new goals')
            this.inflight = null
          }
        } else this.goals.push(...fresh)
        break
      }
      default:
        break
    }
    this.wake = true
    if (plan.reply) this.say(plan.reply)
    return plan.reply
  }

  setGoals(goals: GoalSpec[]): void {
    this.goals = goals.map((g) => ({ ...g, done: false, failures: 0 }))
    this.wake = true
  }

  setDirective(d: Directive): void {
    this.directive = d
    this.wake = true
    if (d.type === 'idle') {
      this.designator.cancelAll('directive: idle')
      this.inflight = null
    }
  }

  status(): string {
    const open = this.goals.filter((g) => !g.done)
    if (open.length === 0) return `Idle at ${fmt(this.bot.entity.position)}. No goals.`
    const g = open[0]
    return `Working on ${g.count} ${g.item} (have ${this.resolver.count(g.item)}): ${this.bb.objectiveDetail ?? '...'} — ${this.bb.mode}.`
  }

  context(from = 'player'): InstructionContext {
    return {
      botName: this.bot.username ?? 'Chimera',
      from,
      position: { x: Math.floor(this.bot.entity.position.x), y: Math.floor(this.bot.entity.position.y), z: Math.floor(this.bot.entity.position.z) },
      health: this.bot.health,
      food: this.bot.food,
      inventory: this.bb.inventory,
      goals: this.goals.map(({ item, count, done }) => ({ item, count, done })),
      mode: this.bb.mode,
      recentLog: this.bb.log.slice(-8).map((l) => l.msg),
    }
  }

  /* ------------------------------ loop ------------------------------ */

  tick(): void {
    const tick = this.bb.tick
    if (!this.wake && tick % this.period !== 0) return
    this.wake = false
    if (this.paused) return
    if (this.inflight?.prospect && this.spotted(this.inflight.prospect)) {
      // the tunnel uncovered what we came for: stop digging the leg and go get it
      this.bb.info('ORC: ore uncovered while strip-mining')
      this.inflight = null
      this.designator.cancelAll('ore uncovered')
    }
    if (this.designator.mode === Mode.COMBAT || this.inflight || this.advising) return

    // survival first. Health only regenerates on a (nearly) full food bar, so eat after a fight too
    const hungry = this.bot.food <= 14
    const hurt = this.bot.health <= 12 && this.bot.food < 20
    if ((hungry || hurt) && tick - this.lastEat > 200 && this.hasFood() && !this.savingMeatToCook()) {
      this.lastEat = tick
      this.issueRequest({ mode: Mode.INTERACTION, payload: { action: 'eat' } satisfies InteractionPayload, cause: hungry ? 'hungry' : 'eating to heal' }, null)
      return
    }

    // keep room for what it is out to get: drop the junk before the inventory is full
    const busy = this.goals.some((g) => !g.done) || !!this.buildJob
    if (busy && freeSlots(this.bot) <= TIDY_AT && tick - this.lastTidy > TIDY_EVERY && junkToToss(this.bot, this.reserved()).length > 0) {
      this.lastTidy = tick
      this.issueRequest({ mode: Mode.INTERACTION, payload: { action: 'tidy' } satisfies InteractionPayload, cause: 'make room in the inventory' }, null)
      return
    }

    // an animal just died: pick up what it dropped before anything else
    if (this.collectAt) {
      const at = this.collectAt
      this.collectAt = null
      this.issueRequest({ mode: Mode.INTERACTION, payload: { action: 'collect', ...at, radius: 6 } satisfies InteractionPayload, cause: 'pick up the drops' }, null)
      return
    }

    // nothing to eat and getting hungry: a food run goes ahead of every other goal
    const working = this.goals.some((g) => !g.done)
    if (this.bot.food <= HUNT_AT_FOOD && !this.hasFood() && (working || this.feedWhenIdle) && !this.goals.some((g) => g.auto === 'food' && !g.done)) {
      const run = this.foodRun()
      this.goals.unshift({ ...run, done: false, failures: 0, auto: 'food' })
      this.say(`I'm getting hungry and have nothing to eat, so I'm getting ${run.count} ${run.item.replace(/_/g, ' ')} first.`)
    }

    if (this.directive) {
      const req = this.fromDirective(this.directive)
      this.directive = null
      if (req) this.issueRequest(req, null)
      return
    }

    if (this.buildJob) {
      const req = this.buildJob.next()
      if (this.buildJob.finished) this.buildJob = null
      if (req) {
        this.issueRequest({ ...req, build: true }, null)
        return
      }
      if (this.buildJob) return // waiting on the body
    }

    if (this.goals.length === 0 && this.autonomous) this.setGoals(DEFAULT_GOALS)
    const goal = this.goals.find((g) => !g.done)
    if (!goal) {
      if (this.goals.length > 0) {
        const asked = this.goals.filter((g) => !g.auto)
        if (asked.length > 0) this.say(`Done: ${asked.map((g) => `${g.count} ${g.item}`).join(', ')}.`)
        this.goals = []
        this.bb.objective = null
        this.bb.objectiveDetail = null
      }
      return
    }
    this.bb.objective = `${goal.count} ${goal.item}`
    const step = this.resolver.next(goal.item, goal.count)
    if (step.kind === 'have') {
      goal.done = true
      goal.failures = 0
      this.bb.info(`goal met: ${goal.count} ${goal.item}`)
      if (this.goals.some((g) => !g.done)) this.say(`Got ${goal.count} ${goal.item}.`)
      this.wake = true
      return
    }
    if (step.kind === 'blocked') {
      this.bb.objectiveDetail = `blocked: ${step.reason}`
      if (this.lastBlocked !== step.reason) {
        this.lastBlocked = step.reason
        this.bb.warn(`goal ${goal.item} blocked: ${step.reason}`)
      }
      this.fail(goal, step.reason)
      return
    }
    const req = this.execute(step, goal)
    if (req) this.issueRequest(req, goal)
  }

  /** Map a resolver step onto a mode request. */
  private execute(step: Exclude<Step, { kind: 'have' } | { kind: 'blocked' }>, goal: Goal): Request | null {
    switch (step.kind) {
      case 'craft':
        return { mode: Mode.INTERACTION, payload: { action: 'craft', item: step.item, count: step.count, table: step.table } satisfies InteractionPayload, cause: `craft ${step.count}x ${step.item}` }
      case 'smelt':
        return { mode: Mode.INTERACTION, payload: { action: 'smelt', input: step.input, output: step.output, count: step.count } satisfies InteractionPayload, cause: `smelt ${step.count} ${step.input}` }
      case 'gather':
        if (GROUPS.log(step.key)) return this.chopTree(step.key === 'log' ? undefined : step.key)
        return this.mine(step.key, step.source)
      case 'hunt':
        return this.hunt(step.item, step.mobs, goal)
    }
  }

  private issueRequest(req: Request, goal: Goal | null): void {
    const taskId = `t${++this.seq}`
    const { target, prospect, prey, build, ...clean } = req
    this.inflight = { taskId, req: { ...clean, taskId }, goal, target, prospect, prey, build }
    this.bb.objectiveDetail = req.cause
    this.bb.info(`ORC -> ${req.mode} [${taskId}] ${req.cause}`)
    this.designator.request({ ...clean, taskId })
  }

  private onComplete(e: TaskComplete): void {
    const cur = this.inflight
    if (!cur || e.taskId !== cur.taskId) return
    this.inflight = null
    this.wake = true
    this.bb.info(`ORC <- ${e.mode} [${e.taskId}] ${e.reason}${e.detail?.error ? `: ${e.detail.error}` : ''}`)
    const dropped = e.detail?.dropped as string[] | undefined
    if (dropped?.length) this.say(`My inventory was full, so I dropped ${dropped.join(' and ')} to make room.`)
    if (this.duel && cur.req.mode === Mode.COMBAT) {
      const name = this.duel
      this.duel = null
      if (e.reason === 'TARGET_NEUTRALIZED') this.say(`I won the fight with ${name}.`)
      else if (e.reason === 'FLED') this.say(`I'm low on health with nothing left to eat, so I backed out of the fight with ${name}.`)
      else if (e.reason === 'TARGET_LOST') this.say(`${name} got away (out of sight, or more than 32 blocks off).`)
      return
    }
    if (cur.build) {
      this.buildJob?.done(e)
      if (e.reason === 'CHUNK_EDGE_REACHED' || e.mode === Mode.CONSTRUCTION) return
    }

    if (cur.prey !== undefined) {
      // a hunt: the walk ends wherever the animal has wandered to, so plan afresh from there
      if (cur.req.mode === Mode.COMBAT && e.reason === 'TARGET_NEUTRALIZED') {
        this.collectAt = (e.detail?.at as P3 | null) ?? null
        if (cur.goal) cur.goal.failures = 0
        return
      }
      if (e.reason === 'TARGET_LOST' || e.reason === 'UNREACHABLE' || e.reason === 'FAILED') {
        this.avoidPrey.set(cur.prey, this.bb.tick + PREY_AVOID_TICKS)
        if (cur.goal) this.fail(cur.goal, `the animal got away (${e.reason})`)
      }
      return
    }
    if (e.reason === 'CHUNK_EDGE_REACHED' && cur.req.mode === Mode.WAYFINDING) {
      if (this.progressing(cur.req.payload as WayfindingPayload)) {
        const cause = cur.req.cause.endsWith(' (next chunk)') ? cur.req.cause : `${cur.req.cause} (next chunk)`
        this.issueRequest({ ...cur.req, cause, target: cur.target }, cur.goal)
        return
      }
      this.markFailed(cur, 'wayfinding stalled')
      return
    }
    if (cur.req.mode === Mode.WAYFINDING) this.hop = null
    const failed = e.reason === 'UNREACHABLE' || e.reason === 'FAILED' || e.reason === 'CANCELLED'
    if (failed && cur.prospect) this.prospectHeading += Math.PI / 2 // blocked (lava, bedrock...): try another direction
    if (failed && e.reason !== 'CANCELLED') this.markFailed(cur, String(e.detail?.error ?? e.detail?.why ?? e.reason))
    else if (!failed && cur.goal) cur.goal.failures = 0
  }

  /**
   * /chimera pvp <player>: fight a player named here (it never picks a fight
   * with a player by itself); /chimera pvp off ends it. It fights as the
   * player's own character, so it is the player fighting them.
   */
  private pvp(arg: string): string {
    const reply = (m: string) => {
      this.say(m)
      return m
    }
    if (!arg) return reply('/chimera pvp <player> fights them as you; /chimera pvp off stops. While working for you, it also fights back when a player hits it.')
    if (/^(off|stop|cancel|end)$/i.test(arg)) {
      if (!this.duel) return reply('Not fighting anyone.')
      this.duel = null
      this.designator.cancelAll('fight stopped')
      this.inflight = null
      return reply('Stopped fighting.')
    }
    const me = this.bot.username
    const names = Object.keys(this.bot.players ?? {}).filter((n) => n !== me && this.bot.players[n]?.entity)
    const want = arg.toLowerCase()
    const starts = names.filter((n) => n.toLowerCase().startsWith(want))
    const name = names.find((n) => n.toLowerCase() === want) ?? (starts.length === 1 ? starts[0] : undefined)
    if (!name) return reply(starts.length > 1 ? `Which one: ${starts.join(', ')}?` : `I can't see ${arg} nearby.`)
    const target = this.bot.players[name].entity!
    this.designator.cancelAll(`fight with ${name}`)
    this.inflight = null
    this.duel = name
    this.issueRequest({ mode: Mode.COMBAT, payload: { targetId: target.id, cause: 'duel' } satisfies CombatPayload, cause: `fight ${name}` }, null)
    return reply(`Fighting ${name}. /chimera pvp off stops it.`)
  }

  /** Is the current chunk-by-chunk walk still closing the distance? */
  private progressing(t: WayfindingPayload): boolean {
    const p = this.bot.entity.position
    const dist = Math.hypot(t.x - p.x, t.z - p.z)
    const k = `${t.x},${t.z}`
    if (!this.hop || this.hop.key !== k) this.hop = { key: k, best: Infinity, stale: 0 }
    if (dist < this.hop.best - 4) {
      this.hop.best = dist
      this.hop.stale = 0
      return true
    }
    if (++this.hop.stale >= MAX_STALE_HOPS) {
      this.bb.warn(`walk to ${t.x.toFixed(0)},${t.z.toFixed(0)} stalled at ${dist.toFixed(1)} blocks`)
      this.hop = null
      return false
    }
    return true
  }

  private markFailed(cur: Inflight, why: string): void {
    const t = cur.target
    if (t) {
      if (t.walk) this.walkFailed.add(key(t.x, t.y, t.z))
      else this.avoid.set(key(t.x, t.y, t.z), this.bb.tick + 6000)
    }
    if (cur.goal) this.fail(cur.goal, why)
  }

  private fail(goal: Goal, why: string): void {
    goal.failures++
    if (goal.failures >= MAX_GOAL_FAILURES) {
      goal.done = true
      this.say(`Giving up on ${goal.count} ${goal.item}: ${why}`)
      return
    }
    if (goal.failures % ADVISE_AFTER_FAILURES === 0 && this.planner.advise && !this.advising) {
      this.advising = true
      // nothing runs until the answer comes (agy takes up to half a minute): say so, or it looks switched off
      this.say(`I keep failing to get ${goal.item.replace(/_/g, ' ')} (${why}). Thinking about what to try instead...`)
      this.bb.objectiveDetail = 'thinking about what to try instead'
      this.planner
        .advise(goal, why, this.context())
        .then((a) => {
          if (a.reply) this.say(a.reply)
          if (a.action === 'skip_goal') goal.done = true
          else if (a.action === 'abort_all') {
            this.goals = []
            this.designator.cancelAll('planner advised abort')
          } else if (a.action === 'goto' && a.x !== undefined && a.z !== undefined) this.setDirective({ type: 'goto', x: a.x, z: a.z })
          else if (a.action === 'explore') this.forceExplore = true
        })
        .catch(() => {})
        .finally(() => {
          this.advising = false
          this.wake = true
        })
    }
  }

  /* ------------------------------ executors ------------------------------ */

  /** Chop the nearest tree; `kind` ("oak_log") limits it to one wood. */
  private chopTree(kind?: string): Request {
    if (this.takeForceExplore()) return this.explore('advised to explore')
    const reg = this.bot.registry
    const logIds = reg.blocksArray.filter((b) => (kind ? b.name === kind : GROUPS.log(b.name) && !b.name.startsWith('stripped_'))).map((b) => b.id)
    const pos = this.bot.entity.position
    const candidates = this.bot
      .findBlocks({ matching: logIds, maxDistance: TREE_SEARCH, count: 64 })
      .filter((p) => !this.avoided(p))
      .map((p) => this.trunkBase(p))
      .filter((b): b is Vec3 => b !== null && !this.avoided(b))
      .sort((a, b) => a.distanceTo(pos) - b.distanceTo(pos))
    const base = candidates[0]
    if (!base) return this.explore(kind ? `no ${kind.replace(/_(log|stem)$/, '')} trees nearby` : 'no trees nearby')
    const trunk: Vec3[] = []
    for (let p = base.clone(); this.isLog(p) && trunk.length < 10; p = p.offset(0, 1, 0)) trunk.push(p)
    const target = { x: base.x, y: base.y, z: base.z }
    const horiz = Math.hypot(base.x + 0.5 - pos.x, base.z + 0.5 - pos.z)
    if (horiz > 2.2 || Math.abs(base.y - Math.floor(pos.y + 1e-3)) > 1) {
      // walking could not get there (leaves, a bush or another tree in the way): dig a way through instead
      if (this.walkFailed.has(key(base.x, base.y, base.z))) {
        return {
          mode: Mode.EXCAVATION,
          payload: { ...target, label: 'tree', approach: true } satisfies ExcavationPayload,
          cause: `dig a way to the tree at ${fmt(base)}`,
          target,
        }
      }
      return {
        mode: Mode.WAYFINDING,
        payload: { x: base.x + 0.5, z: base.z + 0.5, y: base.y, arriveRadius: 1.8, label: 'tree' } satisfies WayfindingPayload,
        cause: `walk to tree at ${fmt(base)}`,
        target: { ...target, walk: true },
      }
    }
    return {
      mode: Mode.INTERACTION,
      payload: { action: 'harvest', blocks: trunk.map((p) => ({ x: p.x, y: p.y, z: p.z })), collect: true } satisfies InteractionPayload,
      cause: `chop ${trunk.length} logs at ${fmt(base)}`,
      target,
    }
  }

  /** Lowest log of the trunk containing p, if that trunk stands on the ground. */
  private trunkBase(p: Vec3): Vec3 | null {
    let base = p.clone()
    while (this.isLog(base.offset(0, -1, 0))) base = base.offset(0, -1, 0)
    const under = this.bot.blockAt(base.offset(0, -1, 0))
    if (!under || under.boundingBox !== 'block' || under.name.includes('leaves')) return null // floating remnant
    return base
  }

  private mine(key_: string, source: MiningSource): Request {
    if (this.takeForceExplore()) return this.explore('advised to explore')
    const reg = this.bot.registry
    const ids = source.blocks.map((n) => reg.blocksByName[n]?.id).filter((id): id is number => id !== undefined)
    const pos = this.bot.entity.position
    const isOre = source.blocks.some((b) => b.endsWith('_ore') || b === 'ancient_debris')
    const found = this.bot.findBlocks({ matching: ids, maxDistance: isOre ? ORE_SEARCH : STONE_SEARCH, count: isOre ? 96 : 48 })
    const cost = (p: Vec3) => Math.hypot(p.x - pos.x, p.z - pos.z) + 2.5 * Math.abs(p.y - pos.y)
    const target = found
      .filter((p) => !this.avoided(p) && !this.touches(p, ['lava']))
      .sort((a, b) => cost(a) - cost(b) || Number(this.exposed(b)) - Number(this.exposed(a)))[0]
    if (!target) return isOre ? this.prospect(key_, source, ids) : this.explore(`no ${key_} within ${STONE_SEARCH}`)
    const t = { x: target.x, y: target.y, z: target.z }
    const horiz = Math.hypot(target.x + 0.5 - pos.x, target.z + 0.5 - pos.z)
    if (horiz > WALK_FIRST && !this.walkFailed.has(key(t.x, t.y, t.z)) && pos.y > target.y - 4) {
      return {
        mode: Mode.WAYFINDING,
        payload: { x: target.x + 0.5, z: target.z + 0.5, arriveRadius: 4, label: key_ } satisfies WayfindingPayload,
        cause: `walk toward ${key_} at ${fmt(target)}`,
        target: { ...t, walk: true },
      }
    }
    return {
      mode: Mode.EXCAVATION,
      payload: { ...t, label: key_ } satisfies ExcavationPayload,
      cause: `mine ${key_} at ${fmt(target)} (${Math.round(cost(target))} away)`,
      target: t,
    }
  }

  /**
   * No ore in sight (or only buried ones, when the body only reports what a
   * player could see): strip-mine. Staircase down to the level where the ore
   * is most common, then tunnel along it in legs; every block the tunnel
   * uncovers is visible, and tick() breaks off a leg as soon as a target shows.
   */
  private prospect(key_: string, source: MiningSource, ids: number[]): Request {
    const p = this.bot.entity.position
    const level = ORE_LEVELS.find(([re]) => source.blocks.some((b) => re.test(b)))?.[1] ?? 16
    const feet = Math.floor(p.y + 1e-3)
    const y = feet > level + 4 ? level : feet
    // a 1:1 staircase needs as much horizontal room as it descends
    const reach = Math.max(PROSPECT_LEG, Math.abs(feet - y) + 8)
    const x = Math.floor(p.x + Math.cos(this.prospectHeading) * reach)
    const z = Math.floor(p.z + Math.sin(this.prospectHeading) * reach)
    return {
      mode: Mode.EXCAVATION,
      payload: { x, y, z, label: `strip-mine for ${key_}` } satisfies ExcavationPayload,
      cause: `strip-mine for ${key_} toward ${x},${y},${z} (none in sight)`,
      target: { x, y, z },
      prospect: ids,
    }
  }

  /** A minable target block within PROSPECT_SPOT (as the body reports it). */
  private spotted(ids: number[]): boolean {
    return this.bot
      .findBlocks({ matching: ids, maxDistance: PROSPECT_SPOT, count: 8 })
      .some((p) => !this.avoided(p) && !this.touches(p, ['lava']))
  }

  /**
   * Hunt for `item`: walk to the nearest fair-game animal that drops it, then
   * fight it (an ordered COMBAT engagement). A food run is not fussy: if none
   * of the wanted animal is around but another kind is, it switches to that
   * animal's meat.
   */
  private hunt(item: string, mobs: string[], goal: Goal): Request {
    if (this.takeForceExplore()) return this.explore('advised to explore')
    let prey = this.nearestPrey(mobs)
    if (!prey && goal.auto === 'food') {
      prey = this.nearestPrey(Object.keys(MEAT_OF))
      if (prey) {
        const meat = MEAT_OF[prey.name]
        goal.item = this.canCookCheaply() || UNSAFE_FOOD.has(meat) ? COOKED[meat] : meat
        this.bb.info(`food run: no ${mobs.join('/')} around, going for ${goal.item} instead`)
      }
    }
    if (!prey) return this.explore(`no ${mobs.join(' or ')} to hunt nearby`)
    const pos = this.bot.entity.position
    const d = Math.hypot(prey.position.x - pos.x, prey.position.z - pos.z)
    if (d > HUNT_CLOSE) {
      return {
        mode: Mode.WAYFINDING,
        payload: { x: prey.position.x, z: prey.position.z, arriveRadius: 3, label: `hunt ${prey.name}` } satisfies WayfindingPayload,
        cause: `walk to a ${prey.name} ${Math.round(d)} blocks away`,
        prey: prey.id,
      }
    }
    return {
      mode: Mode.COMBAT,
      payload: { targetId: prey.id, cause: 'ordered' } satisfies CombatPayload,
      cause: `hunt a ${prey.name} for ${item}`,
      prey: prey.id,
    }
  }

  /** Closest animal of these kinds that is fair game (see PreyGuard); bigger animals win over chickens and rabbits. */
  private nearestPrey(mobs: string[]): { id: number; name: string; position: Vec3 } | null {
    const pos = this.bot.entity.position
    const tick = this.bb.tick
    const candidates = Object.values(this.bot.entities)
      .filter((e) => e.isValid !== false && e.name && mobs.includes(e.name) && (this.avoidPrey.get(e.id) ?? -Infinity) < tick)
      .map((e) => ({ e, d: e.position.distanceTo(pos) }))
      .filter((c) => c.d <= HUNT_SEARCH)
      .sort((a, b) => a.d + smallGame(a.e.name!) - (b.d + smallGame(b.e.name!)))
    for (const { e } of candidates) {
      const why = this.guard?.protection(e as never, tick) ?? null
      if (!why) return { id: e.id, name: e.name!, position: e.position }
      if (!this.spared.has(e.id)) {
        this.spared.add(e.id)
        this.bb.info(`leaving a ${e.name} alone: ${why}`)
      }
    }
    return null
  }

  /** What a food run goes for: the nearest fair-game animal's meat, cooked when a furnace is easy to come by. */
  private foodRun(): GoalSpec {
    const prey = this.nearestPrey(Object.keys(MEAT_OF))
    const meat = prey ? MEAT_OF[prey.name] : 'beef'
    // raw chicken is never eaten, so chicken is always cooked
    return { item: this.canCookCheaply() || UNSAFE_FOOD.has(meat) ? COOKED[meat] : meat, count: FOOD_RUN }
  }

  /**
   * A furnace is at hand, or one craft away with the stone and a table (or
   * the wood for one) already carried. Cooked meat feeds about three times as
   * much, but going mining for a furnace while hungry is not worth it.
   */
  private canCookCheaply(): boolean {
    const near = (name: string) => !!this.bot.findBlock({ matching: this.bot.registry.blocksByName[name].id, maxDistance: 32 })
    if (this.resolver.count('furnace') > 0 || near('furnace')) return true
    const table = this.resolver.count('crafting_table') > 0 || near('crafting_table') || this.resolver.count('planks') >= 4 || this.resolver.count('log') > 0
    return table && this.resolver.count('stone_material') >= 8
  }

  /**
   * During a food run that cooks, raw meat is an ingredient: hold off eating
   * it (cooked is worth about three times as much) unless starving.
   */
  private savingMeatToCook(): boolean {
    if (this.bot.food <= STARVING) return false
    const run = this.goals.find((g) => g.auto === 'food' && !g.done)
    if (!run || !Object.values(COOKED).includes(run.item)) return false
    return this.edible().every((i) => COOKED[i.name] === run.item)
  }

  private takeForceExplore(): boolean {
    const f = this.forceExplore
    this.forceExplore = false
    return f
  }

  private explore(why: string): ModeRequest {
    this.exploreHeading += Math.PI / 3 + Math.random() * 0.5
    const p = this.bot.entity.position
    const x = p.x + Math.cos(this.exploreHeading) * 64
    const z = p.z + Math.sin(this.exploreHeading) * 64
    return { mode: Mode.WAYFINDING, payload: { x, z, arriveRadius: 3, label: 'explore' } satisfies WayfindingPayload, cause: `explore (${why})` }
  }

  private fromDirective(d: Directive): ModeRequest | null {
    switch (d.type) {
      case 'goto':
        return { mode: Mode.WAYFINDING, payload: { x: d.x, z: d.z, arriveRadius: d.arriveRadius ?? 1 } satisfies WayfindingPayload, cause: `goto ${d.x.toFixed(0)},${d.z.toFixed(0)}` }
      case 'mine':
        return { mode: Mode.EXCAVATION, payload: { x: d.x, y: d.y, z: d.z } satisfies ExcavationPayload, cause: `mine ${d.x},${d.y},${d.z}` }
      case 'harvest_tree':
        return this.chopTree()
      case 'explore':
        return this.explore('asked to explore')
      case 'idle':
        return null
    }
  }

  /* ------------------------------ helpers ------------------------------ */

  private isLog(p: Vec3): boolean {
    const b = this.bot.blockAt(p)
    return !!b && GROUPS.log(b.name)
  }

  private touches(p: Vec3, names: string[]): boolean {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const b = this.bot.blockAt(p.offset(dx, dy, dz))
      if (b && names.some((n) => b.name.includes(n))) return true
    }
    return false
  }

  private exposed(p: Vec3): boolean {
    return this.touches(p, ['air'])
  }

  private avoided(p: { x: number; y: number; z: number }): boolean {
    const until = this.avoid.get(key(p.x, p.y, p.z))
    return until !== undefined && until > this.bb.tick
  }

  private hasFood(): boolean {
    return this.edible().length > 0
  }

  /** Food in the inventory that is safe to eat. */
  private edible(): Array<{ name: string; count: number }> {
    const foods = this.bot.registry.foodsByName ?? {}
    return this.bot.inventory.items().filter((i) => foods[i.name] && !UNSAFE_FOOD.has(i.name))
  }

  /* ------------------------------ building ------------------------------ */

  /** /chimera build go: build the site the ghost shows. Returns what to tell the player. */
  private startBuild(site: Site): string {
    if (!this.buildHands || !this.world) return "This body can't build."
    if (this.buildJob && !this.buildJob.finished && this.buildJob.gen === site.gen) return `Already building ${site.file}.`
    this.buildJob?.stop('')
    // a fill leaves what someone built alone (and says so at the end); a schematic stops for it
    const planner = new BuildPlanner({ voxels: this.world.voxels, classifier: this.world.classifier, have: (item) => this.resolver.count(item), skipForeign: site.format === 'fill' })
    this.buildJob = new BuildJob({ hands: this.buildHands, planner, bot: this.bot, bb: this.bb, say: (m) => m && this.say(m), wake: () => (this.wake = true) }, site)
    this.paused = false
    this.wake = true
    const { done, total } = site.progress()
    const short = [...site.needed()].map(([item, n]): [string, number] => [item, n - this.resolver.count(item)]).filter(([, n]) => n > 0)
    const have = short.length === 0 ? 'I have everything it takes.' : `I'm short of ${amounts(short)}, so I'll build what I can with what I have.`
    return `Building ${site.file}: ${total - done} blocks to place. ${have}`
  }

  /** /chimera clear: dig out the selected area (a site that should be all air). */
  private startClear(site: Site, all: boolean): string {
    if (!this.buildHands || !this.world) return "This body can't dig out areas."
    this.buildJob?.stop('')
    const { voxels, classifier } = this.world
    const planner = new BuildPlanner({ voxels, classifier, have: (item) => this.resolver.count(item), skipForeign: true, breakAll: all })
    this.buildJob = new BuildJob({ hands: this.buildHands, planner, bot: this.bot, bb: this.bb, say: (m) => m && this.say(m), wake: () => (this.wake = true) }, site)
    this.paused = false
    this.wake = true
    // what is in there, and whether it has the tools for it
    const names = new Map<string, number>()
    for (let i = 0; i < site.cells.length; i++) {
      if (site.status[i] !== CellStatus.CLEAR) continue
      const p = site.pos(i)
      const name = classifier.nameOf(voxels.stateAt(p.x, p.y, p.z))
      names.set(name, (names.get(name) ?? 0) + 1)
    }
    const n = [...names.values()].reduce((a, b) => a + b, 0)
    const items = new Set(this.bot.inventory.items().map((i) => i.type))
    const noTool = [...names.keys()].filter((name) => {
      const tools = this.bot.registry.blocksByName[name]?.harvestTools
      return tools && !Object.keys(tools).some((id) => items.has(Number(id)))
    })
    const warn = noTool.length ? ` I have no pickaxe for the ${noTool.slice(0, 3).map((x) => x.replace(/_/g, ' ')).join(', ')} in there: by hand that is slow and drops nothing.` : ''
    const scope = all ? 'everything in it' : "natural ground and plants; anything someone built stays (/chimera clear all digs that too)"
    return `Clearing ${site.sx} × ${site.sy} × ${site.sz}: ${n} block${n === 1 ? '' : 's'} to dig out, ${scope}.${warn}`
  }

  private stopBuild(why: string): void {
    const job = this.buildJob
    if (!job) return
    this.buildJob = null
    job.stop(why)
    if (this.inflight?.build) {
      this.designator.cancelAll('build stopped')
      this.inflight = null
    }
  }

  /** What the goals and the build need: never spent on pillars and bridges, never dropped to make room. */
  reserved(): Reserved {
    const open = this.goals.filter((g) => !g.done)
    const build = this.buildJob?.site?.needed()
    if (open.length === 0) return build ?? NO_RESERVE
    const out = new Map(build ?? [])
    for (const g of open) for (const it of this.bot.inventory.items()) if (matches(g.item, it.name)) out.set(it.name, Math.max(out.get(it.name) ?? 0, g.count))
    return out
  }

  /** The build in progress, if any (for the overlay). */
  get building(): BuildJob | null {
    return this.buildJob
  }

  /** The animal being hunted right now, if any (for the overlay). */
  get currentPrey(): number | null {
    return this.inflight?.prey ?? null
  }

  /** Animals it has decided to leave alone (for the overlay). */
  get sparedAnimals(): number[] {
    return [...this.spared]
  }

  /** Goal list for the RPC bridge. */
  goalStatus(): Array<GoalSpec & { done: boolean; have: number; failures: number }> {
    return this.goals.map((g) => ({ item: g.item, count: g.count, done: g.done, have: this.resolver.count(g.item), failures: g.failures }))
  }
}

const NO_RESERVE: Reserved = new Map()

/** Chickens and rabbits feed little: prefer a cow or pig unless they are much further away. */
function smallGame(name: string): number {
  return name === 'chicken' || name === 'rabbit' ? 16 : 0
}

function key(x: number, y: number, z: number): string {
  return `${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
}

function fmt(p: { x: number; y: number; z: number }): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
}
