import type { Lease } from '../actuators/ActionDispatcher.ts'
import { Mode } from '../brain/Blackboard.ts'
import type { CombatPayload, ModeHandler, ModeStatus } from '../brain/ModeDesignator.ts'
import type { CombatEngine } from '../combat/CombatEngine.ts'

/** FSM adapter around CombatEngine. Combat is never resumed: a fresh engagement replaces it. */
export class CombatMode implements ModeHandler<CombatPayload> {
  readonly mode = Mode.COMBAT
  private payload: CombatPayload = { cause: 'hostile' }

  constructor(private readonly engine: CombatEngine) {}

  enter(_lease: Lease, payload: CombatPayload): void {
    this.payload = payload
    this.engine.start(payload)
  }

  tick(lease: Lease): ModeStatus {
    const r = this.engine.tick(lease)
    return r.done ? { status: 'complete', reason: r.reason, detail: r.detail } : { status: 'running' }
  }

  suspend(): CombatPayload {
    this.engine.stop()
    return this.payload
  }

  exit(): void {
    this.engine.stop()
  }
}
