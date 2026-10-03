import minecraftData from 'minecraft-data'

/**
 * Item groups: interchangeable ingredients. Recipes in minecraft-data are
 * expanded per variant (12 wooden pickaxe recipes, one per plank type), so
 * the resolver reasons about groups and lets mineflayer pick the concrete
 * variant that matches the inventory at craft time.
 */
export const GROUPS: Record<string, (name: string) => boolean> = {
  log: (n) => /_(log|stem)$/.test(n) || /^stripped_.*_(log|stem)$/.test(n),
  planks: (n) => n.endsWith('_planks'),
  stone_material: (n) => n === 'cobblestone' || n === 'cobbled_deepslate' || n === 'blackstone',
  coal_like: (n) => n === 'coal' || n === 'charcoal',
}

/** The group an item belongs to (for recipe ingredients), else the item itself. */
export function groupOf(name: string): string {
  for (const [g, pred] of Object.entries(GROUPS)) if (pred(name)) return g
  return name
}

export function isGroup(key: string): boolean {
  return key in GROUPS
}

export function matches(key: string, itemName: string): boolean {
  const g = GROUPS[key]
  return g ? g(itemName) : itemName === key
}

/** Furnace recipes the bot knows (vanilla, 200 ticks per item). */
export const SMELTING: Record<string, string> = {
  iron_ingot: 'raw_iron',
  gold_ingot: 'raw_gold',
  copper_ingot: 'raw_copper',
  glass: 'sand',
  stone: 'cobblestone',
  smooth_stone: 'stone',
  charcoal: 'log',
  cooked_beef: 'beef',
  cooked_porkchop: 'porkchop',
  cooked_chicken: 'chicken',
  cooked_mutton: 'mutton',
  cooked_rabbit: 'rabbit',
}

/**
 * What animals drop when killed. Only passive animals are listed: hunting
 * never starts a fight. (Block drops come from minecraft-data; mob loot
 * does not, so it lives here.)
 */
export const MOB_DROPS: Readonly<Record<string, readonly string[]>> = {
  beef: ['cow', 'mooshroom'],
  leather: ['cow', 'mooshroom'],
  porkchop: ['pig'],
  mutton: ['sheep'],
  chicken: ['chicken'],
  feather: ['chicken'],
  rabbit: ['rabbit'],
  rabbit_hide: ['rabbit'],
}

/** Raw meat by animal, and what it cooks into. */
export const MEAT_OF: Readonly<Record<string, string>> = { cow: 'beef', mooshroom: 'beef', pig: 'porkchop', sheep: 'mutton', chicken: 'chicken', rabbit: 'rabbit' }
export const COOKED: Readonly<Record<string, string>> = { beef: 'cooked_beef', porkchop: 'cooked_porkchop', mutton: 'cooked_mutton', chicken: 'cooked_chicken', rabbit: 'cooked_rabbit' }

/** Never eaten: they poison or sicken (raw chicken gives Hunger 30% of the time). */
export const UNSAFE_FOOD: ReadonlySet<string> = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'chorus_fruit', 'chicken', 'suspicious_stew'])

/** Items smelted per unit of fuel. */
export const FUEL_VALUE: Array<[string, number]> = [
  ['coal', 8],
  ['charcoal', 8],
  ['log', 1.5],
  ['planks', 1.5],
  ['stick', 0.5],
]

/**
 * Natural blocks the bot may target for mining. Everything else (furnaces,
 * chests, storage blocks) is never a mining target, even if it drops the
 * wanted item.
 */
const NATURAL = /(_ore$|^ancient_debris$|^stone$|^deepslate$|^cobblestone$|^dirt$|^grass_block$|^coarse_dirt$|^sand$|^red_sand$|^gravel$|^clay$|^obsidian$|^andesite$|^diorite$|^granite$|^tuff$|^calcite$|^netherrack$|^blackstone$|_log$|_stem$)/

export const PICKAXES = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe', 'golden_pickaxe']

export interface MiningSource {
  /** Block names that drop the item. */
  blocks: string[]
  /** Pickaxes able to harvest at least one of them (empty: any tool or hand works). */
  tools: string[]
}

export interface HuntingSource {
  /** Entity names that drop the item when killed. */
  mobs: string[]
}

export interface RecipeOption {
  /** Group-normalised ingredient counts for one craft. */
  ingredients: Map<string, number>
  yield: number
  /** Needs a 3x3 grid (crafting table). */
  table: boolean
}

/** Precomputed recipe, smelting and mining knowledge for one protocol version. */
export class ItemKnowledge {
  readonly data: ReturnType<typeof minecraftData>
  private readonly recipeCache = new Map<string, RecipeOption[]>()
  private readonly sources = new Map<string, MiningSource>()

  private static cache = new Map<string, ItemKnowledge>()
  static for(version: string): ItemKnowledge {
    let k = ItemKnowledge.cache.get(version)
    if (!k) {
      k = new ItemKnowledge(version)
      ItemKnowledge.cache.set(version, k)
    }
    return k
  }

  private constructor(readonly version: string) {
    this.data = minecraftData(version)
    for (const b of this.data.blocksArray) {
      if (!NATURAL.test(b.name)) continue
      const toolNames = b.harvestTools ? Object.keys(b.harvestTools).map((id) => this.data.items[Number(id)]?.name).filter(Boolean) : []
      for (const dropId of b.drops ?? []) {
        const drop = this.data.items[typeof dropId === 'number' ? dropId : (dropId as { drop: number }).drop]?.name
        if (!drop) continue
        // any log counts for 'log'; a build that wants oak logs asks for 'oak_log' itself
        for (const key of groupOf(drop) === 'log' ? ['log', drop] : [drop]) {
          const s = this.sources.get(key) ?? { blocks: [], tools: [] }
          if (!s.blocks.includes(b.name)) s.blocks.push(b.name)
          for (const t of toolNames) if (!s.tools.includes(t as string)) s.tools.push(t as string)
          this.sources.set(key, s)
        }
      }
    }
    // a group of drops: the stone-ish ingredients come from stone, deepslate or blackstone
    const stone = ['cobblestone', 'cobbled_deepslate', 'blackstone'].map((n) => this.sources.get(n)).filter(Boolean) as MiningSource[]
    this.sources.set('stone_material', { blocks: stone.flatMap((s) => s.blocks), tools: [...new Set(stone.flatMap((s) => s.tools))] })
    const coal = this.sources.get('coal')
    if (coal) this.sources.set('coal_like', coal)
  }

  isItem(name: string): boolean {
    return !!this.data.itemsByName[name] || isGroup(name)
  }

  miningSource(key: string): MiningSource | null {
    return this.sources.get(key) ?? null
  }

  huntingSource(key: string): HuntingSource | null {
    const mobs = MOB_DROPS[key]
    return mobs ? { mobs: [...mobs] } : null
  }

  /** Distinct (group-normalised) recipes producing `item`, cheapest-looking first. */
  recipes(item: string): RecipeOption[] {
    const cached = this.recipeCache.get(item)
    if (cached) return cached
    const id = this.data.itemsByName[item]?.id
    const raw = id === undefined ? [] : ((this.data.recipes as Record<number, any[]>)[id] ?? [])
    const seen = new Set<string>()
    const out: RecipeOption[] = []
    for (const r of raw) {
      const ids: Array<number | null> = r.inShape ? (r.inShape as Array<Array<number | null>>).flat() : (r.ingredients as number[])
      const ingredients = new Map<string, number>()
      for (const ing of ids) {
        if (ing === null || ing === undefined) continue
        const ingId = typeof ing === 'number' ? ing : (ing as { id: number }).id
        const name = this.data.items[ingId]?.name
        if (!name) continue
        const k = groupOf(name)
        ingredients.set(k, (ingredients.get(k) ?? 0) + 1)
      }
      const table = r.inShape ? r.inShape.length > 2 || r.inShape.some((row: unknown[]) => row.length > 2) : ids.length > 4
      const sig = [...ingredients.entries()].sort().map(([k, n]) => `${k}:${n}`).join(',') + `|${table}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push({ ingredients, yield: r.result.count ?? 1, table })
    }
    // prefer recipes made of common materials: fewer distinct ingredients, then smaller grids
    out.sort((a, b) => a.ingredients.size - b.ingredients.size || Number(a.table) - Number(b.table))
    this.recipeCache.set(item, out)
    return out
  }

  /** The log a specific wood's planks are made from ("oak_planks" -> "oak_log", "crimson_planks" -> "crimson_stem"). */
  logFor(planks: string): string | null {
    const base = planks.replace(/_planks$/, '')
    for (const suffix of ['_log', '_stem']) if (this.data.itemsByName[base + suffix]) return base + suffix
    return null
  }

  /** Concrete planks item to craft from a given log item. */
  planksFor(logName: string): string | null {
    const base = logName.replace(/^stripped_/, '').replace(/_(log|stem|wood|hyphae)$/, '')
    const planks = `${base}_planks`
    return this.data.itemsByName[planks] ? planks : null
  }

  /** Best-effort mapping of loose names ("diamonds", "iron", "chestplate") to item ids. */
  normalizeItemName(raw: string): string | null {
    let n = raw.trim().toLowerCase().replace(/^minecraft:/, '').replace(/[\s-]+/g, '_')
    if (this.data.itemsByName[n]) return n
    const aliases: Record<string, string> = {
      diamonds: 'diamond', iron: 'iron_ingot', gold: 'gold_ingot', copper: 'copper_ingot', coal_ore: 'coal',
      wood: 'log', logs: 'log', plank: 'planks', cobble: 'cobblestone', stone: 'cobblestone', sticks: 'stick',
      table: 'crafting_table', workbench: 'crafting_table', emeralds: 'emerald', torches: 'torch',
    }
    if (aliases[n]) return aliases[n]
    if (n.endsWith('s') && this.data.itemsByName[n.slice(0, -1)]) return n.slice(0, -1)
    if (isGroup(n)) return n
    return null
  }
}
