// Combat scenarios in the physics sim: `tsx scripts/combat-sim.ts [scenario]`.
// Prints every hit and the outcome; tests/combat.test.ts asserts on the same scenarios.
import { pathToFileURL } from 'node:url'
import { Agent } from '../src/Agent.ts'
import { Mode } from '../src/brain/Blackboard.ts'
import type { SimMob } from '../src/sim/SimBot.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

export interface Arena {
  sim: SimBot
  agent: Agent
  world: GridWorld
  mobs: SimMob[]
  /** Every tick the bot's feet were in a lava cell. */
  lavaTicks: number
  completions: Array<{ mode: string; reason: string; tick: number }>
}

export interface ArenaOptions {
  /** Item to hold. */
  weapon?: string
  /** Items in the inventory but not held. */
  carry?: string[]
  health?: number
  build?: (w: GridWorld) => void
  /** A body the player shares (the mod): no fighting or food runs while the agent is idle. */
  sharedBody?: boolean
  /** Run ORC_AI too (default off: combat scenarios drive the designator directly). */
  orchestrator?: boolean
  food?: number
}

/** Flat stone arena (top at y=63, feet at 64) with the bot at (8.5, 64, 8.5). */
export function arena(opts: ArenaOptions = {}): Arena {
  const w = new GridWorld()
  w.fill(-24, 55, -24, 40, 63, 40, 'stone')
  opts.build?.(w)
  const sim = new SimBot(w, { x: 8.5, y: 64, z: 8.5 })
  if (opts.weapon) sim.heldItem = sim.give(opts.weapon, 1)
  for (const c of opts.carry ?? []) sim.give(c, 1)
  if (opts.health) sim.health = opts.health
  if (opts.food !== undefined) sim.food = opts.food
  const agent = new Agent(sim.asBody(), { voxels: w, orchestrator: opts.orchestrator ?? false, sharedBody: opts.sharedBody })
  agent.start()
  const a: Arena = { sim, agent, world: w, mobs: [], lavaTicks: 0, completions: [] }
  agent.bb.bus.on('TASK_COMPLETE', (e) => a.completions.push({ mode: e.mode, reason: e.reason, tick: sim.tickCount }))
  sim.on('physicsTick', () => {
    const p = sim.entity.position
    if (w.stateAt(Math.floor(p.x), Math.floor(p.y + 0.1), Math.floor(p.z)) === LAVA) a.lavaTicks++
  })
  return a
}

const LAVA = new GridWorld().set(0, 0, 0, 'lava').stateAt(0, 0, 0)

/** Mobs get their vanilla health unless `health` says otherwise. */
export function spawn(a: Arena, name: string, x: number, z: number, health?: number): SimMob {
  const m = a.sim.spawnMob(name, x, 64, z, health)
  a.mobs.push(m)
  return m
}

/** Run until every mob is gone and the agent is back to idle (or the tick budget runs out). */
export function fight(a: Arena, maxTicks = 1200, onTick?: () => void): Promise<number> {
  return a.sim.runAsync(maxTicks, () => {
    onTick?.()
    return a.mobs.every((m) => !m.isValid) && a.agent.bb.mode === Mode.IDLE
  })
}

export function summary(a: Arena): Record<string, unknown> {
  const hits = a.sim.hits
  return {
    ticks: a.sim.tickCount,
    hits: hits.length,
    crits: hits.filter((h) => h.crit).length,
    weakHits: hits.filter((h) => h.strength < 0.95).length,
    ignored: hits.filter((h) => h.ignored).length,
    outOfReach: a.sim.outOfReachAttacks,
    damageTaken: Math.round(a.sim.damageTaken * 10) / 10,
    explosions: a.sim.explosions.length,
    mobsLeft: a.mobs.filter((m) => m.isValid).length,
    lavaTicks: a.lavaTicks,
    held: a.sim.heldItem?.name ?? null,
    pickups: a.sim.pickups.map((x) => `${x.count} ${x.name}`).join(', '),
    meals: a.sim.meals.map((m) => `${m.name}->${m.food}`).join(', '),
    animalsAlive: a.mobs.filter((m) => m.isValid && ['cow', 'pig', 'sheep', 'chicken'].includes(m.name)).length,
    completions: a.completions.map((c) => `${c.mode}:${c.reason}@${c.tick}`).join(' '),
  }
}

/** The scenarios, by name. Each returns the arena after the fight. */
export const SCENARIOS: Record<string, () => Promise<Arena>> = {
  async zombie() {
    const a = arena({ weapon: 'iron_sword' })
    spawn(a, 'zombie', 14.5, 8.5)
    await fight(a)
    return a
  },
  async horde() {
    const a = arena({ weapon: 'iron_sword' })
    spawn(a, 'zombie', 14.5, 8.5)
    spawn(a, 'zombie', 8.5, 15)
    spawn(a, 'zombie', 2.5, 4.5)
    await fight(a, 2400)
    return a
  },
  async creeper() {
    const a = arena({ weapon: 'iron_sword' })
    spawn(a, 'creeper', 14.5, 8.5)
    await fight(a, 2400)
    return a
  },
  async skeleton() {
    const a = arena({ weapon: 'iron_sword' })
    spawn(a, 'skeleton', 18.5, 8.5)
    await fight(a, 2400)
    return a
  },
  async lowHealth() {
    const a = arena({ weapon: 'iron_sword', health: 5 })
    spawn(a, 'zombie', 12.5, 8.5)
    await a.sim.runAsync(400, () => a.agent.bb.mode === Mode.IDLE && a.sim.tickCount > 5)
    return a
  },
  async lava() {
    // a lava moat right behind the bot: backing off from the zombie must not end in it
    const a = arena({ weapon: 'iron_sword', build: (w) => w.fill(4, 63, -2, 5, 63, 19, 'lava') })
    spawn(a, 'zombie', 13.5, 8.5)
    await fight(a)
    return a
  },
  async interrupt() {
    // walking somewhere inside the planning window when a zombie turns up beside the path
    const a = arena({ weapon: 'iron_sword' })
    a.agent.designator.request({ mode: Mode.WAYFINDING, payload: { x: 14.5, z: 8.5, arriveRadius: 0.8 }, cause: 'test walk', taskId: 'walk' })
    await a.sim.runAsync(5)
    spawn(a, 'zombie', 9.5, 14.5)
    await a.sim.runAsync(1200, () => a.completions.some((c) => c.mode === Mode.WAYFINDING) && a.mobs.every((m) => !m.isValid))
    return a
  },
  async bareHands() {
    const a = arena()
    spawn(a, 'zombie', 14.5, 8.5, 6)
    await fight(a)
    return a
  },
  async sharedBody() {
    // the player is playing (agent idle): leave the zombie to them; once a task runs, defend it
    const a = arena({ weapon: 'iron_sword', sharedBody: true })
    spawn(a, 'zombie', 13.5, 8.5)
    await a.sim.runAsync(40)
    a.agent.designator.request({ mode: Mode.WAYFINDING, payload: { x: 4.5, z: 8.5, arriveRadius: 0.8 }, cause: 'test walk', taskId: 'walk' })
    await fight(a)
    return a
  },
  async hungry() {
    // starving, nothing to eat, a cow out in the field: hunt it, pick up the beef, eat
    const a = arena({ weapon: 'iron_sword', orchestrator: true, food: 6 })
    spawn(a, 'cow', 20.5, 12.5)
    await a.sim.runAsync(2400, () => a.sim.meals.length > 0)
    return a
  },
  async spareTheirs() {
    // every cow near the bot belongs to someone; only the wild one far off is fair game
    const a = arena({
      weapon: 'iron_sword',
      orchestrator: true,
      food: 6,
      build: (w) => {
        // a fenced pen well away from the others
        w.fill(-2, 64, 24, 4, 64, 24, 'oak_fence').fill(-2, 64, 30, 4, 64, 30, 'oak_fence')
        w.fill(-2, 64, 24, -2, 64, 30, 'oak_fence').fill(4, 64, 24, 4, 64, 30, 'oak_fence')
      },
    })
    Object.assign(spawn(a, 'cow', 11.5, 8.5), { named: true })
    Object.assign(spawn(a, 'cow', 8.5, 11.5), { baby: true })
    Object.assign(spawn(a, 'cow', 5.5, 8.5), { leashed: true })
    spawn(a, 'cow', 1.5, 27.5) // penned
    const wild = spawn(a, 'cow', 26.5, -2.5)
    await a.sim.runAsync(3600, () => !wild.isValid && a.sim.meals.length > 0)
    return a
  },
  async drawSword() {
    // holding a pickaxe from mining, sword in the bag
    const a = arena({ weapon: 'iron_pickaxe', carry: ['iron_sword'] })
    spawn(a, 'zombie', 14.5, 8.5)
    await fight(a)
    return a
  },
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const names = process.argv[2] ? [process.argv[2]] : Object.keys(SCENARIOS)
  for (const name of names) {
    const a = await SCENARIOS[name]()
    console.log(name.padEnd(10), JSON.stringify(summary(a)))
  }
}
