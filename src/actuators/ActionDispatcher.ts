import type { Bot, ControlState } from 'mineflayer'
import type { Block } from 'prismarine-block'
import type { Entity } from 'prismarine-entity'
import type { Vec3 } from 'vec3'

type Item = NonNullable<Bot['heldItem']>

/** Standing eye height of a player. */
export const EYE_HEIGHT = 1.62

/** The slice of a mineflayer Bot the actuators drive. The physics sim implements the same shape. */
export type BotBody = Pick<
  Bot,
  | 'entity' | 'entities' | 'health' | 'food' | 'heldItem' | 'inventory' | 'version' | 'world' | 'game'
  | 'setControlState' | 'getControlState' | 'clearControlStates' | 'look' | 'lookAt' | 'attack'
  | 'blockAt' | 'dig' | 'stopDigging' | 'placeBlock' | 'equip' | 'tossStack' | 'consume' | 'craft' | 'recipesFor'
  | 'findBlock' | 'findBlocks' | 'openFurnace' | 'players' | 'username' | 'chat' | 'on' | 'off' | 'once' | 'removeListener' | 'emit' | 'registry' | 'targetDigBlock'
>

/** Physics flags mineflayer writes onto bot.entity at runtime that prismarine-entity's types omit. */
export interface PhysicsFlags {
  isInWater?: boolean
  isInLava?: boolean
  isCollidedHorizontally?: boolean
  isCollidedVertically?: boolean
}

export function physicsFlags(bot: Pick<BotBody, 'entity'>): PhysicsFlags {
  return bot.entity as unknown as PhysicsFlags
}

export const CONTROLS: readonly ControlState[] = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']

export class LeaseRevokedError extends Error {
  constructor(readonly lease: Lease) {
    super(`lease ${lease.id} (${lease.owner}) revoked: ${lease.reason}`)
  }
}

/**
 * Exclusive right to actuate the body, held by exactly one mode at a time.
 * Revoking fires the AbortSignal, so async work started under the lease
 * (digging, placing) can stop, and every later write through the dispatcher
 * is rejected. Stale continuations can resume, but cannot move the bot.
 */
export class Lease {
  private static nextId = 1
  readonly id = Lease.nextId++
  private readonly ctrl = new AbortController()
  reason = ''

  constructor(readonly owner: string) {}

  get valid(): boolean {
    return !this.ctrl.signal.aborted
  }
  get signal(): AbortSignal {
    return this.ctrl.signal
  }
  revoke(reason: string): void {
    if (!this.valid) return
    this.reason = reason
    this.ctrl.abort(new LeaseRevokedError(this))
  }
  throwIfRevoked(): void {
    if (!this.valid) throw new LeaseRevokedError(this)
  }
}

/**
 * Unified actuation path. Modes never touch `bot.setControlState` directly:
 * they write desired controls and look direction under their lease, and
 * `flush()` applies the diff once per tick. That gives three guarantees:
 *  1. Only the current lease can actuate. Writes from a preempted mode,
 *     including async continuations resuming after an await, are dropped.
 *  2. Handover is atomic: acquire() revokes the old lease, stops any dig in
 *     progress and releases every key before the new owner writes anything,
 *     so no key is left held across a mode switch.
 *  3. At most one control/look packet burst per tick, and none if nothing changed.
 */
export class ActionDispatcher {
  private lease: Lease | null = null
  private readonly desired = new Map<ControlState, boolean>()
  private readonly applied = new Map<ControlState, boolean>()
  private pulse = new Set<ControlState>()
  private pendingLook: { yaw: number; pitch: number } | null = null
  private digLease: Lease | null = null
  /** Writes rejected because their lease was stale (diagnostics and tests). */
  rejected = 0

  constructor(private readonly bot: BotBody) {
    for (const c of CONTROLS) {
      this.desired.set(c, false)
      this.applied.set(c, false)
    }
  }

  get current(): Lease | null {
    return this.lease
  }

  /** Revoke whatever holds the body, release all inputs, hand out a fresh lease. */
  acquire(owner: string, reason = `preempted by ${owner}`): Lease {
    this.revokeCurrent(reason)
    this.lease = new Lease(owner)
    return this.lease
  }

  /** Give up the body without handing it to anyone. */
  release(lease: Lease, reason = 'released'): void {
    if (this.lease !== lease) return
    this.revokeCurrent(reason)
  }

  private revokeCurrent(reason: string): void {
    const old = this.lease
    this.lease = null
    if (old) old.revoke(reason)
    if (this.digLease && this.digLease === old) {
      this.digLease = null
      try {
        this.bot.stopDigging()
      } catch {
        /* not digging */
      }
    }
    this.releaseAll()
  }

  /** Immediately drop every key (bypasses buffering). */
  releaseAll(): void {
    for (const c of CONTROLS) this.desired.set(c, false)
    this.pulse.clear()
    this.pendingLook = null
    this.bot.clearControlStates()
    for (const c of CONTROLS) this.applied.set(c, false)
  }

  private owns(lease: Lease): boolean {
    if (lease === this.lease && lease.valid) return true
    this.rejected++
    return false
  }

  setControl(lease: Lease, control: ControlState, state: boolean): boolean {
    if (!this.owns(lease)) return false
    this.desired.set(control, state)
    return true
  }

  setControls(lease: Lease, controls: Partial<Record<ControlState, boolean>>): boolean {
    if (!this.owns(lease)) return false
    for (const [k, v] of Object.entries(controls)) this.desired.set(k as ControlState, !!v)
    return true
  }

  /** Hold jump for exactly one tick. */
  jumpPulse(lease: Lease): boolean {
    if (!this.owns(lease)) return false
    this.pulse.add('jump')
    return true
  }

  look(lease: Lease, yaw: number, pitch: number): boolean {
    if (!this.owns(lease)) return false
    this.pendingLook = { yaw, pitch }
    return true
  }

  lookAt(lease: Lease, point: { x: number; y: number; z: number }): boolean {
    const eye = this.bot.entity.position.y + EYE_HEIGHT
    const dx = point.x - this.bot.entity.position.x
    const dy = point.y - eye
    const dz = point.z - this.bot.entity.position.z
    const yaw = Math.atan2(-dx, -dz)
    const pitch = Math.atan2(dy, Math.hypot(dx, dz))
    return this.look(lease, yaw, pitch)
  }

  attack(lease: Lease, target: Entity): boolean {
    if (!this.owns(lease)) return false
    this.bot.attack(target)
    return true
  }

  async dig(lease: Lease, block: Block): Promise<void> {
    lease.throwIfRevoked()
    if (!this.owns(lease)) throw new LeaseRevokedError(lease)
    this.digLease = lease
    try {
      await this.bot.dig(block, true)
    } finally {
      if (this.digLease === lease) this.digLease = null
    }
    lease.throwIfRevoked()
  }

  async place(lease: Lease, reference: Block, face: Vec3): Promise<void> {
    lease.throwIfRevoked()
    if (!this.owns(lease)) throw new LeaseRevokedError(lease)
    await this.bot.placeBlock(reference, face)
    lease.throwIfRevoked()
  }

  async equip(lease: Lease, item: Item, destination: 'hand' | 'off-hand' = 'hand'): Promise<void> {
    lease.throwIfRevoked()
    if (!this.owns(lease)) throw new LeaseRevokedError(lease)
    await this.bot.equip(item, destination)
    lease.throwIfRevoked()
  }

  /** Throw a whole stack out of the inventory (where the body faces). */
  async toss(lease: Lease, item: Item): Promise<void> {
    lease.throwIfRevoked()
    if (!this.owns(lease)) throw new LeaseRevokedError(lease)
    await this.bot.tossStack(item)
    lease.throwIfRevoked()
  }

  /** Apply buffered state. Called once per tick, after the active mode has run. */
  flush(): void {
    for (const c of CONTROLS) {
      const want = (this.desired.get(c) ?? false) || this.pulse.has(c)
      if (this.applied.get(c) !== want) {
        this.bot.setControlState(c, want)
        this.applied.set(c, want)
      }
    }
    this.pulse.clear()
    if (this.pendingLook) {
      const { yaw, pitch } = this.pendingLook
      this.pendingLook = null
      void this.bot.look(yaw, pitch, true)
    }
  }

  /** What the body is actually doing (after the last flush). */
  appliedControls(): Record<ControlState, boolean> {
    return Object.fromEntries(CONTROLS.map((c) => [c, this.applied.get(c) ?? false])) as Record<ControlState, boolean>
  }
}
