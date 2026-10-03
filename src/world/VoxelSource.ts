import { UNLOADED, VOID } from '../perception/BlockClassifier.ts'

/**
 * The only thing perception needs from the world: a block state id at an
 * integer coordinate. Returns UNLOADED (-1) for chunks the client has not
 * received and VOID (-2) below the world floor. Keeping this narrow lets the
 * same LiDAR/voxel code run against a live Mineflayer client, the physics sim,
 * and hand-built unit-test terrain.
 */
export interface VoxelSource {
  stateAt(x: number, y: number, z: number): number
}

/** Minimal shape of mineflayer's `bot.world` (prismarine-world WorldSync) that we rely on. */
interface ColumnLike {
  getBlockStateId(pos: { x: number; y: number; z: number }): number
}
interface WorldSyncLike {
  getColumn(chunkX: number, chunkZ: number): ColumnLike | null | undefined
}

/**
 * Reads state ids straight out of chunk columns. `WorldSync.getBlockStateId`
 * returns 0 (air) for unloaded chunks, which would make unexplored terrain
 * look like a bottomless gap; going through `getColumn` lets us report
 * UNLOADED instead. The last column is memoised because LiDAR sweeps walk
 * one column top-to-bottom before moving on.
 */
export class MineflayerVoxelSource implements VoxelSource {
  private lastCx = Number.NaN
  private lastCz = Number.NaN
  private lastCol: ColumnLike | null = null
  private readonly scratch = { x: 0, y: 0, z: 0 }

  constructor(
    private readonly world: WorldSyncLike,
    private readonly minY: number,
    private readonly maxY: number,
  ) {}

  stateAt(x: number, y: number, z: number): number {
    if (y < this.minY) return VOID
    if (y >= this.maxY) return 0
    const cx = x >> 4
    const cz = z >> 4
    if (cx !== this.lastCx || cz !== this.lastCz) {
      this.lastCx = cx
      this.lastCz = cz
      this.lastCol = this.world.getColumn(cx, cz) ?? null
    }
    if (!this.lastCol) return UNLOADED
    this.scratch.x = x & 15
    this.scratch.y = y
    this.scratch.z = z & 15
    return this.lastCol.getBlockStateId(this.scratch)
  }

  /** Columns can be replaced by chunk reloads; call before each sweep. */
  invalidate(): void {
    this.lastCx = Number.NaN
    this.lastCol = null
  }
}
