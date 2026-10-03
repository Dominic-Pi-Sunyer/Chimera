import type { Entity } from 'prismarine-entity'
import { ActionDispatcher, type BotBody, EYE_HEIGHT } from './actuators/ActionDispatcher.ts'
import { countPlaceable, inventorySummary, type Reserved } from './actuators/Inventory.ts'
import { MovementController } from './actuators/MovementController.ts'
import type { AgentContext } from './AgentContext.ts'
import type { BuildHands } from './build/BuildHands.ts'
import { Blackboard, Mode } from './brain/Blackboard.ts'
import { type CombatPayload, DEFAULT_THREAT_POLICY, ModeDesignator, type ThreatPolicy } from './brain/ModeDesignator.ts'
import { Orchestrator } from './brain/Orchestrator.ts'
import { PreyGuard } from './brain/PreyGuard.ts'
import type { InstructionPlanner } from './brain/planners/InstructionPlanner.ts'
import { CombatEngine } from './combat/CombatEngine.ts'
import type { Vec2 } from './combat/PotentialFields.ts'
import { ThreatAssessor } from './combat/ThreatAssessor.ts'
import { TimingManager } from './combat/TimingManager.ts'
import { CombatMode } from './modes/CombatMode.ts'
import { ConstructionMode } from './modes/ConstructionMode.ts'
import { ExcavationMode } from './modes/ExcavationMode.ts'
import { InteractionMode } from './modes/InteractionMode.ts'
import { planningPickaxe } from './modes/tools.ts'
import { WayfindingMode } from './modes/WayfindingMode.ts'
import { ElevationAStar2D } from './navigation/ElevationAStar2D.ts'
import { ExcavationAStar3D } from './navigation/ExcavationAStar3D.ts'
import { BlockClass, BlockClassifier, LETHAL } from './perception/BlockClassifier.ts'
import { hasLineOfSight } from './perception/Raycast.ts'
import { SpatialHasher } from './perception/SpatialHasher.ts'
import { CellFlag, type SurfaceMap, SyntheticLidar } from './perception/SyntheticLidar.ts'
import { DigTimeOracle, type HeldTool, VoxelGrid3D } from './perception/VoxelGrid3D.ts'
import { MineflayerVoxelSource, type VoxelSource } from './world/VoxelSource.ts'

export interface AgentOptions {
  /** Defaults to reading mineflayer's chunk store. */
  voxels?: VoxelSource
  /** Run ORC_AI at all (default true). Off = only directives / direct designator requests. */
  orchestrator?: boolean
  /** ORC_AI works through DEFAULT_GOALS when the player has set none (default false). */
  autonomous?: boolean
  planner?: InstructionPlanner
  /** Chat output for ORC_AI replies (defaults to the blackboard log). */
  say?: (msg: string) => void
  /** Disable the combat reflex (threat interrupts). For mining/wayfinding testing on peaceful. */
  combat?: boolean
  /**
   * The player plays this body whenever the agent is idle (the mod). Then the
   * agent never fights or goes for food on its own while idle: only while it
   * is working on the player's goals.
   */
  sharedBody?: boolean
  /** A body that can show and track schematic build sites (the mod). */
  build?: BuildHands
  threatPolicy?: ThreatPolicy
}

/**
 * Composition root. Owns one instance of every subsystem, wires mineflayer
 * events into them, and runs the 20 Hz loop on `physicsTick`:
 *
 *   self state -> threat picture -> ModeDesignator (reflexes, transitions,
 *   active mode, single control flush) -> ORC_AI (1 Hz) -> tick timing stats
 */
export class Agent implements AgentContext {
  readonly bb = new Blackboard()
  readonly dispatcher: ActionDispatcher
  readonly voxels: VoxelSource
  readonly classifier: BlockClassifier
  readonly lidar: SyntheticLidar
  readonly hasher = new SpatialHasher()
  readonly astar = new ElevationAStar2D()
  readonly oracle: DigTimeOracle
  readonly grid3d: VoxelGrid3D
  readonly excavator = new ExcavationAStar3D()
  readonly movement: MovementController
  readonly timing = new TimingManager()
  readonly threats = new ThreatAssessor()
  readonly combat: CombatEngine
  readonly designator: ModeDesignator
  readonly orc: Orchestrator | null
  readonly wayfinding: WayfindingMode
  readonly excavation: ExcavationMode
  readonly construction: ConstructionMode
  private readonly deadIds = new Set<number>()
  private readonly listeners: Array<[string, (...args: any[]) => void]> = []
  private running = false
  private readonly fightsBack: boolean
  private readonly say: (msg: string) => void

  constructor(
    readonly bot: BotBody,
    opts: AgentOptions = {},
  ) {
    this.classifier = BlockClassifier.for(bot.version)
    const game = bot.game as unknown as { minY?: number; height?: number }
    const minY = game.minY ?? -64
    this.voxels = opts.voxels ?? new MineflayerVoxelSource(bot.world as never, minY, minY + (game.height ?? 384))
    this.lidar = new SyntheticLidar(this.voxels, this.classifier)
    this.oracle = new DigTimeOracle(bot.version, this.classifier)
    this.grid3d = new VoxelGrid3D(this.voxels, this.classifier, this.oracle)
    this.dispatcher = new ActionDispatcher(bot)
    this.movement = new MovementController(bot, this.dispatcher)
    this.wayfinding = new WayfindingMode(this)
    this.excavation = new ExcavationMode(this)
    this.construction = new ConstructionMode(this, () => opts.build ?? null)
    const policy = { ...(opts.threatPolicy ?? DEFAULT_THREAT_POLICY), enabled: opts.combat !== false, idleDefense: !opts.sharedBody }
    this.fightsBack = opts.combat !== false
    this.say = opts.say ?? ((m) => this.bb.info(m))
    this.combat = new CombatEngine({
      bot,
      dispatcher: this.dispatcher,
      timing: this.timing,
      bb: this.bb,
      policy,
      hazards: () => this.hazards(),
      canJump: () => this.canJump(),
      los: (to, height) => {
        const e = this.bot.entity.position
        return hasLineOfSight(this.voxels, this.classifier, { x: e.x, y: e.y + EYE_HEIGHT, z: e.z }, { x: to.x, y: to.y + height * 0.6, z: to.z })
      },
    })
    this.designator = new ModeDesignator(
      this.dispatcher,
      this.bb,
      {
        [Mode.WAYFINDING]: this.wayfinding,
        [Mode.EXCAVATION]: this.excavation,
        [Mode.INTERACTION]: new InteractionMode(this),
        [Mode.COMBAT]: new CombatMode(this.combat),
        [Mode.CONSTRUCTION]: this.construction,
      },
      policy,
    )
    this.orc =
      opts.orchestrator === false
        ? null
        : new Orchestrator(bot, this.bb, this.designator, {
            autonomous: opts.autonomous,
            planner: opts.planner,
            say: opts.say,
            guard: new PreyGuard(this.voxels, this.classifier, bot.registry as never),
            feedWhenIdle: !opts.sharedBody,
            build: opts.build,
            world: { voxels: this.voxels, classifier: this.classifier },
          })
    this.movement.reserved = () => this.reserved()
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.on('physicsTick', () => this.tick())
    this.on('blockUpdate', (_old: unknown, block: { position: { x: number; y: number; z: number }; stateId: number } | null) => {
      if (!block) return
      const lethal = (this.classifier.of(block.stateId) & LETHAL) !== 0
      this.hasher.onBlockUpdate(block.position.x, block.position.y, block.position.z, lethal)
    })
    this.on('chunkColumnLoad', () => {
      if (this.voxels instanceof MineflayerVoxelSource) this.voxels.invalidate()
      this.hasher.invalidate()
    })
    this.on('entityDead', (e: Entity) => {
      this.deadIds.add(e.id)
      this.combat.noteEntityGone(e.id, true)
    })
    this.on('entityGone', (e: Entity) => {
      this.combat.noteEntityGone(e.id, this.deadIds.delete(e.id))
    })
    this.on('death', () => {
      this.bb.error('died')
      this.designator.cancelAll('death')
    })
    // bodies that know who hit us (the mod, the sim)
    this.on('hurtBy', (attacker: Entity | null) => this.fightBack(attacker))
    this.on('spawn', () => this.hasher.invalidate())
    this.bb.info(`agent started (version ${this.bot.version})`)
  }

  stop(): void {
    for (const [ev, fn] of this.listeners) this.bot.removeListener(ev as never, fn as never)
    this.listeners.length = 0
    this.running = false
    this.dispatcher.releaseAll()
  }

  private on(event: string, fn: (...args: any[]) => void): void {
    this.bot.on(event as never, fn as never)
    this.listeners.push([event, fn])
  }

  /** One 20 Hz tick. Public so the physics sim and tests can drive it directly. */
  tick(): void {
    const t0 = performance.now()
    const bb = this.bb
    bb.tick++
    const e = this.bot.entity
    bb.self = { x: e.position.x, y: e.position.y, z: e.position.z, health: this.bot.health, food: this.bot.food, onGround: e.onGround }
    if (bb.tick % 20 === 0) bb.inventory = inventorySummary(this.bot)
    this.timing.tick()
    this.timing.onHeldItem(this.bot.heldItem?.name ?? null)

    const eye = { x: e.position.x, y: e.position.y + EYE_HEIGHT, z: e.position.z }
    const alive = Object.values(this.bot.entities).filter((x) => !this.deadIds.has(x.id))
    bb.threats = this.threats.assess(e.position, alive, e.id, (to, height) =>
      hasLineOfSight(this.voxels, this.classifier, eye, { x: to.x, y: to.y + height * 0.6, z: to.z }),
    )

    this.designator.tick()
    this.orc?.tick()
    bb.recordTick((performance.now() - t0) * 1000)
  }

  /**
   * A player hit us while we work for the player: fight back. Never while
   * idle (the player is playing then), never mid-fight, and never anyone
   * who has not hit first.
   */
  private fightBack(attacker: Entity | null): void {
    const name = (attacker as { username?: string } | null)?.username
    if (!attacker || attacker.type !== 'player' || !name || attacker.id === this.bot.entity.id || !this.fightsBack) return
    const mode = this.designator.mode
    if (mode === Mode.IDLE || mode === Mode.COMBAT || this.orc?.paused) return
    this.designator.request({ mode: Mode.COMBAT, payload: { targetId: attacker.id, cause: 'defend' } satisfies CombatPayload, cause: `${name} hit me` })
    this.say(`${name} hit me, so I'm fighting back.`)
  }

  /* --------------------------- AgentContext --------------------------- */

  perceive(): { map: SurfaceMap; changed: boolean } {
    const p = this.bot.entity.position
    const map = this.lidar.scan(p.x, p.y, p.z)
    const changed = this.hasher.refresh(map)
    this.bb.surface = map
    this.bb.surfaceDigest = this.hasher.currentDigest
    return { map, changed }
  }

  blocks(): number {
    return countPlaceable(this.bot, this.reserved())
  }

  reserved(): Reserved {
    return this.orc?.reserved() ?? new Map()
  }

  /** Tool assumed when pricing digs: the best pickaxe carried (equipBestTool switches to it when it matters). */
  heldTool(): HeldTool {
    return { type: planningPickaxe(this) }
  }

  /** Lethal cells and ledges (drop of 4+) within 3 blocks: repulsors for the combat field. */
  hazards(): Vec2[] {
    let map = this.bb.surface
    const p = this.bot.entity.position
    if (!map || map.cellOfWorld(p.x, p.z) < 0 || this.bb.tick % 10 === 0) map = this.perceive().map
    const here = map.cellOfWorld(p.x, p.z)
    const y = here >= 0 ? map.surfaceY[here] : Math.floor(p.y)
    const out: Vec2[] = []
    const cx = Math.floor(p.x)
    const cz = Math.floor(p.z)
    for (let dx = -3; dx <= 3; dx++)
      for (let dz = -3; dz <= 3; dz++) {
        const i = map.cellOfWorld(cx + dx, cz + dz)
        if (i < 0) continue
        const f = map.flags[i]
        const ledge = f & CellFlag.GAP || (map.hasSurface(i) && map.surfaceY[i] <= y - 4)
        if (f & CellFlag.LETHAL || ledge) out.push({ x: cx + dx + 0.5, z: cz + dz + 0.5 })
      }
    return out
  }

  canJump(): boolean {
    const p = this.bot.entity.position
    const s = this.voxels.stateAt(Math.floor(p.x), Math.floor(p.y + 1e-3) + 2, Math.floor(p.z))
    return (this.classifier.of(s) & BlockClass.SOLID) === 0
  }
}
