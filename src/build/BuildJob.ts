import type { BotBody } from '../actuators/ActionDispatcher.ts'
import { type Blackboard, Mode, type TaskComplete } from '../brain/Blackboard.ts'
import type { ModeRequest } from '../brain/ModeDesignator.ts'
import type { ConstructionPayload, ConstructionResult } from '../modes/ConstructionMode.ts'
import type { WayfindingPayload } from '../modes/WayfindingMode.ts'
import type { P3 } from './Aim.ts'
import { amounts } from './BuildCommands.ts'
import type { BuildHands } from './BuildHands.ts'
import type { BuildPlanner, Work } from './BuildPlanner.ts'
import { CellStatus, type Site } from './Site.ts'

export interface JobContext {
  hands: BuildHands
  planner: BuildPlanner
  bot: BotBody
  bb: Blackboard
  say(m: string): void
  /** Wake the strategic loop (the body answered). */
  wake(): void
}

/** Further than this from the site (blocks, from its edge): walk there first. */
const NEAR = 10
/** Plans in a row that find nothing to do before it gives up. */
const MAX_STUCK = 8
/** placeOptions requests in a row that fail before it gives up (a mod that cannot do it). */
const MAX_OPTION_ERRORS = 3

/**
 * Building one site, for ORC_AI: asks the planner for the next stretch of
 * work and turns it into a mode request (a walk to the site when it is far,
 * then CONSTRUCTION from one spot at a time), feeds the results back, and
 * says how it went. Progress lives in the world itself (the site's statuses),
 * so stopping and starting again just carries on.
 */
export class BuildJob {
  readonly gen: number
  readonly file: string
  /** Blocks to dig out when a clearing job started (for its report). */
  private readonly toClear: number
  finished = false
  /** What it is waiting on, or why it stopped (for the HUD). */
  note = ''
  private fetching = false
  private stuck = 0
  private optionErrors = 0
  private readonly said = new Set<string>()

  constructor(
    private readonly ctx: JobContext,
    site: Site,
  ) {
    this.gen = site.gen
    this.file = site.file
    this.toClear = site.counts()[CellStatus.CLEAR]
    site.listeners.push((cells) => ctx.planner.touched(site, cells))
  }

  /** The site, while it is still the one this job builds. */
  get site(): Site | null {
    const s = this.ctx.hands.site
    return s && s.gen === this.gen ? s : null
  }

  /** The next task, or null (waiting on the body, out of materials, or finished). */
  next(): ModeRequest | null {
    if (this.finished || this.fetching) return null
    const site = this.site
    if (!site) {
      this.finish('The build site changed, so I stopped building.')
      return null
    }
    const me = feet(this.ctx.bot)
    const cx = site.ox + site.sx / 2
    const cz = site.oz + site.sz / 2
    const away = Math.max(Math.abs(me.x + 0.5 - cx) - site.sx / 2, Math.abs(me.z + 0.5 - cz) - site.sz / 2)
    if (away > NEAR) {
      return {
        mode: Mode.WAYFINDING,
        payload: { x: cx, z: cz, arriveRadius: Math.max(site.sx, site.sz) / 2 + 3, label: site.file } satisfies WayfindingPayload,
        cause: `walk to the ${site.file} build`,
      }
    }
    const plan = this.ctx.planner.next(site, me)
    switch (plan.kind) {
      case 'options':
        this.fetch(plan.cells)
        return null
      case 'work':
        this.stuck = 0
        this.note = ''
        this.ctx.planner.addScaffold(plan.work.scaffold)
        return { mode: Mode.CONSTRUCTION, payload: { gen: this.gen, work: plan.work } satisfies ConstructionPayload, cause: describe(plan.work) }
      case 'blocked':
        this.finish(`Stopping the build: ${plan.reason}`)
        return null
      case 'waiting':
        this.note = `Waiting for ${amounts([...plan.items])}`
        this.sayOnce(`I've placed everything I have blocks for. Still needed: ${amounts([...plan.items])}. Put them in the inventory and say /chimera build go.`)
        this.finished = true
        return null
      case 'stuck':
        this.note = plan.reason
        if (++this.stuck >= MAX_STUCK) this.finish(`I'm stuck on the build: ${plan.reason}. /chimera build go tries again.`)
        return null
      case 'done': {
        const left = [...this.ctx.planner.leftAlone()]
        const hint = site.format === 'fill' ? '' : "; /chimera clear all digs out what's safe to"
        const leftNote = left.length ? ` Left alone: ${amounts(left)} (placed by someone, or next to lava${hint}).` : ''
        if (site.clearing) {
          // what is still there is what it left alone
          const dug = this.toClear - site.counts()[CellStatus.CLEAR]
          this.finish(`Cleared the area: dug out ${Math.max(0, dug)} blocks.${leftNote}`)
          return null
        }
        const { done, total } = site.progress()
        const parked = this.ctx.planner.parked().length
        this.finish(`Finished ${site.file}: ${done} of ${total} blocks in place${parked ? `, ${parked} I couldn't place` : ''}.${leftNote}`)
        return null
      }
    }
  }

  /** A task this job started has ended. */
  done(e: TaskComplete): void {
    if (e.mode !== Mode.CONSTRUCTION || !e.detail) return
    const d = e.detail as unknown as ConstructionResult
    for (const f of d.failed ?? []) this.ctx.planner.failed(f.cell, f.reason, d.stand)
    if (e.reason === 'FAILED' && d.error && d.error !== 'interrupted') {
      this.ctx.bb.warn(`build: ${d.error}`)
      // could not get there or work from there: the spot is no good for these cells (and, clearing, these blocks)
      if (d.placed === 0) for (const c of d.cells ?? []) this.ctx.planner.failed(c, 'reach', d.stand)
      const site = this.site
      if (d.dug === 0 && site) {
        for (const b of d.digs ?? []) {
          const i = site.index(b.x, b.y, b.z)
          if (i >= 0) this.ctx.planner.failed(i, 'reach', d.stand)
        }
      }
    }
  }

  stop(why: string): void {
    if (!this.finished) this.finish(why)
  }

  private fetch(cells: number[]): void {
    this.fetching = true
    this.ctx.hands
      .placeOptions(cells, this.gen)
      .then(
        (opts) => {
          this.optionErrors = 0
          this.ctx.planner.learn(opts)
        },
        (err: Error) => {
          this.ctx.bb.warn(`placement options failed: ${err.message}`)
          if (++this.optionErrors >= MAX_OPTION_ERRORS) this.finish(`I can't work out how to place the blocks (${err.message}).`)
        },
      )
      .finally(() => {
        this.fetching = false
        this.ctx.wake()
      })
  }

  private finish(msg: string): void {
    this.finished = true
    this.note = msg
    this.ctx.say(msg)
  }

  private sayOnce(msg: string): void {
    if (this.said.has(msg)) return
    this.said.add(msg)
    this.ctx.say(msg)
  }
}

function feet(bot: BotBody): P3 {
  const p = bot.entity.position
  return { x: Math.floor(p.x), y: Math.floor(p.y + 1e-3), z: Math.floor(p.z) }
}

function describe(w: Work): string {
  const parts: string[] = []
  if (w.digs.length) parts.push(`clear ${w.digs.length}`)
  if (w.places.length) parts.push(`place ${w.places.length}`)
  if (w.clicks.length) parts.push(`set ${w.clicks.length}`)
  const pillar = w.scaffold.length ? ` on a ${w.scaffold.length}-block pillar` : ''
  return `build: ${parts.join(', ') || 'move'} from ${w.stand.x},${w.stand.y},${w.stand.z}${pillar}`
}
