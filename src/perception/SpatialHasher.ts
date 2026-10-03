import { createRequire } from 'node:module'
import type { SurfaceMap } from './SyntheticLidar.ts'

// xxhash-addon is a CJS native addon loaded through node-gyp-build, so ESM
// named imports cannot see its exports.
const { XXHash64 } = createRequire(import.meta.url)('xxhash-addon') as typeof import('xxhash-addon')

const HEADER_BYTES = 12
const BYTES_PER_CELL = 16

/** One step of a planned 2.5D path, in world coordinates. */
export interface CorridorStep {
  x: number
  z: number
  feetY: number
}

export interface PathHit {
  /** Index of the first path step whose corridor the update touched. */
  stepIndex: number
  x: number
  y: number
  z: number
}

/**
 * Change detector for the 2.5D costmap.
 *
 * `digest()` packs the traversability-relevant fields of every cell into a
 * flat buffer and hashes it with xxHash64. Each cell is four little-endian
 * u32 words: `(floorStateId << 8) | flags`, surface Y, the passability mask
 * and the lethal mask. (The spec's `(BlockID << 4) | Flags` needs 8 flag bits
 * here and also has to include height, or a block raised by one with the same
 * id would not change the hash.) The window origin is in a 12-byte header so a
 * moved window never collides with the old one.
 *
 * `onBlockUpdate()` is the cheap pre-filter run for every Mineflayer
 * `blockUpdate`: it ignores changes outside the scanned cylinder, records
 * whether a change touched the active path corridor, and leaves the expensive
 * rescan + hash compare to the caller once per tick.
 */
export class SpatialHasher {
  private buf: Buffer = Buffer.alloc(0)
  private lastDigest: bigint | null = null
  private corridor = new Map<number, number[]>() // packed (x,z) -> step indices
  private steps: CorridorStep[] = []
  private window: { x0: number; z0: number; x1: number; z1: number; y0: number; y1: number } | null = null
  private pendingHit: PathHit | null = null
  private dirty = false
  lastHashMicros = 0

  /** Pack + hash the map. Returns the 64-bit digest. */
  digest(map: SurfaceMap): bigint {
    const t0 = performance.now()
    const need = HEADER_BYTES + map.cells * BYTES_PER_CELL
    if (this.buf.length !== need) this.buf = Buffer.alloc(need)
    const b = this.buf
    b.writeInt32LE(map.originX, 0)
    b.writeInt32LE(map.originZ, 4)
    b.writeInt32LE(map.baseY, 8)
    let o = HEADER_BYTES
    for (let i = 0; i < map.cells; i++) {
      b.writeUInt32LE(((map.floorState[i] << 8) | map.flags[i]) >>> 0, o)
      b.writeInt32LE(map.surfaceY[i], o + 4)
      b.writeUInt32LE(map.airMask[i], o + 8)
      b.writeUInt32LE(map.lethalMask[i], o + 12)
      o += BYTES_PER_CELL
    }
    const d = XXHash64.hash(b).readBigUInt64BE(0)
    this.lastHashMicros = (performance.now() - t0) * 1000
    return d
  }

  /**
   * Hash the map and compare with the previous digest. Returns true when the
   * traversability content changed (always true on the first call).
   */
  refresh(map: SurfaceMap): boolean {
    const d = this.digest(map)
    this.window = {
      x0: map.originX,
      z0: map.originZ,
      x1: map.originX + map.size - 1,
      z1: map.originZ + map.size - 1,
      y0: map.baseY - 1,
      y1: map.baseY + map.bandHeight,
    }
    this.dirty = false
    const changed = d !== this.lastDigest
    this.lastDigest = d
    return changed
  }

  /** Force the next refresh() to report a change. */
  invalidate(): void {
    this.lastDigest = null
  }

  get currentDigest(): bigint | null {
    return this.lastDigest
  }

  /** Register the active path; block updates in its corridor become PathHits. */
  watchPath(steps: CorridorStep[]): void {
    this.steps = steps
    this.corridor.clear()
    steps.forEach((s, idx) => {
      const k = pack(s.x, s.z)
      const list = this.corridor.get(k)
      if (list) list.push(idx)
      else this.corridor.set(k, [idx])
    })
    this.pendingHit = null
  }

  clearPath(): void {
    this.watchPath([])
  }

  /**
   * Pre-filter a block change. Returns true if it lies inside the scanned
   * cylinder (so the costmap is stale). Path hits are accumulated and
   * collected with takeHit().
   *
   * A step's corridor is its floor, the two body voxels and the jump
   * headroom voxel above them. A new lava/fire block also hits any step in
   * the 8 surrounding columns, because it can flow or spread onto the path.
   */
  onBlockUpdate(x: number, y: number, z: number, becameLethal = false): boolean {
    const w = this.window
    if (!w || x < w.x0 || x > w.x1 || z < w.z0 || z > w.z1 || y < w.y0 || y > w.y1) return false
    this.dirty = true
    const consider = (idx: number) => {
      const s = this.steps[idx]
      if (y < s.feetY - 1 || y > s.feetY + 2) return
      if (!this.pendingHit || idx < this.pendingHit.stepIndex) this.pendingHit = { stepIndex: idx, x, y, z }
    }
    if (becameLethal) {
      for (let dx = -1; dx <= 1; dx++)
        for (let dz = -1; dz <= 1; dz++) this.corridor.get(pack(x + dx, z + dz))?.forEach(consider)
    } else {
      this.corridor.get(pack(x, z))?.forEach(consider)
    }
    return true
  }

  /** Has any in-window block changed since the last refresh()? */
  get isDirty(): boolean {
    return this.dirty
  }

  /** Earliest path step touched since the last call, or null. */
  takeHit(): PathHit | null {
    const h = this.pendingHit
    this.pendingHit = null
    return h
  }
}

function pack(x: number, z: number): number {
  // world coords fit comfortably in 26 bits each for any sane distance from spawn
  return (x + 0x2000000) * 0x4000000 + (z + 0x2000000)
}
