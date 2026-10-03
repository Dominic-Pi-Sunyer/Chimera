import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Agent } from '../src/Agent.ts'
import { Mode } from '../src/brain/Blackboard.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

/** Flat ground, the bot at (8.5, 64, 8.5) driving the player's own character (like the mod). */
function field(opts: { weapon?: string; food?: Array<[string, number]>; health?: number } = {}) {
  const w = new GridWorld()
  w.fill(-40, 55, -40, 56, 63, 56, 'stone')
  const sim = new SimBot(w, { x: 8.5, y: 64, z: 8.5 })
  if (opts.weapon) sim.heldItem = sim.give(opts.weapon, 1)
  for (const [name, n] of opts.food ?? []) sim.give(name, n)
  if (opts.health) sim.health = opts.health
  const said: string[] = []
  const agent = new Agent(sim.asBody(), { voxels: w, sharedBody: true, say: (m) => said.push(m) })
  agent.start()
  return { w, sim, agent, said, text: () => said.join('\n') }
}

describe('PvP (sim)', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.3)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('fights a player it is told to, and nobody else', async () => {
    const t = field({ weapon: 'iron_sword' })
    const alex = t.sim.spawnPlayer('Alex', 14.5, 64, 8.5, { aggressive: true, damage: 1 })
    const sam = t.sim.spawnPlayer('Sam', 4.5, 64, 12.5)
    expect(await t.agent.orc!.instruct('pvp alex')).toBe('Fighting Alex. /chimera pvp off stops it.')
    await t.sim.runAsync(1200, () => !alex.isValid)
    await t.sim.runAsync(5)
    expect(alex.isValid).toBe(false)
    expect(t.text()).toMatch(/I won the fight with Alex\./)
    expect(sam.health).toBe(20)
  }, 30_000)

  it('never starts a fight with a player by itself', async () => {
    const t = field({ weapon: 'iron_sword' })
    const sam = t.sim.spawnPlayer('Sam', 11.5, 64, 9.5)
    t.agent.designator.request({ mode: Mode.WAYFINDING, payload: { x: 15.5, z: 8.5 }, cause: 'walk', taskId: 'w' })
    await t.sim.runAsync(300)
    expect(sam.health).toBe(20)
    expect(t.sim.hits).toHaveLength(0)
  }, 30_000)

  it('fights back when a player hits it while it works, then carries on with the job', async () => {
    const t = field({ weapon: 'iron_sword' })
    const done: string[] = []
    t.agent.bb.bus.on('TASK_COMPLETE', (e) => done.push(`${e.mode}:${e.reason}`))
    t.agent.designator.request({ mode: Mode.WAYFINDING, payload: { x: 15.5, z: 8.5 }, cause: 'walk', taskId: 'w' })
    await t.sim.runAsync(3)
    const bully = t.sim.spawnPlayer('Bully', 12.5, 64, 9.5, { aggressive: true, damage: 1 })
    await t.sim.runAsync(1500, () => done.includes('WAYFINDING:ARRIVED'))
    expect(bully.isValid).toBe(false)
    expect(t.text()).toMatch(/Bully hit me, so I'm fighting back\./)
    expect(done).toEqual(['COMBAT:TARGET_NEUTRALIZED', 'WAYFINDING:ARRIVED'])
  }, 30_000)

  it('backs off to eat when its health runs low, then goes back in and wins', async () => {
    const t = field({ weapon: 'iron_sword', food: [['cooked_beef', 8]], health: 10 })
    t.sim.food = 14
    t.sim.regen = true
    const alex = t.sim.spawnPlayer('Alex', 13.5, 64, 8.5, { aggressive: true, damage: 3 })
    await t.agent.orc!.instruct('pvp Alex')
    await t.sim.runAsync(4000, () => !alex.isValid)
    expect(t.sim.meals.length).toBeGreaterThan(0)
    expect(alex.isValid).toBe(false)
    expect(t.sim.health).toBeGreaterThan(0)
  }, 30_000)

  it('gives up a fight it has nothing to heal with', async () => {
    const t = field({ weapon: 'wooden_sword', health: 9 })
    t.sim.spawnPlayer('Alex', 12.5, 64, 8.5, { aggressive: true, damage: 3 })
    await t.agent.orc!.instruct('pvp Alex')
    await t.sim.runAsync(600, () => /backed out/.test(t.text()))
    expect(t.text()).toMatch(/nothing left to eat, so I backed out of the fight with Alex\./)
  }, 30_000)

  it('answers pvp commands', async () => {
    const t = field()
    t.sim.spawnPlayer('Alex', 14.5, 64, 8.5)
    t.sim.spawnPlayer('Alexa', 14.5, 64, 10.5)
    expect(await t.agent.orc!.instruct('pvp off')).toBe('Not fighting anyone.')
    expect(await t.agent.orc!.instruct('pvp Ghost')).toBe("I can't see Ghost nearby.")
    expect(await t.agent.orc!.instruct('pvp al')).toBe('Which one: Alex, Alexa?')
    expect(await t.agent.orc!.instruct('pvp alexa')).toMatch(/^Fighting Alexa\./)
    expect(await t.agent.orc!.instruct('pvp off')).toBe('Stopped fighting.')
  }, 30_000)
})
