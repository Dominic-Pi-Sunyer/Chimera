import { Vec3 } from 'vec3'
import { type Lease, LeaseRevokedError, physicsFlags } from '../actuators/ActionDispatcher.ts'
import type { AgentContext } from '../AgentContext.ts'
import { Mode } from '../brain/Blackboard.ts'
import type { ModeHandler, ModeStatus } from '../brain/ModeDesignator.ts'
import { DigMove, type Plan3D } from '../navigation/ExcavationAStar3D.ts'
import { BlockClass, BODY_OK } from '../perception/BlockClassifier.ts'
import { droppedItemName, roomFor } from '../actuators/Inventory.ts'
import { makeRoom } from './tidy.ts'
import { equipBestTool } from './tools.ts'

export interface ExcavationPayload {
  /** Block to mine / tunnel to. */
  x: number
  y: number
  z: number
  label?: string
  /**
   * Dig a way to stand next to the block instead of mining it: for a tree
   * whose leaves are in the way of walking up to its trunk.
   */
  approach?: boolean
}

/** Replans after real failures (dig failed, stuck, out of reach) before giving up. */
const MAX_FAILURES = 4
/** Consecutive 16^3 windows that do not get 2+ blocks closer before giving up. */
const MAX_STALE_WINDOWS = 3
const STALL_TICKS = 60
const DIG_REACH = 4.5
/** After the target breaks, spend up to this long walking onto its drops. */
const COLLECT_TICKS = 50

type Phase = 'dig' | 'collect'

/**
 * Executes ExcavationAStar3D plans: for each step, break its voxels in plan
 * order (best tool first), then walk/jump/drop into the cleared space.
 *
 * Long-range mining is a chain of 16^3 windows: when a plan that ends on the
 * window edge is used up, the grid is re-centred on the bot and the next
 * window is planned. Windows must keep closing the distance; real failures
 * (a dig that fails, no progress, a block not where the plan expected it)
 * trigger a resample-and-replan and are counted separately.
 *
 * Once the target breaks, the mode lingers briefly to walk over the drop so
 * the item actually lands in the inventory before ORC_AI re-counts it.
 */
export class ExcavationMode implements ModeHandler<ExcavationPayload> {
  readonly mode = Mode.EXCAVATION
  private payload: ExcavationPayload = { x: 0, y: 0, z: 0 }
  private plan: Plan3D | null = null
  private si = 0
  private bi = 0
  private busy = false
  private stall = 0
  private failures = 0
  private windows = 0
  private best = Infinity
  private stale = 0
  private phase: Phase = 'dig'
  private collectTicks = 0
  /** Already made room once for this target's drop; and what it dropped to do so. */
  private madeRoom = false
  private dropped: string[] = []
  private pending: ModeStatus | null = null
  /** Lease of the current activation; async continuations from older activations must not touch state. */
  private lease: Lease | null = null

  constructor(private readonly ctx: AgentContext) {}

  /** The dig target, the moves left and the step/break being worked on, for the overlay. */
  view(): { target: ExcavationPayload; steps: Plan3D['steps']; si: number; bi: number } | null {
    return this.plan ? { target: this.payload, steps: this.plan.steps, si: this.si, bi: this.bi } : null
  }

  enter(lease: Lease, payload: ExcavationPayload): void {
    this.lease = lease
    this.payload = payload
    this.failures = 0
    this.windows = 0
    this.best = Infinity
    this.stale = 0
    this.phase = 'dig'
    this.pending = null
    this.busy = false
    this.madeRoom = false
    this.dropped = []
    this.replan('enter', false)
  }

  tick(lease: Lease): ModeStatus {
    if (this.pending) return this.pending
    if (this.busy) return { status: 'running' }
    const { bot, dispatcher } = this.ctx
    const t = this.payload

    if (this.phase === 'collect') return this.collect(lease)
    const targetBlock = bot.blockAt(new Vec3(t.x, t.y, t.z))
    if (!t.approach && targetBlock && targetBlock.boundingBox === 'empty' && !/lava|water/.test(targetBlock.name)) {
      this.phase = 'collect'
      this.collectTicks = 0
      return this.collect(lease)
    }
    const plan = this.plan!
    if (this.si >= plan.steps.length) {
      if (plan.exit) this.nextWindow()
      else if (t.approach) return this.complete('ARRIVED', { windows: this.windows })
      else this.replan('plan used up before the target broke', true)
      return this.pending ?? { status: 'running' }
    }
    const step = plan.steps[this.si]

    // 1. clear the step's voxels
    while (this.bi < step.breaks.length) {
      const b = step.breaks[this.bi]
      const block = bot.blockAt(new Vec3(b.x, b.y, b.z))
      // cobwebs and berry bushes have no collision box, but are cut through, not walked into
      const cls = block ? this.ctx.classifier.of(block.stateId) : 0
      if (!block || cls & BODY_OK) {
        this.bi++
        continue
      }
      if (/lava/.test(block.name)) {
        this.replan('lava where the plan expected a block', true)
        return this.pending ?? { status: 'running' }
      }
      if (cls & BlockClass.PROTECTED && !(b.x === t.x && b.y === t.y && b.z === t.z)) {
        // put there since the plan was made: never dig through someone's things
        this.replan(`${block.name} in the way`, true)
        return this.pending ?? { status: 'running' }
      }
      const eye = bot.entity.position.offset(0, 1.62, 0)
      if (eye.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > DIG_REACH) {
        this.replan('dig target out of reach', true)
        return this.pending ?? { status: 'running' }
      }
      dispatcher.setControls(lease, { forward: false, back: false, jump: false, sprint: false, sneak: false })
      this.busy = true
      void (async () => {
        try {
          await equipBestTool(this.ctx, lease, block)
          await dispatcher.dig(lease, block)
          if (this.lease !== lease) return
          this.bi++
          this.stall = 0
        } catch (err) {
          if (err instanceof LeaseRevokedError || !lease.valid || this.lease !== lease) return
          this.ctx.bb.warn(`dig failed at ${block.position}: ${(err as Error).message}`)
          this.replan('dig failed', true)
        } finally {
          if (this.lease === lease) this.busy = false
        }
      })()
      return { status: 'running' }
    }

    // 2. move into the cleared space
    const pos = bot.entity.position
    const dx = step.x + 0.5 - pos.x
    const dz = step.z + 0.5 - pos.z
    const dist = Math.hypot(dx, dz)
    if (dist < 0.3 && Math.abs(pos.y - step.y) < 0.5 && bot.entity.onGround) {
      this.si++
      this.bi = 0
      this.stall = 0
      dispatcher.setControls(lease, { forward: false, jump: false, sneak: false })
      return { status: 'running' }
    }
    if (++this.stall > STALL_TICKS) {
      this.replan('no progress', true)
      return this.pending ?? { status: 'running' }
    }
    dispatcher.look(lease, Math.atan2(-dx, -dz), 0)
    const ascend = step.move === DigMove.ASCEND && bot.entity.onGround && dist < 1.2 && pos.y < step.y - 0.4
    const level = step.move === DigMove.TUNNEL || step.move === DigMove.ASCEND
    dispatcher.setControls(lease, {
      forward: dist >= 0.15 && step.move !== DigMove.DIG_DOWN,
      sprint: false,
      // creep onto the final spot of level moves; never sneak when we have to step down (sneak stops at edges)
      sneak: level && dist < 0.6 && pos.y >= step.y - 0.1,
      jump: ascend || (!!physicsFlags(bot).isCollidedHorizontally && step.move === DigMove.ASCEND),
    })
    return { status: 'running' }
  }

  suspend(): ExcavationPayload {
    this.lease = null
    this.busy = false
    return this.payload
  }

  exit(): void {
    this.lease = null
    this.busy = false
    this.plan = null
  }

  /** Walk over the target's drop (it falls into the tunnel floor next to us). */
  private collect(lease: Lease): ModeStatus {
    const { bot, dispatcher } = this.ctx
    const t = this.payload
    const pos = bot.entity.position
    const drop = Object.values(bot.entities)
      .filter((e) => e.name === 'item' && Math.hypot(e.position.x - (t.x + 0.5), e.position.z - (t.z + 0.5)) < 3 && Math.abs(e.position.y - t.y) < 3)
      .sort((a, b) => a.position.distanceTo(pos) - b.position.distanceTo(pos))[0]
    if (!drop || ++this.collectTicks > COLLECT_TICKS) {
      dispatcher.setControls(lease, { forward: false, jump: false, sneak: false })
      return this.complete('TARGET_MINED', { windows: this.windows, ...(this.dropped.length ? { dropped: this.dropped } : {}) })
    }
    // a full inventory (of cobblestone, usually) would leave the ore's drop on the ground: drop junk first
    const name = droppedItemName(drop)
    if (name && !this.madeRoom && !roomFor(bot, name)) {
      this.madeRoom = true
      this.busy = true
      makeRoom(this.ctx, lease, { stacks: 2, away: drop.position })
        .then((d) => (this.dropped = d), () => [])
        .finally(() => {
          if (this.lease !== lease) return
          this.busy = false
          this.collectTicks = 0
        })
      return { status: 'running' }
    }
    const dx = drop.position.x - pos.x
    const dz = drop.position.z - pos.z
    dispatcher.look(lease, Math.atan2(-dx, -dz), 0)
    dispatcher.setControls(lease, {
      forward: Math.hypot(dx, dz) > 0.3 && this.collectTicks > 10, // pickup delay: let it settle first
      jump: bot.entity.onGround && !!physicsFlags(bot).isCollidedHorizontally,
      sneak: false,
    })
    return { status: 'running' }
  }

  private complete(reason: 'TARGET_MINED' | 'ARRIVED' | 'UNREACHABLE', detail?: Record<string, unknown>): ModeStatus {
    this.pending = { status: 'complete', reason, detail: { target: this.payload, ...detail } }
    return this.pending
  }

  private distanceToTarget(): number {
    const p = this.ctx.bot.entity.position
    const t = this.payload
    return Math.hypot(t.x + 0.5 - p.x, t.y - p.y, t.z + 0.5 - p.z)
  }

  private nextWindow(): void {
    const d = this.distanceToTarget()
    if (d < this.best - 2) {
      this.best = d
      this.stale = 0
    } else if (++this.stale >= MAX_STALE_WINDOWS) {
      this.complete('UNREACHABLE', { why: `windows stopped closing in (${d.toFixed(1)} blocks left)` })
      return
    }
    this.windows++
    this.replan(`window ${this.windows}, ${d.toFixed(0)} blocks to go`, false)
  }

  private replan(why: string, failure: boolean): void {
    if (failure && ++this.failures > MAX_FAILURES) {
      this.complete('UNREACHABLE', { why })
      return
    }
    const { bot, grid3d, excavator, bb } = this.ctx
    const p = bot.entity.position
    grid3d.refresh(p.x, p.y, p.z, this.ctx.heldTool())
    const plan = excavator.plan(grid3d, { x: Math.floor(p.x), y: Math.floor(p.y + 1e-3), z: Math.floor(p.z) }, this.payload)
    if (!plan.ok) {
      this.complete('UNREACHABLE', { why: `${why}; no route in window`, expanded: plan.expanded })
      return
    }
    // approaching: every move but the last, which would mine the target itself
    if (this.payload.approach && !plan.exit) plan.steps.pop()
    bb.info(`excavation plan (${why}): ${plan.steps.length} moves, ${plan.ticks.toFixed(0)} ticks, ${plan.micros.toFixed(0)}us${plan.exit ? ' [window exit]' : ''}`)
    this.plan = plan
    this.si = 0
    this.bi = 0
    this.stall = 0
  }
}
