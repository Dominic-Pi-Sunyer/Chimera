import { Vec3 } from 'vec3'
import { MoveKind } from '../navigation/EconomicCostEvaluator.ts'
import type { PathStep } from '../navigation/ElevationAStar2D.ts'
import { type ActionDispatcher, type BotBody, type Lease, LeaseRevokedError, physicsFlags } from './ActionDispatcher.ts'
import { pickPlaceable, type Reserved } from './Inventory.ts'

export type MoveStatus = 'idle' | 'moving' | 'busy' | 'arrived' | 'stuck' | 'failed'

const STUCK_TICKS = 40
/** Longest it may take to get centred for a pillar jump. */
const CENTER_TICKS = 80
/** Longest it may keep jumping without getting high enough to put a block under itself (a low ceiling). */
const JUMP_TICKS = 60
const PROGRESS_EPS = 0.05
const NO_BLOCKS = 'no spare blocks to stand on (the rest are for the build)'

type Phase =
  | { kind: 'walk' }
  | { kind: 'pillar-center'; ticks: number }
  | { kind: 'pillar-jump'; startY: number; ticks: number }
  | { kind: 'bridge-edge'; placed: number }
  | { kind: 'await' } // async place/equip in flight

/**
 * Physics-level path follower. Converts PathSteps into control states each
 * tick: yaw toward the next cell, forward, sprint on straight flat runs,
 * jump for step-ups, and scripted sequences for the block-spending moves:
 *
 *  PILLAR: centre on the cell, look down, jump, and place a block under the
 *          feet once they clear the old floor, then step-jump onto the ledge.
 *  BRIDGE: sneak to the edge (vanilla sneak keeps us from falling), place
 *          against the side of the floor block, step onto it, repeat.
 *
 * Async placement runs under the caller's lease; if the lease is revoked
 * mid-sequence (a threat preempted wayfinding) the continuation sees the
 * revocation and stops without touching controls.
 */
export class MovementController {
  private steps: PathStep[] = []
  private k = 0
  private phase: Phase = { kind: 'walk' }
  private best = Infinity
  private stall = 0
  private fault: string | null = null
  /** Cell the bot stood on before the current step (pillar/bridge origin). */
  private fromCell: { x: number; z: number; feetY: number } | null = null
  /** Blocks not to spend on pillars and bridges (a build's materials). */
  reserved: () => Reserved = () => new Map()

  constructor(
    private readonly bot: BotBody,
    private readonly dispatcher: ActionDispatcher,
  ) {}

  follow(steps: PathStep[]): void {
    const p = this.bot.entity.position
    this.steps = steps
    this.k = 0
    this.phase = { kind: 'walk' }
    this.best = Infinity
    this.stall = 0
    this.fault = null
    this.fromCell = { x: Math.floor(p.x), z: Math.floor(p.z), feetY: Math.floor(p.y + 1e-3) }
  }

  get stepIndex(): number {
    return this.k
  }
  get remaining(): PathStep[] {
    return this.steps.slice(this.k)
  }
  get lastFault(): string | null {
    return this.fault
  }

  tick(lease: Lease): MoveStatus {
    if (this.steps.length === 0) return 'idle'
    if (this.k >= this.steps.length) return 'arrived'
    if (this.fault) return 'failed'
    if (this.phase.kind === 'await') return 'busy'

    const e = this.bot.entity
    const pos = e.position
    const step = this.steps[this.k]
    const tx = step.x + 0.5
    const tz = step.z + 0.5
    const dist = Math.hypot(tx - pos.x, tz - pos.z)
    const last = this.k === this.steps.length - 1

    // fell well below where this step should be: the plan no longer describes reality
    const floorRef = Math.min(step.feetY, this.fromCell?.feetY ?? step.feetY)
    if (e.onGround && pos.y < floorRef - 1.5) {
      this.fault = `fell to y=${pos.y.toFixed(1)} expecting >= ${floorRef}`
      return 'failed'
    }

    // arrival at the current step (a pillar step only once standing on the new block: mid-jump is not there yet)
    const level = step.kind === MoveKind.PILLAR ? e.onGround && pos.y > step.feetY - 0.2 : Math.abs(pos.y - step.feetY) < 0.7
    if (dist < (last ? 0.35 : 0.5) && level && this.phase.kind === 'walk') {
      this.fromCell = { x: step.x, z: step.z, feetY: step.feetY }
      this.k++
      this.best = Infinity
      this.stall = 0
      if (this.k >= this.steps.length) {
        this.dispatcher.setControls(lease, { forward: false, sprint: false, jump: false, sneak: false })
        return 'arrived'
      }
      return this.tick(lease)
    }

    // stuck detection on distance-to-step progress (block placement phases are exempt)
    if (dist < this.best - PROGRESS_EPS) {
      this.best = dist
      this.stall = 0
    } else if (++this.stall > STUCK_TICKS) {
      this.dispatcher.setControls(lease, { forward: false, sprint: false, jump: false, sneak: false })
      return 'stuck'
    }

    switch (step.kind) {
      case MoveKind.PILLAR:
        return this.pillar(lease, step)
      case MoveKind.BRIDGE:
        return this.bridge(lease, step)
      default:
        return this.walk(lease, step, dist)
    }
  }

  private walk(lease: Lease, step: PathStep, dist: number): MoveStatus {
    const e = this.bot.entity
    const f = physicsFlags(this.bot)
    const pos = e.position
    this.faceToward(lease, step.x + 0.5, step.z + 0.5)
    const flatRun = this.steps.slice(this.k, this.k + 3).every((s) => s.kind === MoveKind.WALK || s.kind === MoveKind.DIAGONAL)
    const needJump = step.kind === MoveKind.STEP_UP
    const jump = e.onGround && ((needJump && dist < 1.3) || (!!f.isCollidedHorizontally && step.kind !== MoveKind.DROP))
    this.dispatcher.setControls(lease, {
      forward: true,
      back: false,
      left: false,
      right: false,
      sneak: false,
      sprint: flatRun && dist > 1.5 && !f.isInWater,
      jump: jump || (!!f.isInWater && step.feetY >= pos.y), // swim up
    })
    return 'moving'
  }

  private pillar(lease: Lease, step: PathStep): MoveStatus {
    const e = this.bot.entity
    const pos = e.position
    const from = this.fromCell!
    // straight up on the spot (a scaffold tower) rather than onto the next column's ledge
    const inPlace = step.x === from.x && step.z === from.z
    if (this.phase.kind === 'walk') this.phase = { kind: 'pillar-center', ticks: 0 }

    if (this.phase.kind === 'pillar-center') {
      // already on top of a placed block: done, or finish as a step-up onto the ledge
      if (e.onGround && pos.y >= from.feetY + 0.99) {
        this.phase = { kind: 'walk' }
        if (inPlace) {
          this.dispatcher.setControls(lease, { forward: false, sprint: false, jump: false, sneak: false })
          return 'moving'
        }
        return this.walk(lease, { ...step, kind: MoveKind.STEP_UP }, Math.hypot(step.x + 0.5 - pos.x, step.z + 0.5 - pos.z))
      }
      if (++this.phase.ticks > CENTER_TICKS) {
        this.fault = 'could not get into position to pillar up'
        return 'failed'
      }
      // hold the block before jumping: at the top of the jump there is no time to change items
      const item = pickPlaceable(this.bot, this.reserved())
      if (!item) {
        this.fault = NO_BLOCKS
        return 'failed'
      }
      if (this.bot.heldItem?.type !== item.type) {
        this.runAsync(lease, () => this.dispatcher.equip(lease, item), { kind: 'pillar-center', ticks: this.phase.ticks })
        return 'busy'
      }
      // still coming down from the last jump: a new one starts from the ground
      if (!e.onGround) {
        this.dispatcher.setControl(lease, 'jump', false)
        this.best = Infinity
        return 'busy'
      }
      const dx = from.x + 0.5 - pos.x
      const dz = from.z + 0.5 - pos.z
      if (Math.hypot(dx, dz) > 0.2 || Math.hypot(e.velocity.x, e.velocity.z) > 0.05) {
        this.faceToward(lease, from.x + 0.5, from.z + 0.5)
        this.dispatcher.setControls(lease, { forward: Math.hypot(dx, dz) > 0.2, sprint: false, jump: false, sneak: true })
        this.best = Infinity // positioning, not progress toward the step
        return 'moving'
      }
      this.dispatcher.setControls(lease, { forward: false, sneak: false, sprint: false })
      this.dispatcher.look(lease, e.yaw, -Math.PI / 2)
      this.phase = { kind: 'pillar-jump', startY: from.feetY, ticks: 0 }
      this.dispatcher.setControl(lease, 'jump', true)
      return 'busy'
    }

    if (this.phase.kind === 'pillar-jump') {
      const startY = this.phase.startY
      this.stall = 0
      if (++this.phase.ticks > JUMP_TICKS) {
        this.dispatcher.setControl(lease, 'jump', false)
        this.fault = 'could not jump high enough to pillar up (no headroom)'
        return 'failed'
      }
      if (pos.y >= startY + 1.0) {
        this.dispatcher.setControl(lease, 'jump', false)
        const below = this.bot.blockAt(new Vec3(from.x, startY - 1, from.z))
        if (!below) {
          this.fault = 'pillar reference block missing'
          return 'failed'
        }
        this.runAsync(lease, () => this.placeWithBlock(lease, below, new Vec3(0, 1, 0)), { kind: 'pillar-center', ticks: 0 })
        return 'busy'
      }
      if (e.onGround && pos.y < startY + 0.1 && e.velocity.y <= 0) this.dispatcher.setControl(lease, 'jump', true) // retry jump
      return 'busy'
    }
    return 'busy'
  }

  private bridge(lease: Lease, step: PathStep): MoveStatus {
    const e = this.bot.entity
    const pos = e.position
    const from = this.fromCell!
    const ddx = Math.sign(step.x - from.x)
    const ddz = Math.sign(step.z - from.z)
    if (this.phase.kind === 'walk') this.phase = { kind: 'bridge-edge', placed: 0 }
    if (this.phase.kind !== 'bridge-edge') return 'busy'

    if (this.phase.placed >= step.blocks) {
      // bridge complete: walk the rest (landing may be a small drop)
      this.phase = { kind: 'walk' }
      return this.walk(lease, { ...step, kind: MoveKind.WALK }, Math.hypot(step.x + 0.5 - pos.x, step.z + 0.5 - pos.z))
    }
    // the cell we are bridging from: origin cell plus blocks already placed
    const cx = from.x + ddx * this.phase.placed
    const cz = from.z + ddz * this.phase.placed
    const edgeX = cx + 0.5 + ddx * 0.3
    const edgeZ = cz + 0.5 + ddz * 0.3
    const toEdge = Math.hypot(edgeX - pos.x, edgeZ - pos.z)
    this.stall = 0
    if (toEdge > 0.12) {
      this.faceToward(lease, edgeX, edgeZ)
      this.dispatcher.setControls(lease, { forward: true, sneak: true, sprint: false, jump: false })
      return 'moving'
    }
    this.dispatcher.setControls(lease, { forward: false, sneak: true, sprint: false, jump: false })
    const floor = this.bot.blockAt(new Vec3(cx, from.feetY - 1, cz))
    if (!floor) {
      this.fault = 'bridge reference block missing'
      return 'failed'
    }
    const placed = this.phase.placed
    this.runAsync(lease, () => this.placeWithBlock(lease, floor, new Vec3(ddx, 0, ddz)), { kind: 'bridge-edge', placed: placed + 1 })
    return 'busy'
  }

  private async placeWithBlock(lease: Lease, reference: Parameters<BotBody['placeBlock']>[0], face: Vec3): Promise<void> {
    const item = pickPlaceable(this.bot, this.reserved())
    if (!item) throw new Error(NO_BLOCKS)
    if (this.bot.heldItem?.type !== item.type) await this.dispatcher.equip(lease, item)
    await this.dispatcher.place(lease, reference, face)
  }

  /** Run an async actuation; on success move to `next`, on failure record the fault. */
  private runAsync(lease: Lease, fn: () => Promise<void>, next: Phase): void {
    this.phase = { kind: 'await' }
    fn().then(
      () => {
        if (lease.valid) this.phase = next
      },
      (err: unknown) => {
        if (err instanceof LeaseRevokedError || !lease.valid) return
        this.fault = err instanceof Error ? err.message : String(err)
        this.phase = { kind: 'walk' }
      },
    )
  }

  private faceToward(lease: Lease, x: number, z: number): void {
    const pos = this.bot.entity.position
    const yaw = Math.atan2(-(x - pos.x), -(z - pos.z))
    this.dispatcher.look(lease, yaw, 0)
  }
}
