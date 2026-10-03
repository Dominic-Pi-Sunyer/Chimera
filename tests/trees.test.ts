import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Agent } from '../src/Agent.ts'
import { ElevationAStar2D } from '../src/navigation/ElevationAStar2D.ts'
import { SyntheticLidar } from '../src/perception/SyntheticLidar.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'
import { classifier } from './helpers.ts'

/**
 * A plateau (feet at 69) whose edge meets the canopy of a tree on the lower
 * ground (feet at 64): from up there the canopy is one step up, and the way
 * down is a stair at z 14-16.
 */
function hillsideTree(): GridWorld {
  const w = new GridWorld()
  w.fill(-8, 55, -8, 26, 63, 24, 'stone')
  w.fill(-8, 64, -8, 11, 68, 24, 'stone')
  for (let x = 8; x <= 11; x++) for (let z = 14; z <= 16; z++) for (let y = 68 - (x - 7) + 1; y <= 68; y++) w.set(x, y, z, 'air')
  for (let x = 12; x <= 16; x++) for (let z = 6; z <= 10; z++) for (let y = 67; y <= 69; y++) if (x !== 14 || z !== 8) w.set(x, y, z, 'oak_leaves')
  w.set(14, 70, 8, 'oak_leaves')
  for (let y = 64; y <= 69; y++) w.set(14, y, 8, 'oak_log')
  return w
}

/** A tree at (14, 64..68, 8) whose trunk is walled in by `leaves` at body height, too far round to chop from outside. */
function walledTree(leaves: number) {
  const w = new GridWorld()
  w.fill(-8, 55, -8, 26, 63, 24, 'stone')
  for (let x = 12; x <= 16; x++)
    for (let z = 6; z <= 10; z++)
      for (let y = 64; y <= 66; y++) if (x !== 14 || z !== 8) w.setState(x, y, z, leaves)
  for (let y = 64; y <= 68; y++) w.set(14, y, 8, 'oak_log')
  const sim = new SimBot(w, { x: 4.5, y: 64, z: 8.5 })
  sim.dropsOnDig = true
  sim.blockSearch = true
  sim.heldItem = sim.give('iron_axe', 1)
  const log: string[] = []
  const agent = new Agent(sim.asBody(), { voxels: w, say: () => {} })
  agent.bb.bus.on('LOG', (e) => log.push(e.msg))
  agent.start()
  const logs = () => sim.inventory.items().filter((i) => i.name === 'oak_log').reduce((n, i) => n + i.count, 0)
  return { w, sim, agent, log, logs }
}

describe('walking to a tree', () => {
  it('heads for the ground beside the trunk, not up onto its canopy from a hill', () => {
    const map = new SyntheticLidar(hillsideTree(), classifier).scan(10.5, 69, 8.5)
    const astar = new ElevationAStar2D()
    const start = map.cellOfWorld(10.5, 8.5)
    // aiming at the trunk's column alone, the only place to stand there is the top of the tree
    expect(astar.plan(map, start, { kind: 'toward', x: 14.5, z: 8.5 }).steps.at(-1)!.feetY).toBeGreaterThan(69)
    // at the trunk's height: down the stair and round to the closest ground it can see from up here
    const around = astar.plan(map, start, { kind: 'around', x: 14.5, z: 8.5, y: 64, radius: 1.8 })
    expect(around.steps.every((s) => s.feetY <= 69)).toBe(true)
    expect(around.steps.at(-1)!.feetY).toBe(64)
  })
})

describe('getting to a tree (sim)', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.3)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('cuts through the leaves when it cannot walk up to the trunk, then chops it', async () => {
    const t = walledTree(new GridWorld().data.blocksByName.oak_leaves.defaultState)
    t.agent.orc!.setGoals([{ item: 'oak_log', count: 4 }])
    await t.sim.runAsync(6000, () => t.logs() >= 4)
    expect(t.logs()).toBeGreaterThanOrEqual(4)
    expect(t.log.some((m) => /dig a way to the tree/.test(m))).toBe(true)
  }, 60_000)

  it('walks down off a hill to chop a tree whose canopy meets the hilltop, never climbing onto it', async () => {
    const w = hillsideTree()
    const sim = new SimBot(w, { x: 4.5, y: 69, z: 8.5 })
    sim.dropsOnDig = true
    sim.blockSearch = true
    sim.heldItem = sim.give('iron_axe', 1)
    const agent = new Agent(sim.asBody(), { voxels: w, say: () => {} })
    agent.start()
    let highest = 0
    sim.on('physicsTick', () => (highest = Math.max(highest, sim.entity.position.y)))
    agent.orc!.setGoals([{ item: 'oak_log', count: 3 }])
    const logs = () => sim.inventory.items().filter((i) => i.name === 'oak_log').reduce((n, i) => n + i.count, 0)
    await sim.runAsync(6000, () => logs() >= 3)
    expect(logs()).toBeGreaterThanOrEqual(3)
    expect(highest).toBeLessThan(69.5)
  }, 60_000)

  it('never cuts through a hedge someone planted to get there', async () => {
    const hedge = new GridWorld().data.blocksByName.oak_leaves.minStateId + 1 // persistent: placed by a player
    const t = walledTree(hedge)
    t.agent.orc!.setGoals([{ item: 'oak_log', count: 4 }])
    await t.sim.runAsync(2500)
    for (let x = 12; x <= 16; x++)
      for (let z = 6; z <= 10; z++)
        for (let y = 64; y <= 66; y++) if (x !== 14 || z !== 8) expect(t.w.stateAt(x, y, z), `${x},${y},${z}`).toBe(hedge)
    expect(t.logs()).toBe(0)
  }, 60_000)
})
