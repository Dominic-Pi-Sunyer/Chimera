import minecraftData from 'minecraft-data'
import { VOID } from '../perception/BlockClassifier.ts'
import type { VoxelSource } from './VoxelSource.ts'

/**
 * Sparse in-memory voxel world for tests, benchmarks and the physics sim.
 * Unset voxels are air; anything below `minY` is VOID.
 */
export class GridWorld implements VoxelSource {
  /** Column store: packed (x, z) -> state ids from minY upward. Numeric keys keep lookups ~tens of ns. */
  private readonly columns = new Map<number, Int32Array>()
  readonly data: ReturnType<typeof minecraftData>
  readonly listeners: Array<(x: number, y: number, z: number, oldState: number, newState: number) => void> = []

  constructor(readonly version = '1.21.4', readonly minY = -64, readonly height = 384) {
    this.data = minecraftData(version)
  }

  state(name: string): number {
    const b = this.data.blocksByName[name]
    if (!b) throw new Error(`unknown block ${name}`)
    return b.defaultState ?? b.id
  }

  private static key(x: number, z: number): number {
    return (x + 0x100000) * 0x200000 + (z + 0x100000)
  }

  stateAt(x: number, y: number, z: number): number {
    if (y < this.minY) return VOID
    const col = this.columns.get(GridWorld.key(x, z))
    if (!col) return 0
    const i = y - this.minY
    return i < col.length ? col[i] : 0
  }

  set(x: number, y: number, z: number, name: string): this {
    return this.setState(x, y, z, this.state(name))
  }

  setState(x: number, y: number, z: number, next: number): this {
    const prev = this.stateAt(x, y, z)
    const i = y - this.minY
    if (i < 0 || i >= this.height) throw new Error(`y=${y} outside world`)
    const k = GridWorld.key(x, z)
    let col = this.columns.get(k)
    if (!col) {
      col = new Int32Array(this.height)
      this.columns.set(k, col)
    }
    col[i] = next
    for (const l of this.listeners) l(x, y, z, prev, next)
    return this
  }

  /** Every non-air voxel in the columns within `radius` of (x, z), horizontally: block search for the sim. */
  *voxelsNear(x: number, z: number, radius: number): Generator<{ x: number; y: number; z: number; state: number }> {
    for (const [k, col] of this.columns) {
      const cx = Math.floor(k / 0x200000) - 0x100000
      const cz = (k % 0x200000) - 0x100000
      if (Math.abs(cx - x) > radius || Math.abs(cz - z) > radius) continue
      for (let i = 0; i < col.length; i++) if (col[i] !== 0) yield { x: cx, y: i + this.minY, z: cz, state: col[i] }
    }
  }

  fill(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, name: string): this {
    for (let x = Math.min(x0, x1); x <= Math.max(x0, x1); x++)
      for (let y = Math.min(y0, y1); y <= Math.max(y0, y1); y++)
        for (let z = Math.min(z0, z1); z <= Math.max(z0, z1); z++) this.set(x, y, z, name)
    return this
  }

  /**
   * Build terrain from a heightmap: each entry is the Y of the topmost solid
   * block (the bot stands at height+1). `null` leaves the column empty, i.e. a
   * hole down to the void. Rows are Z, columns are X.
   */
  static fromHeightmap(heights: Array<Array<number | null>>, opts: { x0?: number; z0?: number; floorY?: number; block?: string } = {}): GridWorld {
    const w = new GridWorld()
    const { x0 = 0, z0 = 0, floorY = 56, block = 'stone' } = opts
    heights.forEach((row, dz) =>
      row.forEach((h, dx) => {
        if (h === null) return
        for (let y = floorY; y <= h; y++) w.set(x0 + dx, y, z0 + dz, block)
      }),
    )
    return w
  }
}
