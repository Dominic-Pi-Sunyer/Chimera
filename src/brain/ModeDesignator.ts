import type { ActionDispatcher, Lease } from '../actuators/ActionDispatcher.ts'
import { type Blackboard, type CompletionReason, Mode } from './Blackboard.ts'

export type ModeStatus =
  | { status: 'running' }
  | { status: 'complete'; reason: CompletionReason; detail?: Record<string, unknown> }

/**
 * One execution state. The designator owns the lifecycle; a handler only
 * ever actuates through the lease it was handed in enter().
 */
export interface ModeHandler<P = unknown> {
  readonly mode: Mode
  /** Start, or resume after preemption (`resumed`), under a fresh lease. */
  enter(lease: Lease, payload: P, resumed: boolean): void
  /** One 20 Hz tick. Must return promptly; long work runs async under the lease. */
  tick(lease: Lease): ModeStatus
  /** Preempted. The lease is already revoked. Return the payload to resume with. */
  suspend(): P
  /** Finished for good (completed, cancelled, replaced). The lease is already revoked. */
  exit(): void
}

export interface ModeRequest<P = unknown> {
  mode: Mode
  payload: P
  taskId?: string
  cause: string
}

export interface CombatPayload {
  targetId?: number
  /**
   * hostile / projectile: a reflex. ordered: hunt this animal. duel: fight
   * this player (/chimera pvp). defend: this player hit us while we worked.
   */
  cause: 'hostile' | 'projectile' | 'ordered' | 'duel' | 'defend'
}

export interface ThreatPolicy {
  /** Threat interrupts on/off (off: combat only when explicitly requested). */
  enabled?: boolean
  /**
   * Also fight when no task is running (default true). Off for a body the
   * player shares (the mod): while the agent is idle the player is playing,
   * and a reflex must not grab their controls.
   */
  idleDefense?: boolean
  /** Hostile within this range (with line of sight) interrupts task modes. */
  engageRadius: number
  /** Combat may only end once nothing hostile is inside this range (enforced by CombatEngine). */
  clearRadius: number
  /** Projectile predicted to hit within this many ticks interrupts task modes. */
  projectileHorizonTicks: number
}

export const DEFAULT_THREAT_POLICY: ThreatPolicy = { engageRadius: 6, clearRadius: 8, projectileHorizonTicks: 10 }

export const PRIORITY: Readonly<Record<Mode, number>> = {
  [Mode.IDLE]: 0,
  [Mode.WAYFINDING]: 1,
  [Mode.EXCAVATION]: 1,
  [Mode.CONSTRUCTION]: 1,
  [Mode.INTERACTION]: 2,
  [Mode.COMBAT]: 3,
}

interface Frame {
  mode: Mode
  payload: unknown
  taskId?: string
  lease: Lease | null
}

/** Max transitions processed in a single tick; guards against request ping-pong. */
const MAX_TRANSITIONS_PER_TICK = 8

/**
 * Priority state machine with preemption.
 *
 * Race-freedom comes from three rules:
 *  - Single writer: transitions only happen inside tick(), on the physics
 *    tick, in a fixed order (threat check -> queued requests -> active mode ->
 *    flush). request() never transitions directly, it enqueues; that includes
 *    requests made from TASK_COMPLETE listeners during a transition.
 *  - Leases: every activation gets a new lease from the dispatcher, which
 *    revokes the previous one, stops digging and releases all keys before the
 *    new mode writes anything. Async work from a preempted mode cannot actuate.
 *  - Suspend stack: preempted task modes are pushed with their resume payload
 *    and re-entered (with a new lease) when the higher-priority mode completes.
 */
export class ModeDesignator {
  private active: Frame | null = null
  private readonly stack: Frame[] = []
  private readonly queue: ModeRequest[] = []
  private transitions = 0

  constructor(
    private readonly dispatcher: ActionDispatcher,
    private readonly bb: Blackboard,
    private readonly handlers: Partial<Record<Mode, ModeHandler<any>>>,
    readonly policy: ThreatPolicy = DEFAULT_THREAT_POLICY,
  ) {}

  get mode(): Mode {
    return this.active?.mode ?? Mode.IDLE
  }
  get suspendedModes(): Mode[] {
    return this.stack.map((f) => f.mode)
  }
  get currentTaskId(): string | undefined {
    return this.active?.taskId ?? this.stack.at(-1)?.taskId
  }

  /** Enqueue a mode request. Applied at the next tick boundary. */
  request<P>(req: ModeRequest<P>): void {
    this.queue.push(req)
  }

  /** Drop everything and go idle (applied next tick). */
  cancelAll(cause = 'cancelled'): void {
    this.queue.push({ mode: Mode.IDLE, payload: null, cause })
  }

  tick(): void {
    this.transitions = 0
    // 1. reflex: threats interrupt anything below combat
    const idle = this.mode === Mode.IDLE
    if (this.policy.enabled !== false && PRIORITY[this.mode] < PRIORITY[Mode.COMBAT] && (!idle || this.policy.idleDefense !== false)) {
      const threat = this.detectThreat()
      if (threat) this.preempt({ mode: Mode.COMBAT, payload: threat, cause: `threat: ${threat.cause}` })
    }
    // 2. strategic requests
    this.drain()
    // 3. run the active mode
    const frame = this.active
    if (frame?.lease) {
      const handler = this.handlerFor(frame.mode)
      let st: ModeStatus
      try {
        st = handler.tick(frame.lease)
      } catch (err) {
        st = { status: 'complete', reason: 'FAILED', detail: { error: String((err as Error)?.message ?? err) } }
      }
      if (st.status === 'complete' && this.active === frame) this.finish(st.reason, st.detail)
      // completion listeners may have queued follow-ups: apply them this tick
      this.drain()
    }
    // 4. one control/look write per tick
    this.dispatcher.flush()
    this.bb.mode = this.mode
    this.bb.suspended = this.suspendedModes
  }

  private detectThreat(): CombatPayload | null {
    const { hostiles, projectiles } = this.bb.threats
    const near = hostiles.find((h) => h.distance <= this.policy.engageRadius && h.los)
    if (near) return { targetId: near.id, cause: 'hostile' }
    if (projectiles.some((p) => p.impactTick <= this.policy.projectileHorizonTicks)) return { cause: 'projectile' }
    return null
  }

  private drain(): void {
    while (this.queue.length > 0 && this.transitions < MAX_TRANSITIONS_PER_TICK) this.apply(this.queue.shift()!)
  }

  private apply(req: ModeRequest): void {
    if (req.mode === Mode.COMBAT) {
      if (this.mode === Mode.COMBAT) {
        // already fighting (a reflex got there first): tell the requester, or it waits forever
        if (req.taskId) this.bb.bus.emit('TASK_COMPLETE', { mode: Mode.COMBAT, reason: 'CANCELLED', taskId: req.taskId, detail: { cause: 'already fighting' } })
        return
      }
      this.preempt(req)
      return
    }
    if (req.mode === Mode.IDLE) {
      this.endActive('CANCELLED', req.cause)
      while (this.stack.length > 0) this.discard(this.stack.pop()!, req.cause)
      this.emitModeChange(Mode.IDLE, req.cause)
      return
    }
    if (this.mode === Mode.COMBAT) {
      // a new task while fighting: it replaces whatever task was suspended and starts after combat
      const old = this.stack.pop()
      if (old) this.discard(old, `replaced by ${req.mode}`)
      this.stack.push({ mode: req.mode, payload: req.payload, taskId: req.taskId, lease: null })
      this.bb.info(`queued ${req.mode} behind COMBAT (${req.cause})`)
      return
    }
    // task -> task: the strategic layer changed its mind
    this.endActive('CANCELLED', `replaced by ${req.mode}`)
    this.activate({ mode: req.mode, payload: req.payload, taskId: req.taskId, lease: null }, false, req.cause)
  }

  private preempt(req: ModeRequest): void {
    const cur = this.active
    if (cur) {
      // acquire() inside activate() revokes cur.lease; suspend after revocation so the
      // handler cannot actuate while packaging its resume state
      this.dispatcher.release(cur.lease!, `preempted by ${req.mode}`)
      const handler = this.handlerFor(cur.mode)
      let payload: unknown = cur.payload
      try {
        payload = handler.suspend()
      } catch (err) {
        this.bb.warn(`${cur.mode}.suspend threw: ${String(err)}`)
      }
      this.stack.push({ mode: cur.mode, payload, taskId: cur.taskId, lease: null })
      this.active = null
    }
    this.activate({ mode: req.mode, payload: req.payload, taskId: req.taskId, lease: null }, false, req.cause)
  }

  private activate(frame: Frame, resumed: boolean, cause: string): void {
    this.transitions++
    const from = this.mode
    frame.lease = this.dispatcher.acquire(frame.mode, `${frame.mode} activated`)
    this.active = frame
    this.emitModeChange(frame.mode, cause, from)
    try {
      this.handlerFor(frame.mode).enter(frame.lease, frame.payload, resumed)
    } catch (err) {
      this.finish('FAILED', { error: String((err as Error)?.message ?? err) })
    }
  }

  private finish(reason: CompletionReason, detail?: Record<string, unknown>): void {
    const frame = this.active!
    this.endActive(reason, reason, detail)
    const next = this.stack.pop()
    if (next) this.activate(next, true, `resume after ${frame.mode} ${reason}`)
    else this.emitModeChange(Mode.IDLE, `${frame.mode} ${reason}`, frame.mode)
  }

  /** Revoke, exit and report the active frame. */
  private endActive(reason: CompletionReason, cause: string, detail?: Record<string, unknown>): void {
    const frame = this.active
    if (!frame) return
    this.active = null
    if (frame.lease) this.dispatcher.release(frame.lease, cause)
    try {
      this.handlerFor(frame.mode).exit()
    } catch (err) {
      this.bb.warn(`${frame.mode}.exit threw: ${String(err)}`)
    }
    this.bb.bus.emit('TASK_COMPLETE', { mode: frame.mode, reason, taskId: frame.taskId, detail })
  }

  /** A suspended frame that will never resume: tell whoever is waiting on it. */
  private discard(frame: Frame, cause: string): void {
    this.bb.bus.emit('TASK_COMPLETE', { mode: frame.mode, reason: 'CANCELLED', taskId: frame.taskId, detail: { cause } })
  }

  private emitModeChange(to: Mode, cause: string, from: Mode = this.bb.mode): void {
    if (from === to && to === Mode.IDLE) return
    this.bb.mode = to
    this.bb.bus.emit('MODE_CHANGED', { from, to, cause })
  }

  private handlerFor(mode: Mode): ModeHandler<unknown> {
    const h = this.handlers[mode]
    if (!h) throw new Error(`no handler registered for ${mode}`)
    return h
  }
}
