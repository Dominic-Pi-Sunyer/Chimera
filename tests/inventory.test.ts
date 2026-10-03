import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { freeSlots, hotbarMove, junkToToss, pickPlaceable, roomFor } from '../src/actuators/Inventory.ts'
import { Agent } from '../src/Agent.ts'
import { Mode } from '../src/brain/Blackboard.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

/** An inventory laid out as window slots (9-35 main, 36-44 hotbar). */
function bag(stacks: Array<[string, number]>) {
  const slots: Array<{ name: string; count: number; slot: number; type: number } | null> = new Array(46).fill(null)
  stacks.forEach(([name, count], i) => (slots[9 + i] = { name, count, slot: 9 + i, type: i }))
  return { inventory: { slots, items: () => slots.filter((s) => !!s) } } as never
}

describe('what to drop when the inventory is full', () => {
  it('drops the least useful junk first, whole stacks, and keeps a stack of cobblestone for scaffolding', () => {
    const b = bag([
      ['diamond_pickaxe', 1], ['bread', 12], ['iron_ore', 3], ['diamond', 2], ['torch', 40],
      ['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 20], ['gravel', 30], ['dirt', 64], ['andesite', 9],
    ])
    const toss = junkToToss(b)
    expect(toss.map((i) => `${i.count} ${i.name}`)).toEqual(['30 gravel', '64 dirt', '9 andesite', '20 cobblestone', '64 cobblestone'])
    expect(junkToToss(b, new Map(), 2).map((i) => i.name)).toEqual(['gravel', 'dirt'])
  })

  it('never drops what a goal or a build is asking for', () => {
    const b = bag([['cobblestone', 64], ['cobblestone', 64], ['cobblestone', 64], ['dirt', 64]])
    // a goal of 150 cobblestone: two stacks are not enough, so all three stay
    expect(junkToToss(b, new Map([['cobblestone', 150]])).map((i) => `${i.count} ${i.name}`)).toEqual(['64 dirt'])
    // dirt the build needs stays too; cobblestone beyond one stack goes
    expect(junkToToss(b, new Map([['dirt', 64]])).map((i) => `${i.count} ${i.name}`)).toEqual(['64 cobblestone', '64 cobblestone'])
  })

  it('knows when there is room for a pickup', () => {
    const full = bag(Array.from({ length: 36 }, (): [string, number] => ['cobblestone', 64]))
    expect(freeSlots(full)).toBe(0)
    expect(roomFor(full, 'diamond')).toBe(false)
    const topUp = bag([...Array.from({ length: 35 }, (): [string, number] => ['cobblestone', 64]), ['diamond', 5]])
    expect(roomFor(topUp, 'diamond')).toBe(true)
  })
})

describe('changing what is in hand', () => {
  /** Window slots with this hotbar (36-44) and these main inventory stacks. */
  const slots = (hotbar: string[], main: Record<number, string> = {}) => {
    const s: Array<{ name: string } | null> = new Array(46).fill(null)
    hotbar.forEach((name, i) => (s[36 + i] = name ? { name } : null))
    for (const [i, name] of Object.entries(main)) s[Number(i)] = { name }
    return s
  }
  const full = ['diamond_sword', 'iron_pickaxe', 'iron_shovel', 'bread', 'torch', 'oak_log', 'oak_planks', 'map', 'water_bucket']

  it('selects a hotbar copy of a block instead of swapping one in from the bag', () => {
    const s = slots(['iron_shovel', 'cobblestone'], { 12: 'cobblestone' })
    expect(hotbarMove(s, { name: 'cobblestone', slot: 12 }, 0)).toEqual({ select: 1 })
  })

  it('never swaps out the tool in hand, and gives up the slot a player would miss least', () => {
    // holding the shovel (index 2): dirt from the bag goes over the bucket, not the shovel
    expect(hotbarMove(slots(full, { 20: 'dirt' }), { name: 'dirt', slot: 20 }, 2)).toEqual({ swap: 20, into: 8 })
    // junk on the hotbar goes before anything else
    const withJunk = full.map((n) => (n === 'map' ? 'gravel' : n))
    expect(hotbarMove(slots(withJunk, { 20: 'dirt' }), { name: 'dirt', slot: 20 }, 2)).toEqual({ swap: 20, into: 7 })
    // tools last, and never the one in hand
    const tools = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'golden_axe', 'iron_axe', 'stone_axe', 'iron_hoe', 'shears', 'bow']
    expect(hotbarMove(slots(tools, { 9: 'dirt' }), { name: 'dirt', slot: 9 }, 8)).toEqual({ swap: 9, into: 7 })
  })

  it('uses an empty hotbar slot first, takes tools by their exact copy, and knows when it has none', () => {
    expect(hotbarMove(slots(['iron_shovel', '', 'bread'], { 20: 'dirt' }), { name: 'dirt', slot: 20 }, 0)).toEqual({ swap: 20, into: 1 })
    // a second pickaxe in the bag is a different pickaxe (wear, enchantments): swapped in, not the hotbar one selected
    expect(hotbarMove(slots(full, { 15: 'iron_pickaxe' }), { name: 'iron_pickaxe', slot: 15 }, 2)).toEqual({ swap: 15, into: 8 })
    expect(hotbarMove(slots(full), { name: 'iron_pickaxe', slot: 37 }, 2)).toEqual({ select: 1 })
    expect(hotbarMove(slots(full), { name: 'dirt' }, 2)).toBeNull()
  })

  it('pillars with blocks already in the hotbar, and planks only as a last resort', () => {
    const b = bag([['cobblestone', 64], ['dirt', 64]])
    const s = (b as { inventory: { slots: Array<{ name: string; count: number; slot: number } | null> } }).inventory.slots
    s[40] = { name: 'cobblestone', count: 12, slot: 40, type: 99 } as never
    expect(pickPlaceable(b)?.slot).toBe(40)
    s[41] = { name: 'oak_planks', count: 64, slot: 41, type: 98 } as never
    s[40] = null
    // planks in the hotbar still lose to a block from the bag: planks are for crafting
    expect(pickPlaceable(b)?.name).not.toMatch(/planks/)
  })
})

describe('mining with a full inventory (sim)', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.3)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  function mine(stacks: number) {
    const w = new GridWorld()
    w.fill(-8, 50, -8, 24, 70, 24, 'stone')
    // a tunnel heading south with diamond ore at its end
    w.fill(8, 64, 2, 8, 65, 8, 'air')
    w.set(8, 64, 12, 'diamond_ore')
    const sim = new SimBot(w, { x: 8.5, y: 64, z: 2.5 })
    sim.dropsOnDig = true
    sim.heldItem = sim.give('iron_pickaxe', 1)
    for (let i = 0; i < stacks; i++) sim.give('cobblestone', 64)
    return { w, sim }
  }

  it('drops some cobblestone behind it so the diamond fits, then picks the diamond up', async () => {
    const { sim, w } = mine(35)
    expect(freeSlots(sim.asBody())).toBe(0)
    const agent = new Agent(sim.asBody(), { voxels: w, orchestrator: false })
    agent.start()
    agent.designator.request({ mode: Mode.EXCAVATION, payload: { x: 8, y: 64, z: 12, label: 'diamond' }, cause: 'test', taskId: 'mine' })
    const done: string[] = []
    agent.bb.bus.on('TASK_COMPLETE', (e) => done.push(e.reason))
    await sim.runAsync(3000, () => done.length > 0)
    expect(done).toEqual(['TARGET_MINED'])
    expect(sim.inventory.items().find((i) => i.name === 'diamond')?.count).toBe(1)
    // two stacks went, thrown back up the tunnel, away from the ore
    expect(sim.tossed.map((t) => `${t.count} ${t.name}`)).toEqual(['64 cobblestone', '64 cobblestone'])
    for (const t of sim.tossed) expect(t.at.z).toBeLessThan(sim.entity.position.z)
    expect(sim.inventory.items().find((i) => i.name === 'iron_pickaxe')).toBeDefined()
  }, 30_000)

  it('tidies up between tasks once only two slots are left: all the junk but a stack goes', async () => {
    const { sim, w } = mine(34)
    expect(freeSlots(sim.asBody())).toBe(1)
    const said: string[] = []
    const agent = new Agent(sim.asBody(), { voxels: w, say: (m) => said.push(m) })
    agent.start()
    agent.orc!.setGoals([{ item: 'diamond', count: 1 }])
    await sim.runAsync(400, () => sim.tossed.length >= 33)
    expect(sim.tossed.length).toBe(33)
    expect(sim.inventory.items().filter((i) => i.name === 'cobblestone').reduce((n, i) => n + i.count, 0)).toBe(64)
    await sim.runAsync(40)
    expect(said.join('\n')).toMatch(/My inventory was full, so I dropped 2112 cobblestone to make room\./)
  }, 30_000)
})
