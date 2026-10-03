import { FUEL_VALUE, isGroup, type ItemKnowledge, matches, type MiningSource, PICKAXES, SMELTING } from './ItemKnowledge.ts'

/** What the resolver needs to know about the world, kept narrow so it is testable without a bot. */
export interface ResolverWorld {
  inventory(): Array<{ name: string; count: number }>
  /** Is a placed crafting table / furnace within reach right now? */
  nearby(block: 'crafting_table' | 'furnace'): boolean
}

export type Step =
  | { kind: 'have' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'craft'; item: string; count: number; table: boolean }
  | { kind: 'smelt'; output: string; input: string; count: number }
  | { kind: 'gather'; key: string; source: MiningSource }
  /** Kill one of these animals and pick up what it drops. */
  | { kind: 'hunt'; item: string; mobs: string[] }

/** Cheapest-first order when a pickaxe tier must be crafted. Gold is never chosen. */
const CRAFTABLE_PICKAXES = PICKAXES.filter((p) => p !== 'golden_pickaxe')

/**
 * Backward chaining from "have N of X" to the single next action.
 *
 * Strategy order per item: already have it -> mine/chop it (if a natural
 * block drops it; first making sure a pickaxe of the right tier is in hand)
 * -> hunt it (meat, leather and feathers come from animals) -> smelt it ->
 * craft it. Mining comes before crafting so that raw
 * materials are never "crafted" out of their storage blocks (diamond from a
 * diamond block from diamonds...). A visiting set breaks any remaining
 * cycles. The resolver is stateless: ORC_AI calls it again after every
 * completed task and it re-derives the next step from the live inventory.
 */
export class Resolver {
  constructor(
    private readonly k: ItemKnowledge,
    private readonly world: ResolverWorld,
  ) {}

  count(key: string): number {
    return this.world.inventory().filter((i) => matches(key, i.name)).reduce((n, i) => n + i.count, 0)
  }

  next(item: string, need: number): Step {
    return this.resolve(item, need, new Set())
  }

  private hasAny(names: string[]): boolean {
    return this.world.inventory().some((i) => names.includes(i.name))
  }

  private resolve(key: string, need: number, visiting: Set<string>): Step {
    const have = this.count(key)
    if (have >= need) return { kind: 'have' }
    if (visiting.has(key)) return { kind: 'blocked', reason: `cycle at ${key}` }
    const missing = need - have
    const v = new Set(visiting).add(key)

    if (key === 'planks') {
      const logs = this.resolve('log', Math.ceil(missing / 4), v)
      if (logs.kind !== 'have') return logs
      const log = this.world.inventory().find((i) => matches('log', i.name))!
      const planks = this.k.planksFor(log.name)
      if (!planks) return { kind: 'blocked', reason: `no planks recipe for ${log.name}` }
      return { kind: 'craft', item: planks, count: Math.ceil(missing / 4), table: false }
    }

    // one wood's planks come from that wood's logs (a build wants oak planks, not any planks)
    const log = key !== 'planks' && matches('planks', key) ? this.k.logFor(key) : null
    if (log) {
      const logs = this.resolve(log, Math.ceil(missing / 4), v)
      if (logs.kind !== 'have') return logs
      return { kind: 'craft', item: key, count: Math.ceil(missing / 4), table: false }
    }

    const source = this.k.miningSource(key)
    if (source) {
      if (source.tools.length > 0 && !this.hasAny(source.tools)) {
        const tool = CRAFTABLE_PICKAXES.find((p) => source.tools.includes(p))
        if (!tool) return { kind: 'blocked', reason: `no craftable tool can harvest ${key}` }
        return this.resolve(tool, 1, v)
      }
      return { kind: 'gather', key, source }
    }

    const prey = this.k.huntingSource(key)
    if (prey) return { kind: 'hunt', item: key, mobs: prey.mobs }

    const input = SMELTING[key]
    if (input) {
      const r = this.resolve(input, missing, v)
      if (r.kind !== 'have') return r
      if (!this.world.nearby('furnace') && this.count('furnace') === 0) {
        const f = this.resolve('furnace', 1, v)
        if (f.kind !== 'have') return f
      }
      const fuel = this.fuelFor(missing, v)
      if (fuel) return fuel
      return { kind: 'smelt', output: key, input: this.concreteInput(input), count: missing }
    }

    if (isGroup(key)) return { kind: 'blocked', reason: `no way to obtain any ${key}` }
    const recipes = this.k.recipes(key)
    if (recipes.length === 0) return { kind: 'blocked', reason: `no way to obtain ${key}` }

    // a recipe we can craft right now wins; otherwise the first one whose inputs are obtainable
    let firstBlocked: Step | null = null
    for (const pass of [0, 1]) {
      for (const r of recipes) {
        const crafts = Math.ceil(missing / r.yield)
        let pending: Step | null = null
        for (const [ing, qty] of r.ingredients) {
          if (pass === 0) {
            if (this.count(ing) < qty * crafts) {
              pending = { kind: 'blocked', reason: 'not in inventory' }
              break
            }
            continue
          }
          const s = this.resolve(ing, qty * crafts, v)
          if (s.kind !== 'have') {
            pending = s
            break
          }
        }
        if (pending && pending.kind === 'blocked') {
          if (pass === 1) firstBlocked ??= pending
          continue
        }
        if (pending) return pending
        if (r.table && !this.world.nearby('crafting_table') && this.count('crafting_table') === 0) {
          const t = this.resolve('crafting_table', 1, v)
          if (t.kind !== 'have') return t
        }
        return { kind: 'craft', item: key, count: crafts, table: r.table }
      }
    }
    return firstBlocked ?? { kind: 'blocked', reason: `no usable recipe for ${key}` }
  }

  /** Make sure there is enough fuel for `items` smelts; returns the step to get more, or null. */
  private fuelFor(items: number, v: Set<string>): Step | null {
    let capacity = 0
    for (const [key, per] of FUEL_VALUE) capacity += this.count(key) * per
    if (capacity >= items) return null
    // with a pickaxe, coal is the efficient fuel; without one, burn logs
    if (this.hasAny(PICKAXES)) return this.resolve('coal_like', Math.ceil(items / 8), v)
    return this.resolve('log', Math.ceil(items / 1.5), v)
  }

  private concreteInput(key: string): string {
    if (!isGroup(key)) return key
    return this.world.inventory().find((i) => matches(key, i.name))?.name ?? key
  }
}
