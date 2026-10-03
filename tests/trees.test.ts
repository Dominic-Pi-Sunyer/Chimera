import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Agent } from '../src/Agent.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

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
