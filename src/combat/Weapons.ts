import { attackSpeedOf } from './TimingManager.ts'

/** Base melee damage by item (vanilla 1.21 attributes). Empty hand and anything else: 1. */
export const ATTACK_DAMAGE: Readonly<Record<string, number>> = {
  wooden_sword: 4, golden_sword: 4, stone_sword: 5, iron_sword: 6, diamond_sword: 7, netherite_sword: 8,
  wooden_axe: 7, golden_axe: 7, stone_axe: 9, iron_axe: 9, diamond_axe: 9, netherite_axe: 10,
  wooden_pickaxe: 2, golden_pickaxe: 2, stone_pickaxe: 3, iron_pickaxe: 4, diamond_pickaxe: 5, netherite_pickaxe: 6,
  wooden_shovel: 2.5, golden_shovel: 2.5, stone_shovel: 3.5, iron_shovel: 4.5, diamond_shovel: 5.5, netherite_shovel: 6.5,
  trident: 9, mace: 6,
}

/** A mob ignores hits inside its 10-tick hurt window, so more than two full hits a second is wasted. */
export const HURT_TICKS = 10
const MAX_USEFUL_HITS_PER_SECOND = 20 / HURT_TICKS

/** Sustained damage per second at full charge, capped by the target's hurt window. */
export function meleeScore(itemName: string | null | undefined): number {
  const damage = (itemName && ATTACK_DAMAGE[itemName]) || 1
  return damage * Math.min(attackSpeedOf(itemName), MAX_USEFUL_HITS_PER_SECOND)
}

/** The carried item with the best sustained melee damage; null when nothing beats bare hands. */
export function bestWeapon<T extends { name: string }>(items: T[]): T | null {
  let best: T | null = null
  let bestScore = meleeScore(null)
  for (const it of items) {
    const s = meleeScore(it.name)
    if (s > bestScore) {
      best = it
      bestScore = s
    }
  }
  return best
}
