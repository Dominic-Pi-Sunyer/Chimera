import type { BotBody } from './ActionDispatcher.ts'

type Item = NonNullable<BotBody['heldItem']>

/**
 * Blocks the bot is willing to spend on bridges and pillars: common, solid,
 * not affected by gravity, and not something it will want back later.
 */
export const PLACEABLE = new Set([
  'dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'stone', 'andesite', 'diorite',
  'granite', 'deepslate', 'tuff', 'blackstone', 'basalt', 'end_stone', 'mossy_cobblestone',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks',
])

/** Items held back for something else (a build's materials), by name: never spent on bridges and pillars. */
export type Reserved = ReadonlyMap<string, number>
const NONE: Reserved = new Map()

export function placeableItems(bot: Pick<BotBody, 'inventory'>): Item[] {
  return bot.inventory.items().filter((i) => PLACEABLE.has(i.name))
}

/** Spare placeable blocks: what is carried beyond what is reserved. */
function spare(bot: Pick<BotBody, 'inventory'>, reserved: Reserved): Map<string, number> {
  const out = new Map<string, number>()
  for (const i of placeableItems(bot)) out.set(i.name, (out.get(i.name) ?? 0) + i.count)
  for (const [name, n] of out) out.set(name, Math.max(0, n - (reserved.get(name) ?? 0)))
  return out
}

export function countPlaceable(bot: Pick<BotBody, 'inventory'>, reserved: Reserved = NONE): number {
  let n = 0
  for (const v of spare(bot, reserved).values()) n += v
  return n
}

/**
 * Planks last; then a stack already in the hotbar (no swap with the tool in
 * use); then the most plentiful. Never one that is reserved.
 */
export function pickPlaceable(bot: Pick<BotBody, 'inventory'>, reserved: Reserved = NONE): Item | null {
  const left = spare(bot, reserved)
  const inBag = (i: Item) => Number(i.slot < HOTBAR_LO || i.slot > HOTBAR_HI)
  const items = placeableItems(bot)
    .filter((i) => (left.get(i.name) ?? 0) > 0)
    .sort((a, b) => Number(a.name.endsWith('_planks')) - Number(b.name.endsWith('_planks')) || inBag(a) - inBag(b) || (left.get(b.name) ?? 0) - (left.get(a.name) ?? 0))
  return items[0] ?? null
}

export function countItem(bot: Pick<BotBody, 'inventory'>, pred: (name: string) => boolean): number {
  return bot.inventory.items().filter((i) => pred(i.name)).reduce((n, i) => n + i.count, 0)
}

/** Inventory summary keyed by item name (for the blackboard / LLM bridge). */
export function inventorySummary(bot: Pick<BotBody, 'inventory'>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const i of bot.inventory.items()) out[i.name] = (out[i.name] ?? 0) + i.count
  return out
}

/* ------------------------------ making room ------------------------------ */

/** Main inventory and hotbar, in window slot numbers (the same for every body). */
const MAIN_LO = 9
const MAIN_HI = 44
/** The hotbar: the item in hand is HOTBAR_LO + the selected hotbar index. */
const HOTBAR_LO = 36
const HOTBAR_HI = 44

/**
 * What piles up while mining and is least worth carrying, least worth first.
 * Making room drops these and nothing else: never tools, armour, food, ores,
 * ingots, gems, or what a goal or a build wants.
 */
export const JUNK = [
  'gravel', 'dirt', 'coarse_dirt', 'rooted_dirt', 'mud', 'andesite', 'diorite', 'granite', 'tuff', 'calcite',
  'dripstone_block', 'pointed_dripstone', 'netherrack', 'cobbled_deepslate', 'cobblestone', 'sand', 'red_sand',
  'flint', 'rotten_flesh', 'poisonous_potato', 'wheat_seeds',
] as const
/** One stack of the first of these it carries stays, for pillars, bridges and a furnace. */
const SCAFFOLD_KEEP = 64
const SCAFFOLD_PREFERENCE = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'andesite', 'diorite', 'granite', 'tuff']

function mainItems(bot: Pick<BotBody, 'inventory'>): Item[] {
  return bot.inventory.slots.filter((s, i): s is Item => !!s && i >= MAIN_LO && i <= MAIN_HI)
}

/** Empty slots in the main inventory and hotbar. */
export function freeSlots(bot: Pick<BotBody, 'inventory'>): number {
  let n = 0
  for (let i = MAIN_LO; i <= MAIN_HI; i++) if (!bot.inventory.slots[i]) n++
  return n
}

/** Could one more of this item be picked up: an empty slot, or a stack of it that is not full? */
export function roomFor(bot: Pick<BotBody, 'inventory'>, name: string): boolean {
  if (freeSlots(bot) > 0) return true
  return mainItems(bot).some((i) => i.name === name && i.count < ((i as { stackSize?: number }).stackSize ?? 64))
}

/** The item an item entity on the ground holds (mod and sim report it; mineflayer decodes its metadata). */
export function droppedItemName(e: unknown): string | null {
  const x = e as { item?: { name?: string }; getDroppedItem?: () => { name: string } | null }
  return x.item?.name ?? x.getDroppedItem?.()?.name ?? null
}

/**
 * Junk stacks that can go to make room, least worth keeping first: whole
 * stacks only, never into what is reserved, and one stack of a scaffold
 * block always stays. Smallest stacks go first, so what stays sits in full ones.
 */
export function junkToToss(bot: Pick<BotBody, 'inventory'>, reserved: Reserved = NONE, maxStacks = Infinity): Item[] {
  const items = mainItems(bot)
  const total = new Map<string, number>()
  for (const i of items) total.set(i.name, (total.get(i.name) ?? 0) + i.count)
  const keep = new Map(reserved)
  const scaffold = SCAFFOLD_PREFERENCE.find((n) => (total.get(n) ?? 0) > 0)
  if (scaffold) keep.set(scaffold, Math.max(keep.get(scaffold) ?? 0, SCAFFOLD_KEEP))
  const out: Item[] = []
  for (const name of JUNK) {
    let spare = (total.get(name) ?? 0) - (keep.get(name) ?? 0)
    for (const it of items.filter((i) => i.name === name).sort((a, b) => a.count - b.count)) {
      if (it.count > spare) break
      out.push(it)
      spare -= it.count
      if (out.length >= maxStacks) return out
    }
  }
  return out
}

/* ------------------------------ the hotbar ------------------------------ */

/** Tools, weapons and armour: each copy wears differently, so one is never taken for another of the same name. */
const TOOL = /(_pickaxe|_axe|_shovel|_hoe|_sword|_helmet|_chestplate|_leggings|_boots)$|^(shears|bow|crossbow|trident|mace|shield|flint_and_steel|fishing_rod|brush)$/

/** How much a player would mind losing this from the hotbar: junk least, tools and weapons most. */
function keepRank(name: string): number {
  if (TOOL.test(name)) return 2
  return (JUNK as readonly string[]).includes(name) ? 0 : 1
}

/** Hotbar indexes are 0-8; `swap` is the window slot the item comes from. */
export type HotbarMove = { select: number } | { swap: number; into: number }

/**
 * How to get `item` into the hand, the way a player would. If the hotbar
 * already has it, select that slot; for blocks, any stack of the same kind
 * will do. Otherwise swap it in from the main inventory: into an empty
 * hotbar slot, or else into the one the player would miss least. Never over
 * the item in hand: that is the tool it is working with, and swapping the
 * two back and forth made every pillar step slow. Null: not carried.
 */
export function hotbarMove(slots: ReadonlyArray<{ name: string } | null | undefined>, item: { name: string; slot?: number }, held: number): HotbarMove | null {
  const inHotbar = (i: number) => i >= HOTBAR_LO && i <= HOTBAR_HI
  const exact = item.slot !== undefined && slots[item.slot]?.name === item.name ? item.slot : -1
  if (inHotbar(exact)) return { select: exact - HOTBAR_LO }
  if (exact < 0 || !TOOL.test(item.name)) {
    if (slots[HOTBAR_LO + held]?.name === item.name) return { select: held }
    for (let i = HOTBAR_LO; i <= HOTBAR_HI; i++) if (slots[i]?.name === item.name) return { select: i - HOTBAR_LO }
  }
  let from = exact
  if (from < 0) for (let i = MAIN_LO; i < HOTBAR_LO && from < 0; i++) if (slots[i]?.name === item.name) from = i
  if (from < 0) return null
  for (let h = 0; h <= 8; h++) if (!slots[HOTBAR_LO + h]) return { swap: from, into: h }
  let into = -1
  for (let h = 8; h >= 0; h--) {
    if (h === held) continue
    if (into < 0 || keepRank(slots[HOTBAR_LO + h]!.name) < keepRank(slots[HOTBAR_LO + into]!.name)) into = h
  }
  return { swap: from, into }
}
