import { EventEmitter } from 'node:events'
import type { ThreatPicture } from '../combat/ThreatAssessor.ts'
import type { PathStep } from '../navigation/ElevationAStar2D.ts'
import type { SurfaceMap } from '../perception/SyntheticLidar.ts'

export enum Mode {
  IDLE = 'IDLE',
  WAYFINDING = 'WAYFINDING',
  COMBAT = 'COMBAT',
  EXCAVATION = 'EXCAVATION',
  INTERACTION = 'INTERACTION',
  /** Building from a schematic: one stretch of work from one spot. */
  CONSTRUCTION = 'CONSTRUCTION',
}

export type CompletionReason =
  | 'TARGET_NEUTRALIZED'
  | 'TARGET_LOST'
  | 'THREAT_EVADED'
  | 'FLED'
  | 'CHUNK_EDGE_REACHED'
  | 'ARRIVED'
  | 'UNREACHABLE'
  | 'TARGET_MINED'
  | 'INTERACTION_DONE'
  | 'BUILT'
  | 'FAILED'
  | 'CANCELLED'

export interface TaskComplete {
  mode: Mode
  reason: CompletionReason
  /** Correlates with the ModeRequest that started the task, if any. */
  taskId?: string
  detail?: Record<string, unknown>
}

export interface BlackboardEvents {
  TASK_COMPLETE: [TaskComplete]
  MODE_CHANGED: [{ from: Mode; to: Mode; cause: string }]
  PATH_INVALIDATED: [{ stepIndex: number; spliced: boolean }]
  LOG: [{ tick: number; level: 'info' | 'warn' | 'error'; msg: string }]
}

const WARMUP_TICKS = 40

export interface SelfState {
  x: number
  y: number
  z: number
  health: number
  food: number
  onGround: boolean
}

export interface TickStats {
  lastMicros: number
  p99Micros: number
  maxMicros: number
}

/**
 * Shared memory between the strategic loop (ORC_AI, ~1 Hz) and the 20 Hz
 * micro loop. Fields are written by exactly one producer each (perception,
 * threat assessor, designator, orchestrator); everyone else reads. Events are
 * the only way information flows back up (TASK_COMPLETE to ORC_AI).
 */
export class Blackboard {
  readonly bus = new EventEmitter<BlackboardEvents>()
  tick = 0
  self: SelfState = { x: 0, y: 0, z: 0, health: 20, food: 20, onGround: true }
  mode: Mode = Mode.IDLE
  suspended: Mode[] = []
  threats: ThreatPicture = { hostiles: [], projectiles: [] }
  objective: string | null = null
  objectiveDetail: string | null = null
  surface: SurfaceMap | null = null
  surfaceDigest: bigint | null = null
  path: PathStep[] | null = null
  inventory: Record<string, number> = {}
  tickStats: TickStats = { lastMicros: 0, p99Micros: 0, maxMicros: 0 }
  private readonly tickSamples = new Float64Array(200)
  private sampleCount = 0
  readonly log: Array<{ tick: number; level: 'info' | 'warn' | 'error'; msg: string }> = []

  info(msg: string): void {
    this.push('info', msg)
  }
  warn(msg: string): void {
    this.push('warn', msg)
  }
  error(msg: string): void {
    this.push('error', msg)
  }
  private push(level: 'info' | 'warn' | 'error', msg: string): void {
    const entry = { tick: this.tick, level, msg }
    this.log.push(entry)
    if (this.log.length > 500) this.log.splice(0, this.log.length - 500)
    this.bus.emit('LOG', entry)
  }

  /**
   * Record one micro-loop tick duration. p99 is over the last 200 ticks; max
   * excludes the first WARMUP_TICKS (JIT compilation of the planners).
   */
  recordTick(micros: number): void {
    this.tickSamples[this.sampleCount++ % this.tickSamples.length] = micros
    if (this.sampleCount % 20 !== 0 && this.sampleCount > WARMUP_TICKS) {
      this.tickStats.lastMicros = micros
      if (micros > this.tickStats.maxMicros) this.tickStats.maxMicros = micros
      return
    }
    const n = Math.min(this.sampleCount, this.tickSamples.length)
    const sorted = Array.from(this.tickSamples.subarray(0, n)).sort((a, b) => a - b)
    this.tickStats = {
      lastMicros: micros,
      p99Micros: sorted[Math.min(n - 1, Math.floor(n * 0.99))],
      maxMicros: this.sampleCount > WARMUP_TICKS ? Math.max(this.tickStats.maxMicros, micros) : 0,
    }
  }

  /** JSON-safe view for the RPC bridge / LLM. */
  snapshot(): Record<string, unknown> {
    return {
      tick: this.tick,
      self: this.self,
      mode: this.mode,
      suspended: this.suspended,
      objective: this.objective,
      objectiveDetail: this.objectiveDetail,
      inventory: this.inventory,
      threats: {
        hostiles: this.threats.hostiles.slice(0, 8).map((h) => ({ name: h.name, distance: +h.distance.toFixed(1), los: h.los })),
        projectiles: this.threats.projectiles.map((p) => ({ name: p.name, impactTick: p.impactTick })),
      },
      pathSteps: this.path?.length ?? 0,
      surfaceDigest: this.surfaceDigest?.toString(16) ?? null,
      tickStats: this.tickStats,
      recentLog: this.log.slice(-15),
    }
  }
}
