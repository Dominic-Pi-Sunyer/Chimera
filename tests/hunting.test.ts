import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { arena, SCENARIOS, spawn } from '../scripts/combat-sim.ts'
import { ItemKnowledge } from '../src/brain/ItemKnowledge.ts'
import { PreyGuard } from '../src/brain/PreyGuard.ts'
import { Resolver } from '../src/brain/Resolver.ts'
import { BlockClassifier } from '../src/perception/BlockClassifier.ts'
import { GridWorld } from '../src/world/GridWorld.ts'
import minecraftData from 'minecraft-data'

const VERSION = '1.21.4'

describe('food in the resolver', () => {
  const k = ItemKnowledge.for(VERSION)
  const resolver = (inv: Record<string, number>, nearby: string[] = []) =>
    new Resolver(k, { inventory: () => Object.entries(inv).map(([name, count]) => ({ name, count })), nearby: (b) => nearby.includes(b) })

  it('hunts cows for beef, then cooks it', () => {
    expect(resolver({}).next('cooked_beef', 5)).toEqual({ kind: 'hunt', item: 'beef', mobs: ['cow', 'mooshroom'] })
    expect(resolver({ beef: 5, furnace: 1, coal: 1 }).next('cooked_beef', 5)).toEqual({ kind: 'smelt', output: 'cooked_beef', input: 'beef', count: 5 })
  })

  it('builds the furnace and finds fuel the cooking needs', () => {
    // a furnace is a 3x3 recipe: without a table, the wood for one comes first
    expect(resolver({ beef: 5, cobblestone: 8 }).next('cooked_beef', 5)).toMatchObject({ kind: 'gather', key: 'log' })
    expect(resolver({ beef: 5, cobblestone: 8, crafting_table: 1 }).next('cooked_beef', 5)).toMatchObject({ kind: 'craft', item: 'furnace' })
    expect(resolver({ beef: 5, furnace: 1 }).next('cooked_beef', 5)).toMatchObject({ kind: 'gather', key: 'log' })
  })

  it('knows the other meats and animal materials', () => {
    expect(resolver({}).next('porkchop', 1)).toMatchObject({ kind: 'hunt', mobs: ['pig'] })
    expect(resolver({}).next('leather', 3)).toMatchObject({ kind: 'hunt', mobs: ['cow', 'mooshroom'] })
    expect(resolver({}).next('cooked_chicken', 2)).toMatchObject({ kind: 'hunt', mobs: ['chicken'] })
  })
})

describe('PreyGuard', () => {
  const classifier = BlockClassifier.for(VERSION)
  const registry = minecraftData(VERSION) as never
  const field = () => new GridWorld().fill(-20, 60, -20, 20, 63, 20, 'grass_block')
  const cow = (extra: Record<string, unknown> = {}) => ({ id: 1, name: 'cow', position: { x: 0.5, y: 64, z: 0.5 }, ...extra })

  it('leaves named, leashed and baby animals alone', () => {
    const g = new PreyGuard(field(), classifier, registry)
    expect(g.protection(cow(), 0)).toBeNull()
    expect(g.protection(cow({ id: 2, named: true }), 0)).toMatch(/name/)
    expect(g.protection(cow({ id: 3, leashed: true }), 0)).toMatch(/lead/)
    expect(g.protection(cow({ id: 4, baby: true }), 0)).toMatch(/baby/)
  })

  it('reads name tags and babies from mineflayer metadata', () => {
    const g = new PreyGuard(field(), classifier, registry)
    const keys = (minecraftData(VERSION).entitiesByName.cow as { metadataKeys: string[] }).metadataKeys
    const meta = (key: string, v: unknown) => Object.assign([], { [keys.indexOf(key)]: v })
    expect(g.protection(cow({ id: 5, metadata: meta('custom_name', '{"text":"Bessie"}') }), 0)).toMatch(/name/)
    expect(g.protection(cow({ id: 6, metadata: meta('baby', true) }), 0)).toMatch(/baby/)
    expect(g.protection(cow({ id: 7, metadata: meta('baby', false) }), 0)).toBeNull()
  })

  it('treats animals near fences, beds or chests as somebody\'s', () => {
    for (const block of ['oak_fence', 'red_bed', 'chest', 'cobblestone_wall', 'farmland']) {
      const w = field().set(5, 64, 0, block)
      expect(new PreyGuard(w, classifier, registry).protection(cow(), 0), block).toMatch(/someone's build/)
    }
    // a fence 12 blocks off is somebody else's business
    const far = field().set(12, 64, 0, 'oak_fence')
    expect(new PreyGuard(far, classifier, registry).protection(cow(), 0)).toBeNull()
  })
})

describe('food runs (physics sim)', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.42)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('hunts a cow when starving with nothing to eat, picks up the beef and eats', async () => {
    const a = await SCENARIOS.hungry()
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    expect(a.sim.pickups.map((p) => p.name)).toContain('beef')
    expect(a.sim.meals[0]?.name).toBe('beef')
    expect(a.sim.food).toBeGreaterThan(6)
  })

  it('spares named, baby, leashed and penned cows and hunts the wild one', async () => {
    const a = await SCENARIOS.spareTheirs()
    const [named, baby, leashed, penned, wild] = a.mobs
    expect([named, baby, leashed, penned].every((m) => m.isValid)).toBe(true)
    expect(wild.isValid).toBe(false)
    expect(a.sim.meals.length).toBeGreaterThan(0)
  })

  it('never hunts a penned animal, even when it is the only one', async () => {
    const a = arena({
      weapon: 'iron_sword',
      orchestrator: true,
      food: 6,
      build: (w) => {
        w.fill(10, 64, 6, 16, 64, 6, 'oak_fence').fill(10, 64, 12, 16, 64, 12, 'oak_fence')
        w.fill(10, 64, 6, 10, 64, 12, 'oak_fence').fill(16, 64, 6, 16, 64, 12, 'oak_fence')
      },
    })
    const penned = spawn(a, 'cow', 13.5, 9.5)
    await a.sim.runAsync(600)
    expect(penned.isValid).toBe(true)
    expect(a.sim.hits).toHaveLength(0)
  })

  it('on a shared body, only fetches food while working on a goal', async () => {
    const a = arena({ weapon: 'iron_sword', orchestrator: true, food: 6, sharedBody: true })
    const cow = spawn(a, 'cow', 18.5, 8.5)
    await a.sim.runAsync(300)
    expect(a.sim.hits).toHaveLength(0) // idle: the player is playing
    a.agent.orc!.setGoals([{ item: 'stick', count: 1 }])
    await a.sim.runAsync(2400, () => a.sim.meals.length > 0)
    expect(cow.isValid).toBe(false)
    expect(a.sim.meals.length).toBeGreaterThan(0)
  })
})
