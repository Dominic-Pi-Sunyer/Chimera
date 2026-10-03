import type { Block } from 'prismarine-block'
import type { Lease } from '../actuators/ActionDispatcher.ts'
import type { AgentContext } from '../AgentContext.ts'

const TOOL_SUFFIXES = ['_pickaxe', '_axe', '_shovel', '_hoe', '_sword']

/**
 * Durability is the scarce resource on a long mining trip: an iron pickaxe
 * that wears out on stone has to be re-made from smelted iron. Tools are
 * scored by dig time x (1 + preciousness), so stone gets the stone pickaxe and
 * the iron one is saved for iron/diamond ore, where it is required anyway.
 */
const PRECIOUS: Record<string, number> = {
  iron_pickaxe: 1.5, diamond_pickaxe: 3, netherite_pickaxe: 3, golden_pickaxe: 0.5,
  iron_axe: 1, diamond_axe: 2, netherite_axe: 2, iron_shovel: 1, diamond_shovel: 2, netherite_shovel: 2,
}

type Item = NonNullable<AgentContext['bot']['heldItem']>

function nearlyBroken(item: Item): boolean {
  const used = (item as unknown as { durabilityUsed?: number }).durabilityUsed ?? 0
  const max = (item as unknown as { maxDurability?: number }).maxDurability ?? 0
  return max > 0 && max - used <= 2
}

/** Equip the best carried tool (or bare hand) for `block`. No-op if already holding it. */
export async function equipBestTool(ctx: AgentContext, lease: Lease, block: Block): Promise<void> {
  const { bot, oracle, dispatcher } = ctx
  const harvest = block.harvestTools as Record<string, boolean> | undefined
  const canHarvest = (type: number | null) => !harvest || (type !== null && !!harvest[type])
  const candidates: Array<Item | null> = [null, ...bot.inventory.items().filter((i) => TOOL_SUFFIXES.some((s) => i.name.endsWith(s)) || i.name === 'shears')]
  const anyHarvests = candidates.some((c) => canHarvest(c?.type ?? null))
  let best: Item | null = null
  let bestScore = Infinity
  for (const c of candidates) {
    const type = c?.type ?? null
    if (anyHarvests && !canHarvest(type)) continue // wrong tier: the block would drop nothing
    if (c && nearlyBroken(c) && candidates.filter((o) => o && canHarvest(o.type)).length > 1) continue
    const ticks = oracle.ticks(block.stateId, { type })
    const score = ticks * (1 + (c ? PRECIOUS[c.name] ?? 0 : 0))
    if (score < bestScore) {
      best = c
      bestScore = score
    }
  }
  const held = bot.heldItem
  if (best && best.type !== held?.type) await dispatcher.equip(lease, best)
}

/** Best pickaxe in the inventory, for estimating dig costs when planning. */
export function planningPickaxe(ctx: Pick<AgentContext, 'bot'>): number | null {
  const order = ['netherite_pickaxe', 'diamond_pickaxe', 'iron_pickaxe', 'stone_pickaxe', 'golden_pickaxe', 'wooden_pickaxe']
  const items = ctx.bot.inventory.items()
  for (const name of order) {
    const it = items.find((i) => i.name === name)
    if (it) return it.type
  }
  return ctx.bot.heldItem?.type ?? null
}
