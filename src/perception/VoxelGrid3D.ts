import prismarineBlock from 'prismarine-block'
import { BlockClass, BlockClassifier, BODY_OK, UNLOADED, VOID } from './BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'

/** Cost of moving through a voxel that is already passable (spec: air = 1 tick). */
export const AIR_TICKS = 1
/** Swimming through a water voxel is slower than walking through air. */
export const WATER_TICKS = 3
/**
 * Vanilla survival imposes a 5-tick `destroyDelay` after every broken block
 * before the next one starts, so each dig costs its break time plus this.
 */
export const BREAK_OVERHEAD_TICKS = 5

export const enum VoxelFlag {
  LAVA = 1 << 0,
  WATER = 1 << 1,
  FALLING = 1 << 2, // gravity block: clearing what is under it brings it down
  UNLOADED = 1 << 3,
  LAVA_ADJACENT = 1 << 4, // clearing this voxel would expose lava
  WATER_ADJACENT = 1 << 5,
  SOLID = 1 << 6,
  PROTECTED = 1 << 7, // never dug on the way to something (see BlockClass.PROTECTED)
}

export interface HeldTool {
  /** minecraft-data item id of the held item, or null for an empty hand. */
  type: number | null
  enchantments?: Array<{ name: string; lvl: number }>
}

/**
 * Break-time oracle. Wraps prismarine-block's vanilla digTime() (tool tier,
 * efficiency, harvestability, haste/fatigue) and memoises per (block, tool),
 * since a 16^3 grid refresh would otherwise construct 4096 Block objects.
 */
export class DigTimeOracle {
  private readonly Block: ReturnType<typeof prismarineBlock>
  private readonly memo = new Map<string, Float32Array>()
  private readonly blockOf: Uint16Array

  constructor(version: string, private readonly classifier = BlockClassifier.for(version)) {
    this.Block = prismarineBlock(version)
    this.blockOf = classifier.blockIdOfState
  }

  /** Ticks to break `state` with `tool` while standing on the ground, out of water. */
  ticks(state: number, tool: HeldTool): number {
    if (state < 0) return Infinity
    const key = `${tool.type ?? -1}:${(tool.enchantments ?? []).map((e) => `${e.name}${e.lvl}`).join(',')}`
    let table = this.memo.get(key)
    if (!table) {
      table = new Float32Array(this.classifier.names.length).fill(Number.NaN)
      this.memo.set(key, table)
    }
    const blockId = this.blockOf[state]
    let t = table[blockId]
    if (Number.isNaN(t)) {
      const block = this.Block.fromStateId(state, 0)
      const ms = block.digTime(tool.type, false, false, false, (tool.enchantments ?? []) as never, {} as never)
      t = Number.isFinite(ms) ? Math.ceil(ms / 50) : Infinity
      table[blockId] = t
    }
    return t
  }
}

/**
 * 16x16x16 occupancy/cost grid around the bot for tunnelling. Each voxel
 * holds the ticks needed to make it passable and cross it: AIR_TICKS for air,
 * dig ticks (+ the 5-tick destroy delay) for solids, Infinity for bedrock,
 * lava and unloaded space. A parallel flag array records hazards the
 * excavation planner prices separately (exposed lava, falling gravel).
 */
export class VoxelGrid3D {
  static readonly SIZE = 16
  readonly ticks = new Float32Array(16 * 16 * 16)
  readonly flags = new Uint8Array(16 * 16 * 16)
  readonly states = new Int32Array(16 * 16 * 16)
  originX = 0
  originY = 0
  originZ = 0
  lastRefreshMicros = 0

  constructor(
    private readonly source: VoxelSource,
    private readonly classifier: BlockClassifier,
    private readonly oracle: DigTimeOracle,
  ) {}

  idx(x: number, y: number, z: number): number {
    return (y * 16 + z) * 16 + x
  }
  inBounds(x: number, y: number, z: number): boolean {
    return x >= 0 && y >= 0 && z >= 0 && x < 16 && y < 16 && z < 16
  }
  /** Local index of a world coordinate, or -1 outside the grid. */
  local(wx: number, wy: number, wz: number): number {
    const x = wx - this.originX
    const y = wy - this.originY
    const z = wz - this.originZ
    return this.inBounds(x, y, z) ? this.idx(x, y, z) : -1
  }

  /** Re-centre on the bot's feet voxel and resample every voxel. */
  refresh(botX: number, botFeetY: number, botZ: number, tool: HeldTool): void {
    const t0 = performance.now()
    this.originX = Math.floor(botX) - 8
    this.originY = Math.floor(botFeetY + 1e-3) - 8
    this.originZ = Math.floor(botZ) - 8
    const cls = this.classifier
    for (let y = 0; y < 16; y++)
      for (let z = 0; z < 16; z++)
        for (let x = 0; x < 16; x++) {
          const i = this.idx(x, y, z)
          const state = this.source.stateAt(this.originX + x, this.originY + y, this.originZ + z)
          this.states[i] = state
          const c = cls.of(state)
          let f = 0
          let t: number
          if (state === UNLOADED) {
            f |= VoxelFlag.UNLOADED
            t = Infinity
          } else if (state === VOID || c & BlockClass.LAVA) {
            f |= VoxelFlag.LAVA
            t = Infinity
          } else if (c & BlockClass.WATER) {
            f |= VoxelFlag.WATER
            t = WATER_TICKS
          } else if (c & BODY_OK) {
            t = AIR_TICKS
          } else if (c & BlockClass.UNBREAKABLE) {
            f |= VoxelFlag.SOLID
            t = Infinity
          } else {
            // solids, and non-solid blockers like berry bushes / fire that must be cleared
            f |= c & BlockClass.SOLID ? VoxelFlag.SOLID : 0
            t = this.oracle.ticks(state, tool) + BREAK_OVERHEAD_TICKS
          }
          if (c & BlockClass.FALLING) f |= VoxelFlag.FALLING
          if (c & BlockClass.PROTECTED) f |= VoxelFlag.PROTECTED
          this.ticks[i] = t
          this.flags[i] = f
        }
    // second pass: mark voxels whose removal would open a face onto lava/water
    for (let y = 0; y < 16; y++)
      for (let z = 0; z < 16; z++)
        for (let x = 0; x < 16; x++) {
          const i = this.idx(x, y, z)
          for (let d = 0; d < 6; d++) {
            const nx = x + DX[d]
            const ny = y + DY[d]
            const nz = z + DZ[d]
            if (!this.inBounds(nx, ny, nz)) continue
            const nf = this.flags[this.idx(nx, ny, nz)]
            if (nf & VoxelFlag.LAVA) this.flags[i] |= VoxelFlag.LAVA_ADJACENT
            if (nf & VoxelFlag.WATER) this.flags[i] |= VoxelFlag.WATER_ADJACENT
          }
        }
    this.lastRefreshMicros = (performance.now() - t0) * 1000
  }
}

const DX = [1, -1, 0, 0, 0, 0]
const DY = [0, 0, 1, -1, 0, 0]
const DZ = [0, 0, 0, 0, 1, -1]
