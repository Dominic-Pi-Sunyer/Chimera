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

/** Prefer the most plentiful junk block so planks are spent last; never one that is reserved. */
export function pickPlaceable(bot: Pick<BotBody, 'inventory'>, reserved: Reserved = NONE): Item | null {
  const left = spare(bot, reserved)
  const items = placeableItems(bot)
    .filter((i) => (left.get(i.name) ?? 0) > 0)
    .sort((a, b) => Number(a.name.endsWith('_planks')) - Number(b.name.endsWith('_planks')) || (left.get(b.name) ?? 0) - (left.get(a.name) ?? 0))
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
