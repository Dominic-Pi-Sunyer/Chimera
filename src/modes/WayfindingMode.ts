import type { Lease } from '../actuators/ActionDispatcher.ts'
import type { AgentContext } from '../AgentContext.ts'
import { Mode } from '../brain/Blackboard.ts'
import type { ModeHandler, ModeStatus } from '../brain/ModeDesignator.ts'
import type { Goal2D, PathStep, Plan2D } from '../navigation/ElevationAStar2D.ts'
import type { PathHit } from '../perception/SpatialHasher.ts'

export interface WayfindingPayload {
  x: number
  z: number
  /** Done when horizontally within this distance of (x, z). Default 0.75. */
  arriveRadius?: number
  /**
   * Arrive with the feet at this height, give or take one: the ground next to
   * a tree trunk, never the top of its canopy.
   */
  y?: number
  label?: string
}

const MAX_REPLANS = 4
/** Rescan at least this often even without block updates (entities, chunk loads). */
const RESCAN_TICKS = 40

/**
 * Walks toward a world (x, z) one 16x16 window at a time.
 *
 * Each activation plans inside the current LiDAR window. If the target lies
 * beyond it, the plan ends on the window perimeter and the mode completes
 * with CHUNK_EDGE_REACHED, so ORC_AI can schedule the next window (and change
 * its mind between windows). Block updates touching the path corridor are
 * pre-filtered by the SpatialHasher; the map is then rescanned and, only if
 * the xxHash digest actually changed, the affected stretch is re-planned and
 * spliced back into the remaining path.
 */
export class WayfindingMode implements ModeHandler<WayfindingPayload> {
  readonly mode = Mode.WAYFINDING
  private payload: WayfindingPayload = { x: 0, z: 0 }
  private plan: Plan2D | null = null
  /** Target lay outside the window when the current plan was made (so it ends on the perimeter). */
  private targetBeyondWindow = false
  private steps: PathStep[] = []
  private replans = 0
  private sinceScan = 0
  private pending: ModeStatus | null = null

  constructor(private readonly ctx: AgentContext) {}

  /** Where the current (or last) walk is headed, for the overlay. */
  get destination(): WayfindingPayload {
    return this.payload
  }

  enter(_lease: Lease, payload: WayfindingPayload, resumed: boolean): void {
    this.payload = payload
    this.replans = 0
    this.pending = null
    this.replan(resumed ? 'resume' : 'enter')
  }

  tick(lease: Lease): ModeStatus {
    if (this.pending) return this.pending
    const { bot, hasher, movement, bb } = this.ctx
    const pos = bot.entity.position
    const radius = this.payload.arriveRadius ?? 0.75
    if (Math.hypot(this.payload.x - pos.x, this.payload.z - pos.z) <= radius && bot.entity.onGround && this.atLevel()) {
      return this.done('ARRIVED')
    }

    // world changed under us?
    const hit = hasher.takeHit()
    if (hasher.isDirty || hit || ++this.sinceScan >= RESCAN_TICKS) {
      this.sinceScan = 0
      const { changed } = this.ctx.perceive()
      if (hit && changed) this.splice(hit)
      if (this.pending) return this.pending
    }

    const st = movement.tick(lease)
    switch (st) {
      case 'arrived':
        if (this.plan?.endsOnPerimeter && this.targetBeyondWindow && !this.plan.partial) {
          return this.done('CHUNK_EDGE_REACHED', { x: Math.floor(pos.x), z: Math.floor(pos.z) })
        }
        if (Math.hypot(this.payload.x - pos.x, this.payload.z - pos.z) <= radius + 0.5 && this.atLevel()) return this.done('ARRIVED')
        // as close as that map allowed: look again from here (the ground under a canopy only shows from below)
        this.replan(this.plan?.partial ? 'got as close as I could see' : 'arrived short')
        break
      case 'stuck':
      case 'failed':
        bb.warn(`wayfinding ${st}${movement.lastFault ? `: ${movement.lastFault}` : ''}`)
        this.replan(st)
        break
      default:
        break
    }
    return this.pending ?? { status: 'running' }
  }

  suspend(): WayfindingPayload {
    this.teardown()
    return this.payload
  }

  exit(): void {
    this.teardown()
  }

  private teardown(): void {
    this.ctx.hasher.clearPath()
    this.ctx.movement.follow([])
    this.ctx.bb.path = null
  }

  /** At the height the payload asks for (any height when it asks for none). */
  private atLevel(): boolean {
    const y = this.payload.y
    return y === undefined || Math.abs(Math.floor(this.ctx.bot.entity.position.y + 1e-3) - y) <= 1
  }

  private done(reason: 'ARRIVED' | 'CHUNK_EDGE_REACHED' | 'UNREACHABLE', detail?: Record<string, unknown>): ModeStatus {
    this.pending = { status: 'complete', reason, detail: { target: { x: this.payload.x, z: this.payload.z }, ...detail } }
    return this.pending
  }

  private replan(why: string): void {
    if (++this.replans > MAX_REPLANS) {
      this.done('UNREACHABLE', { why })
      return
    }
    const { bot, astar, bb } = this.ctx
    const { map } = this.ctx.perceive()
    const pos = bot.entity.position
    const start = map.cellOfWorld(pos.x, pos.z)
    const goalCell = map.cellOfWorld(this.payload.x, this.payload.z)
    this.targetBeyondWindow = goalCell < 0
    const { x, z, y } = this.payload
    const goal: Goal2D = y !== undefined && goalCell >= 0 ? { kind: 'around', x, z, y, radius: this.payload.arriveRadius ?? 0.75 } : { kind: 'toward', x, z }
    const plan = astar.plan(map, start, goal, { blocks: this.ctx.blocks() })
    if (!plan.ok || plan.steps.length === 0) {
      const there = Math.hypot(x - pos.x, z - pos.z) <= (this.payload.arriveRadius ?? 0.75) + 0.5 && this.atLevel()
      if (there) this.done('ARRIVED')
      else this.done('UNREACHABLE', { why, expanded: plan.expanded, closest: { x: Math.floor(pos.x), z: Math.floor(pos.z) } })
      return
    }
    bb.info(`wayfinding plan (${why}): ${plan.steps.length} steps, cost ${plan.cost.toFixed(1)}, ${plan.blocksUsed} blocks, ${plan.micros.toFixed(0)}us${plan.partial ? ' [partial]' : ''}`)
    this.adopt(plan, plan.steps)
  }

  private adopt(plan: Plan2D, steps: PathStep[]): void {
    this.plan = plan
    this.steps = steps
    this.ctx.movement.follow(steps)
    this.ctx.hasher.watchPath(steps)
    this.ctx.bb.path = steps
  }

  /**
   * Local repair: re-plan from where we stand to the first untouched step
   * past the hit, then keep the old tail. Falls back to a full replan when
   * the tail itself has changed or no rejoin point is reachable.
   */
  private splice(hit: PathHit): void {
    const { bot, astar, bb, movement } = this.ctx
    const map = bb.surface!
    const k = movement.stepIndex
    const steps = this.steps
    if (hit.stepIndex < k) return // already behind us
    let rejoin = -1
    for (let j = hit.stepIndex + 1; j < steps.length; j++) {
      const c = map.cellOfWorld(steps[j].x, steps[j].z)
      if (c < 0) break
      const far = Math.max(Math.abs(steps[j].x - hit.x), Math.abs(steps[j].z - hit.z)) > 1
      if (far && map.surfaceY[c] === steps[j].feetY) {
        rejoin = j
        break
      }
    }
    const pos = bot.entity.position
    const start = map.cellOfWorld(pos.x, pos.z)
    if (rejoin >= 0 && start >= 0) {
      const target = map.cellOfWorld(steps[rejoin].x, steps[rejoin].z)
      const sub = astar.plan(map, start, { kind: 'cell', cell: target }, { blocks: this.ctx.blocks(), allowPartial: false })
      if (sub.ok) {
        const merged = sub.steps.concat(steps.slice(rejoin + 1))
        bb.bus.emit('PATH_INVALIDATED', { stepIndex: hit.stepIndex, spliced: true })
        bb.info(`path spliced at step ${hit.stepIndex} -> rejoin ${rejoin} (${sub.steps.length} new steps, ${sub.micros.toFixed(0)}us)`)
        this.adopt(this.plan!, merged)
        return
      }
    }
    bb.bus.emit('PATH_INVALIDATED', { stepIndex: hit.stepIndex, spliced: false })
    this.replan(`path blocked at step ${hit.stepIndex}`)
  }
}
