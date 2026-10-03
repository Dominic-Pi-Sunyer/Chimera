import { Vec3 } from 'vec3'
import { type Lease, LeaseRevokedError } from '../actuators/ActionDispatcher.ts'
import type { AgentContext } from '../AgentContext.ts'
import { Mode } from '../brain/Blackboard.ts'
import type { ModeHandler, ModeStatus } from '../brain/ModeDesignator.ts'
import type { P3 } from '../build/Aim.ts'
import type { BuildHands } from '../build/BuildHands.ts'
import type { Work } from '../build/BuildPlanner.ts'
import { CellStatus } from '../build/Site.ts'
import { equipBestTool } from './tools.ts'

export interface ConstructionPayload {
  /** Which placement of the site this work is for. */
  gen: number
  work: Work
}

/** What a stretch of building did (the TASK_COMPLETE detail). */
export interface ConstructionResult {
  stand: P3
  placed: number
  dug: number
  failed: Array<{ cell: number; reason: string }>
  /** Cells it set out to place, and blocks to break. */
  cells: number[]
  digs: P3[]
  error?: string
}

/** Ticks between two placements: about a person's pace. */
const PACE_TICKS = 3
/** Ticks to wait for a placed block to show up in the world. */
const CONFIRM_TICKS = 12
/** Clicks tried on a block that needs clicking (a note block has 25 notes). */
const MAX_CLICKS = 25

/**
 * One stretch of building from one spot: walk there (pillaring up on
 * scaffold if the spot is high), break what is in the way, place the planned
 * blocks one by one through the body (which aims at the planned face and
 * clicks), click the ones that need it, then break the scaffold back down.
 *
 * Interrupted (a fight, the player taking over) it does not try to resume:
 * the world has moved on, so it ends and the build job plans afresh.
 */
export class ConstructionMode implements ModeHandler<ConstructionPayload> {
  readonly mode = Mode.CONSTRUCTION
  private payload: ConstructionPayload | null = null
  private result: ModeStatus | null = null
  private lease: Lease | null = null
  private moving = false
  private started = false
  private placed = 0
  private dug = 0
  private failed: Array<{ cell: number; reason: string }> = []
  /** Cells still to place in this stretch (for the overlay). */
  next: number[] = []

  constructor(
    private readonly ctx: AgentContext,
    private readonly hands: () => BuildHands | null,
  ) {}

  /** Where it is working from (for the overlay). */
  get stand(): P3 | null {
    return this.payload && !this.result ? this.payload.work.stand : null
  }

  enter(lease: Lease, payload: ConstructionPayload, resumed: boolean): void {
    this.lease = lease
    this.payload = payload
    this.result = null
    this.started = false
    this.placed = 0
    this.dug = 0
    this.failed = []
    this.next = payload.work.places.map((p) => p.cell)
    if (resumed) {
      this.result = this.complete('FAILED', 'interrupted')
      return
    }
    this.moving = payload.work.steps.length > 0
    if (this.moving) this.ctx.movement.follow(payload.work.steps)
  }

  tick(lease: Lease): ModeStatus {
    if (this.result) return this.result
    if (this.moving) {
      const st = this.ctx.movement.tick(lease)
      if (st === 'arrived' || st === 'idle') {
        this.moving = false
        this.ctx.movement.follow([])
        this.ctx.dispatcher.setControls(lease, { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false })
      } else if (st === 'stuck' || st === 'failed') {
        const why = this.ctx.movement.lastFault ?? st
        this.ctx.movement.follow([])
        this.result = this.complete('FAILED', `could not get to the spot: ${why}`)
        return this.result
      }
      return { status: 'running' }
    }
    if (!this.started) {
      this.started = true
      const payload = this.payload!
      this.run(lease, payload).then(
        () => {
          if (lease.valid && this.lease === lease) this.result = this.complete('BUILT')
        },
        (err: unknown) => {
          if (err instanceof LeaseRevokedError || !lease.valid || this.lease !== lease) return
          this.result = this.complete('FAILED', (err as Error)?.message ?? String(err))
        },
      )
    }
    return { status: 'running' }
  }

  suspend(): ConstructionPayload {
    this.lease = null
    this.ctx.movement.follow([])
    return this.payload!
  }

  exit(): void {
    this.lease = null
    this.ctx.movement.follow([])
    this.next = []
  }

  private complete(reason: 'BUILT' | 'FAILED', error?: string): ModeStatus {
    const w = this.payload!.work
    const detail: ConstructionResult = { stand: w.stand, placed: this.placed, dug: this.dug, failed: this.failed, cells: w.places.map((p) => p.cell), digs: w.digs }
    if (error) detail.error = error
    this.next = []
    return { status: 'complete', reason, detail: detail as unknown as Record<string, unknown> }
  }

  private async run(lease: Lease, p: ConstructionPayload): Promise<void> {
    const { bot, dispatcher } = this.ctx
    const hands = this.hands()
    if (!hands) throw new Error('this body cannot build')
    const site = () => {
      const s = hands.site
      if (!s || s.gen !== p.gen) throw new Error('the build site changed')
      return s
    }

    // 1. break what is in the way
    for (const d of p.work.digs) {
      lease.throwIfRevoked()
      const block = bot.blockAt(new Vec3(d.x, d.y, d.z))
      if (!block || /^(air|cave_air|void_air)$/.test(block.name)) continue
      await equipBestTool(this.ctx, lease, block)
      await dispatcher.dig(lease, block)
      this.dug++
    }

    // 2. place, at a person's pace
    for (const { cell, option } of p.work.places) {
      lease.throwIfRevoked()
      const s = site()
      this.next = this.next.filter((c) => c !== cell)
      if (s.status[cell] !== CellStatus.TODO) continue
      const item = s.entry(cell).item
      const stack = item ? bot.inventory.items().find((i) => i.name === item) : undefined
      if (!stack) {
        this.failed.push({ cell, reason: `no ${item ?? 'item'} left` })
        continue
      }
      if (bot.heldItem?.name !== item) await dispatcher.equip(lease, stack)
      if (option.sneak) {
        // clicking a chest or door without sneaking opens it instead
        dispatcher.setControl(lease, 'sneak', true)
        await sleepTicks(this.ctx, 2)
      }
      try {
        await hands.placeCell(cell, p.gen, option)
      } catch (err) {
        lease.throwIfRevoked()
        this.failed.push({ cell, reason: (err as Error)?.message ?? String(err) })
        continue
      } finally {
        if (option.sneak) dispatcher.setControl(lease, 'sneak', false)
      }
      if (await waitTicks(this.ctx, () => s.status[cell] !== CellStatus.TODO, CONFIRM_TICKS)) this.placed++
      else this.failed.push({ cell, reason: 'the block did not appear' })
      await sleepTicks(this.ctx, PACE_TICKS)
    }

    // 3. the ones that need a click (a door to open, a repeater's delay)
    for (const cell of p.work.clicks) {
      for (let i = 0; i < MAX_CLICKS && site().status[cell] === CellStatus.ADJUST; i++) {
        lease.throwIfRevoked()
        await hands.clickCell(cell, p.gen)
        await sleepTicks(this.ctx, 4)
      }
      if (site().status[cell] === CellStatus.ADJUST) this.failed.push({ cell, reason: 'clicking it did not set it right' })
    }

    // 4. off the pillar: break the scaffold under the feet, one block at a time
    await this.descend(lease, p.work.scaffold)
  }

  private async descend(lease: Lease, scaffold: P3[]): Promise<void> {
    if (scaffold.length === 0) return
    const { bot, dispatcher } = this.ctx
    const ours = new Set(scaffold.map((b) => `${b.x},${b.y},${b.z}`))
    for (let i = 0; i <= scaffold.length; i++) {
      lease.throwIfRevoked()
      const pos = bot.entity.position
      const under = { x: Math.floor(pos.x), y: Math.floor(pos.y + 1e-3) - 1, z: Math.floor(pos.z) }
      if (!ours.has(`${under.x},${under.y},${under.z}`)) return
      const block = bot.blockAt(new Vec3(under.x, under.y, under.z))
      if (!block || block.boundingBox === 'empty') return
      await equipBestTool(this.ctx, lease, block)
      await dispatcher.dig(lease, block)
      await waitTicks(this.ctx, () => bot.entity.onGround && bot.entity.position.y < under.y + 0.5, 30)
    }
  }
}

function sleepTicks(ctx: AgentContext, n: number): Promise<void> {
  return new Promise((resolve) => {
    let left = n
    const onTick = () => {
      if (--left <= 0) {
        ctx.bot.removeListener('physicsTick', onTick)
        resolve()
      }
    }
    ctx.bot.on('physicsTick', onTick)
  })
}

/** Resolves true once `pred` holds (checked every tick), false after `n` ticks. */
function waitTicks(ctx: AgentContext, pred: () => boolean, n: number): Promise<boolean> {
  if (pred()) return Promise.resolve(true)
  return new Promise((resolve) => {
    let left = n
    const onTick = () => {
      if (pred()) {
        ctx.bot.removeListener('physicsTick', onTick)
        resolve(true)
      } else if (--left <= 0) {
        ctx.bot.removeListener('physicsTick', onTick)
        resolve(false)
      }
    }
    ctx.bot.on('physicsTick', onTick)
  })
}
