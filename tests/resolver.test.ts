import { describe, expect, it } from 'vitest'
import { ItemKnowledge } from '../src/brain/ItemKnowledge.ts'
import { Resolver, type Step } from '../src/brain/Resolver.ts'

const k = ItemKnowledge.for('1.21.4')
const world = (inv: Record<string, number>, near: { table?: boolean; furnace?: boolean } = {}) => ({
  inventory: () => Object.entries(inv).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })),
  nearby: (b: 'crafting_table' | 'furnace') => (b === 'crafting_table' ? !!near.table : !!near.furnace),
})
const brief = (s: Step) => (s.kind === 'craft' ? `craft ${s.item} x${s.count}` : s.kind === 'gather' ? `gather ${s.key}` : s.kind === 'smelt' ? `smelt ${s.input}->${s.output} x${s.count}` : s.kind === 'blocked' ? `blocked: ${s.reason}` : 'have')

/** Play the resolver forward with a toy inventory model until the goal is met. */
function simulate(goal: string, count: number, start: Record<string, number> = {}, max = 200): string[] {
  const inv: Record<string, number> = { ...start }
  const add = (n: string, c: number) => (inv[n] = (inv[n] ?? 0) + c)
  const take = (key: string, c: number) => {
    for (const name of Object.keys(inv)) {
      if (c <= 0) break
      if (!(key === name || (key === 'planks' && name.endsWith('_planks')) || (key === 'log' && name.endsWith('_log')) || (key === 'stone_material' && name === 'cobblestone') || (key === 'coal_like' && name === 'coal'))) continue
      const t = Math.min(inv[name], c)
      inv[name] -= t
      c -= t
    }
  }
  const trace: string[] = []
  for (let i = 0; i < max; i++) {
    const r = new Resolver(k, world(inv, { table: (inv.crafting_table ?? 0) > 0, furnace: (inv.furnace ?? 0) > 0 }))
    const s = r.next(goal, count)
    trace.push(brief(s))
    if (s.kind === 'have' || s.kind === 'blocked') return trace
    if (s.kind === 'gather') {
      const drop = { log: 'oak_log', stone_material: 'cobblestone', coal_like: 'coal' }[s.key] ?? s.key
      add(drop, 1)
    } else if (s.kind === 'smelt') {
      take(s.input, s.count)
      take(inv.coal ? 'coal' : 'log', 1)
      add(s.output, s.count)
    } else if (s.kind === 'craft') {
      const rec = k.recipes(s.item)[0]
      for (const [ing, q] of rec.ingredients) take(ing, q * s.count)
      add(s.item, rec.yield * s.count)
    }
  }
  return trace
}

describe('Resolver', () => {
  it('starts a diamond chestplate from nothing by chopping wood', () => {
    const r = new Resolver(k, world({}))
    expect(brief(r.next('diamond_chestplate', 1))).toBe('gather log')
  })

  it('needs an iron pickaxe before mining diamonds', () => {
    const r = new Resolver(k, world({ stone_pickaxe: 1, stick: 4, raw_iron: 3, coal: 2, furnace: 1, crafting_table: 1 }))
    expect(brief(r.next('diamond', 1))).toBe('smelt raw_iron->iron_ingot x3')
  })

  it('mines diamonds once it holds an iron pickaxe', () => {
    const r = new Resolver(k, world({ iron_pickaxe: 1 }))
    const s = r.next('diamond', 15)
    expect(s.kind).toBe('gather')
    if (s.kind === 'gather') expect(s.source.blocks).toEqual(expect.arrayContaining(['diamond_ore', 'deepslate_diamond_ore']))
  })

  it('plays the whole chain from an empty inventory to a diamond chestplate', () => {
    const trace = simulate('diamond_chestplate', 1)
    expect(trace.at(-1)).toBe('have')
    const order = (s: string) => trace.findIndex((t) => t.startsWith(s))
    expect(order('craft wooden_pickaxe')).toBeGreaterThan(-1)
    expect(order('craft stone_pickaxe')).toBeGreaterThan(order('craft wooden_pickaxe'))
    expect(order('smelt raw_iron->iron_ingot')).toBeGreaterThan(order('craft furnace'))
    expect(order('craft iron_pickaxe')).toBeGreaterThan(order('smelt raw_iron'))
    expect(order('gather diamond')).toBeGreaterThan(order('craft iron_pickaxe'))
    expect(trace.filter((t) => t === 'gather diamond')).toHaveLength(8)
  })

  it('normalizes loose item names', () => {
    expect(k.normalizeItemName('Diamonds')).toBe('diamond')
    expect(k.normalizeItemName('diamond chestplate')).toBe('diamond_chestplate')
    expect(k.normalizeItemName('minecraft:iron_helmet')).toBe('iron_helmet')
  })
})
