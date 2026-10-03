import type { ActionDispatcher, BotBody } from './actuators/ActionDispatcher.ts'
import type { Reserved } from './actuators/Inventory.ts'
import type { MovementController } from './actuators/MovementController.ts'
import type { Blackboard } from './brain/Blackboard.ts'
import type { ElevationAStar2D } from './navigation/ElevationAStar2D.ts'
import type { ExcavationAStar3D } from './navigation/ExcavationAStar3D.ts'
import type { BlockClassifier } from './perception/BlockClassifier.ts'
import type { SpatialHasher } from './perception/SpatialHasher.ts'
import type { SurfaceMap, SyntheticLidar } from './perception/SyntheticLidar.ts'
import type { DigTimeOracle, HeldTool, VoxelGrid3D } from './perception/VoxelGrid3D.ts'
import type { VoxelSource } from './world/VoxelSource.ts'

/** Everything a mode handler may use. Built once by Agent and shared. */
export interface AgentContext {
  bot: BotBody
  bb: Blackboard
  dispatcher: ActionDispatcher
  voxels: VoxelSource
  classifier: BlockClassifier
  lidar: SyntheticLidar
  hasher: SpatialHasher
  astar: ElevationAStar2D
  grid3d: VoxelGrid3D
  excavator: ExcavationAStar3D
  oracle: DigTimeOracle
  movement: MovementController
  /** Rescan the 2.5D window around the bot, refresh the hash, publish to the blackboard. */
  perceive(): { map: SurfaceMap; changed: boolean }
  /** Placeable blocks in inventory. */
  blocks(): number
  heldTool(): HeldTool
  /** Items held back for the goals and the build: never spent on scaffold, never dropped to make room. */
  reserved(): Reserved
}
