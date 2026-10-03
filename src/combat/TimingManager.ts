/**
 * Melee timing for the 1.9+ combat system.
 *
 * Vanilla tracks `attackStrengthTicker`, reset whenever the player attacks or
 * switches the main-hand item. Strength is
 *   clamp((ticker + 0.5) / (20 / attackSpeed), 0, 1)
 * and scales damage by 0.2 + 0.8 * strength^2. A hit is critical when
 * strength > 0.9 and the attacker is falling (fallDistance > 0, not on
 * ground), not climbing, not in water, not blind, not riding, and NOT
 * sprinting. Sprinting is the detail most bots miss.
 */

/** Base attack speed (attacks/second) by held item, from vanilla 1.20/1.21 item attributes. */
export const ATTACK_SPEED: Readonly<Record<string, number>> = {
  wooden_sword: 1.6, stone_sword: 1.6, iron_sword: 1.6, golden_sword: 1.6, diamond_sword: 1.6, netherite_sword: 1.6,
  wooden_axe: 0.8, stone_axe: 0.8, iron_axe: 0.9, golden_axe: 1.0, diamond_axe: 1.0, netherite_axe: 1.0,
  wooden_pickaxe: 1.2, stone_pickaxe: 1.2, iron_pickaxe: 1.2, golden_pickaxe: 1.2, diamond_pickaxe: 1.2, netherite_pickaxe: 1.2,
  wooden_shovel: 1.0, stone_shovel: 1.0, iron_shovel: 1.0, golden_shovel: 1.0, diamond_shovel: 1.0, netherite_shovel: 1.0,
  wooden_hoe: 1.0, stone_hoe: 2.0, iron_hoe: 3.0, golden_hoe: 1.0, diamond_hoe: 4.0, netherite_hoe: 4.0,
  trident: 1.1,
  mace: 0.6,
}
/** Empty hand and every non-weapon item. */
export const BASE_ATTACK_SPEED = 4.0
/** Survival entity interaction range (eye to target hitbox), 1.20.5+ `entity_interaction_range` default. */
export const MELEE_REACH = 3.0
export const ATTACK_READY = 0.95
const CRIT_STRENGTH = 0.9

export function attackSpeedOf(itemName: string | null | undefined): number {
  return (itemName && ATTACK_SPEED[itemName]) || BASE_ATTACK_SPEED
}

/** Ticks for a full recharge: 20 / attackSpeed (sword 12.5, wooden axe 25, fist 5). */
export function cooldownTicks(attackSpeed: number): number {
  return 20 / attackSpeed
}

/** Vanilla getAttackStrengthScale(adjustTicks) with the 0.5 the server applies on attack. */
export function attackStrength(ticksSinceReset: number, attackSpeed: number, adjustTicks = 0.5): number {
  const s = (ticksSinceReset + adjustTicks) / cooldownTicks(attackSpeed)
  return s < 0 ? 0 : s > 1 ? 1 : s
}

export function damageMultiplier(strength: number): number {
  return 0.2 + strength * strength * 0.8
}

/** Consecutive downward ticks before a hit counts as a crit (see BodyState.fallTicks). */
export const CRIT_FALL_TICKS = 2

/**
 * Vertical jump arc from vanilla player physics: initial vy 0.42, then each
 * tick y += vy; vy = (vy - 0.08) * 0.98. Returns the first tick by which the
 * body has moved down CRIT_FALL_TICKS ticks in a row (the crit window opens)
 * and the tick the player is back at the take-off height.
 */
export function jumpArc(): { fallStartTick: number; landTick: number } {
  let y = 0
  let vy = 0.42
  let falling = 0
  let fallStartTick = -1
  for (let t = 1; t < 40; t++) {
    y += vy
    falling = vy < 0 ? falling + 1 : 0
    vy = (vy - 0.08) * 0.98
    if (fallStartTick < 0 && falling >= CRIT_FALL_TICKS) fallStartTick = t
    if (y <= 0) return { fallStartTick, landTick: t }
  }
  return { fallStartTick, landTick: 40 }
}

const ARC = jumpArc()

export interface BodyState {
  onGround: boolean
  /**
   * Consecutive ticks the body has actually moved down while airborne. The
   * server only grants a crit once its fallDistance > 0, i.e. after a
   * downward movement packet, and the attack packet of a tick arrives before
   * that tick's movement. Velocity turning negative is therefore one tick too
   * early (no crit); requiring two measured downward ticks is safe for both a
   * mineflayer bot and a real client.
   */
  fallTicks: number
  inWater: boolean
  onClimbable: boolean
  sprinting: boolean
  /** Is there headroom to jump (two clear voxels above the head)? */
  canJump: boolean
}

export type StrikeDecision = 'attack' | 'jump' | 'wait'

export class TimingManager {
  /** Ticks since the last attack/item switch. Starts charged. */
  ticksSinceReset = 100
  private heldItem: string | null = null
  /** Don't bother jump-critting with fast weapons: the jump costs more DPS than the crit gains. */
  readonly critMinCooldown: number

  constructor(opts: { critMinCooldown?: number } = {}) {
    this.critMinCooldown = opts.critMinCooldown ?? 10
  }

  tick(): void {
    this.ticksSinceReset++
  }

  onAttack(): void {
    this.ticksSinceReset = 0
  }

  /** Vanilla resets the ticker whenever the main-hand item changes. */
  onHeldItem(name: string | null): void {
    if (name !== this.heldItem) {
      this.heldItem = name
      this.ticksSinceReset = 0
    }
  }

  get attackSpeed(): number {
    return attackSpeedOf(this.heldItem)
  }
  get cooldown(): number {
    return cooldownTicks(this.attackSpeed)
  }
  get strength(): number {
    return attackStrength(this.ticksSinceReset, this.attackSpeed)
  }

  /** Whole ticks until strength >= threshold. */
  ticksUntilReady(threshold = ATTACK_READY): number {
    const need = Math.ceil(threshold * this.cooldown - 0.5)
    return Math.max(0, need - this.ticksSinceReset)
  }

  canAttack(distance: number): boolean {
    return this.strength >= ATTACK_READY && distance <= MELEE_REACH
  }

  canCrit(b: BodyState): boolean {
    return this.strength > CRIT_STRENGTH && !b.onGround && b.fallTicks >= CRIT_FALL_TICKS && !b.inWater && !b.onClimbable && !b.sprinting
  }

  /** Are crits worth it with the current weapon? */
  get critsWorthwhile(): boolean {
    return this.cooldown >= this.critMinCooldown
  }

  /**
   * One decision per tick:
   *  - charged, in reach, and falling (or crits not worthwhile) -> attack
   *  - airborne on the way up while charged: wait for the descent (the crit
   *    window opens ARC.fallStartTick ticks into a jump)
   *  - on the ground and the charge will land inside the next jump's
   *    descent -> jump now, so the strike lines up with the crit window
   */
  decide(b: BodyState, distance: number, opts: { crits?: boolean } = {}): StrikeDecision {
    const inReach = distance <= MELEE_REACH
    const crits = (opts.crits ?? true) && this.critsWorthwhile && !b.inWater && !b.onClimbable
    if (this.canAttack(distance)) {
      if (!crits) return 'attack'
      if (this.canCrit(b)) return 'attack'
      if (!b.onGround && b.fallTicks < CRIT_FALL_TICKS) return 'wait' // rising or at the apex: the crit window is a few ticks away
      if (b.onGround && b.canJump) return 'jump'
      return 'attack'
    }
    if (crits && b.onGround && b.canJump && inReach) {
      const until = this.ticksUntilReady()
      if (until >= 1 && until <= ARC.fallStartTick) return 'jump'
    }
    return 'wait'
  }

  static readonly arc = ARC
}
