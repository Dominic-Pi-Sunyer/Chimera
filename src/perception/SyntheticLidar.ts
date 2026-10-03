import { BlockClass, BlockClassifier, BODY_OK, LETHAL, UNLOADED, VOID } from './BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'

export const NO_SURFACE = -32768

// Hot-loop constants. Imported bindings and enum members compile to property
// reads on module namespace objects (getters under vitest's SSR transform),
// which costs ~25x in the per-voxel loop; module-local consts do not.
const C_SOLID = BlockClass.SOLID
const C_TALL = BlockClass.TALL
const C_WATER = BlockClass.WATER
const C_LAVA = BlockClass.LAVA
const C_DAMAGING = BlockClass.DAMAGING
const C_BODY_OK = BODY_OK
const C_LETHAL = LETHAL
const S_UNLOADED = UNLOADED
const S_VOID = VOID

export const enum CellFlag {
  NONE = 0,
  LETHAL = 1 << 0, // lava/fire at the surface, or a drop into the void
  WATER = 1 << 1, // feet would be in water (swim)
  GAP = 1 << 2, // no standable surface inside the vertical band
  UNLOADED = 1 << 3,
  DAMAGING = 1 << 4, // magma, cactus, berry bush...
  VOID = 1 << 5, // air all the way to the bottom of the band, over the world floor
}

const F_WATER = CellFlag.WATER
const F_LETHAL = CellFlag.LETHAL
const F_DAMAGING = CellFlag.DAMAGING
const F_UNLOADED = CellFlag.UNLOADED
const F_GAP = CellFlag.GAP
const F_VOID = CellFlag.VOID

export interface LidarOptions {
  /** Window edge length in blocks (default 16). */
  size?: number
  /** Half-height of the vertical band: scan [Ybot - h, Ybot + h] (default 8). */
  halfBand?: number
  /** Max surface candidates kept per column (default 4). */
  maxCandidates?: number
}

/**
 * 2.5D elevation map over a square window. Every column stores the feet Y of
 * its chosen standable surface plus a bitmask of which voxels in the band a
 * body can occupy, so the cost evaluator can check head clearance for jumps,
 * drops and bridges without touching the world again.
 */
export class SurfaceMap {
  readonly cells: number
  readonly surfaceY: Int16Array
  readonly floorState: Int32Array
  readonly flags: Uint8Array
  /** bit i set => voxel at (baseY + i) is body-passable (air or water). */
  readonly airMask: Uint32Array
  /** bit i set => voxel at (baseY + i) is lava/fire/void. */
  readonly lethalMask: Uint32Array

  constructor(
    readonly size: number,
    readonly originX: number,
    readonly originZ: number,
    readonly baseY: number,
    readonly bandHeight: number,
  ) {
    this.cells = size * size
    this.surfaceY = new Int16Array(this.cells).fill(NO_SURFACE)
    this.floorState = new Int32Array(this.cells)
    this.flags = new Uint8Array(this.cells)
    this.airMask = new Uint32Array(this.cells)
    this.lethalMask = new Uint32Array(this.cells)
  }

  idx(cx: number, cz: number): number {
    return cz * this.size + cx
  }
  cx(i: number): number {
    return i % this.size
  }
  cz(i: number): number {
    return (i / this.size) | 0
  }
  inBounds(cx: number, cz: number): boolean {
    return cx >= 0 && cz >= 0 && cx < this.size && cz < this.size
  }
  cellOfWorld(x: number, z: number): number {
    const cx = Math.floor(x) - this.originX
    const cz = Math.floor(z) - this.originZ
    return this.inBounds(cx, cz) ? this.idx(cx, cz) : -1
  }
  worldX(i: number): number {
    return this.originX + this.cx(i)
  }
  worldZ(i: number): number {
    return this.originZ + this.cz(i)
  }
  isPerimeter(i: number): boolean {
    const cx = this.cx(i)
    const cz = this.cz(i)
    return cx === 0 || cz === 0 || cx === this.size - 1 || cz === this.size - 1
  }

  /** Can a body occupy world height y in column i? Out-of-band heights are unknown => false. */
  passableAt(i: number, y: number): boolean {
    const b = y - this.baseY
    if (b < 0 || b >= this.bandHeight) return false
    return (this.airMask[i] >>> b & 1) === 1
  }

  /** Are all voxels in [y0, y1] passable in column i? */
  clearSpan(i: number, y0: number, y1: number): boolean {
    for (let y = y0; y <= y1; y++) if (!this.passableAt(i, y)) return false
    return true
  }

  lethalAt(i: number, y: number): boolean {
    const b = y - this.baseY
    if (b < 0 || b >= this.bandHeight) return false
    return (this.lethalMask[i] >>> b & 1) === 1
  }

  hasSurface(i: number): boolean {
    return this.surfaceY[i] !== NO_SURFACE
  }
}

/**
 * "Synthetic LiDAR": sweeps a size x size x (2h+1) slab around the bot and
 * reduces it to a 2.5D elevation map.
 *
 * Surface choice deviates from a naive "topmost solid" rule on purpose:
 * topmost puts tree canopies, roofs and bridges on top of the ground the bot
 * is actually walking on. Instead every column keeps up to N standable
 * candidates (solid floor + 2 passable voxels) and a breadth-first pass from
 * the bot's own column picks, for each neighbour, the candidate reachable from
 * the surface already chosen next to it. Columns not reachable that way fall
 * back to the candidate nearest the bot's feet.
 */
export class SyntheticLidar {
  readonly size: number
  readonly halfBand: number
  private readonly maxCandidates: number
  private readonly candidates: Int16Array
  private readonly candidateCount: Uint8Array
  private readonly candidateFloor: Int32Array
  private readonly candidateFlags: Uint8Array
  private readonly queue: Int32Array
  lastScanMicros = 0

  constructor(
    private readonly source: VoxelSource,
    private readonly classifier: BlockClassifier,
    opts: LidarOptions = {},
  ) {
    this.size = opts.size ?? 16
    this.halfBand = opts.halfBand ?? 8
    this.maxCandidates = opts.maxCandidates ?? 4
    const cells = this.size * this.size
    this.candidates = new Int16Array(cells * this.maxCandidates)
    this.candidateCount = new Uint8Array(cells)
    this.candidateFloor = new Int32Array(cells * this.maxCandidates)
    this.candidateFlags = new Uint8Array(cells * this.maxCandidates)
    this.queue = new Int32Array(cells)
  }

  /** Window origin that puts (botX, botZ) in cell (size/2, size/2). */
  originFor(botX: number, botZ: number): { originX: number; originZ: number } {
    const half = this.size >> 1
    return { originX: Math.floor(botX) - half, originZ: Math.floor(botZ) - half }
  }

  scan(botX: number, botFeetY: number, botZ: number): SurfaceMap {
    const t0 = performance.now()
    const feetY = Math.floor(botFeetY + 1e-3)
    const { originX, originZ } = this.originFor(botX, botZ)
    const band = 2 * this.halfBand + 1
    const baseY = feetY - this.halfBand
    const map = new SurfaceMap(this.size, originX, originZ, baseY, band)
    const cls = this.classifier
    const K = this.maxCandidates

    for (let i = 0; i < map.cells; i++) {
      const wx = originX + map.cx(i)
      const wz = originZ + map.cz(i)
      let air = 0
      let lethal = 0
      let unloaded = false
      let sawVoid = false
      let n = 0
      // sweep top -> bottom. Two passable voxels above a floor = a standable candidate.
      // Reading one voxel below the band lets the bottom-most voxel act as feet.
      let above1 = 0 // class of voxel at y+1
      let above2 = 0 // class of voxel at y+2
      for (let b = band - 1; b >= -1; b--) {
        const y = baseY + b
        const state = this.source.stateAt(wx, y, wz)
        if (state === S_UNLOADED) {
          unloaded = true
          break
        }
        if (state === S_VOID) sawVoid = true
        const c = cls.of(state)
        if (b >= 0) {
          if (c & C_BODY_OK) air |= 1 << b
          if (c & C_LETHAL) lethal |= 1 << b
        }
        // candidate: this voxel is the floor, the two above are body space
        const feet = y + 1
        if (b < band - 1 && n < K && (above1 & C_BODY_OK || above1 & C_LETHAL) && above2 & C_BODY_OK) {
          let f = 0
          let ok = false
          if (c & C_SOLID && !(c & C_TALL)) ok = true
          if (above1 & C_WATER) {
            // standing (or floating) with feet in water: shallow water over a floor, or a water surface
            ok = true
            f |= F_WATER
          }
          if (above1 & C_LETHAL || (above2 & C_LETHAL)) f |= F_LETHAL
          if (ok) {
            if (c & C_DAMAGING) f |= F_DAMAGING
            if (c & C_LETHAL) f |= F_LETHAL
            const k = i * K + n
            this.candidates[k] = feet
            this.candidateFloor[k] = state
            this.candidateFlags[k] = f
            n++
          } else if (c & C_LAVA && above1 & C_BODY_OK) {
            // lava pool surface: walking here is death, record it so the planner sees a hazard not a gap
            const k = i * K + n
            this.candidates[k] = feet
            this.candidateFloor[k] = state
            this.candidateFlags[k] = F_LETHAL
            n++
          }
        }
        above2 = above1
        above1 = c
      }
      map.airMask[i] = air
      map.lethalMask[i] = lethal
      this.candidateCount[i] = n
      if (unloaded) {
        map.flags[i] = F_UNLOADED
        this.candidateCount[i] = 0
      } else if (n === 0) {
        map.flags[i] = F_GAP | (sawVoid ? F_VOID | F_LETHAL : 0)
      }
    }

    this.selectSurfaces(map, feetY)
    this.lastScanMicros = (performance.now() - t0) * 1000
    return map
  }

  private selectSurfaces(map: SurfaceMap, feetY: number): void {
    const K = this.maxCandidates
    const size = this.size
    const assigned = new Uint8Array(map.cells)
    const assign = (i: number, k: number) => {
      const j = i * K + k
      map.surfaceY[i] = this.candidates[j]
      map.floorState[i] = this.candidateFloor[j]
      map.flags[i] |= this.candidateFlags[j]
      assigned[i] = 1
    }
    const nearest = (i: number, ref: number, traversableOnly: boolean): number => {
      let best = -1
      let bestScore = Infinity
      for (let k = 0; k < this.candidateCount[i]; k++) {
        const d = this.candidates[i * K + k] - ref
        if (traversableOnly && (d > 2 || d < -3)) continue
        // prefer equal height, then small drops, then steps up
        const score = d === 0 ? 0 : d < 0 ? -d : d + 0.5
        if (score < bestScore) {
          bestScore = score
          best = k
        }
      }
      return best
    }

    // pass 1: BFS from the bot's column through traversable transitions
    const seed = map.idx(size >> 1, size >> 1)
    let head = 0
    let tail = 0
    const k0 = nearest(seed, feetY, false)
    if (k0 >= 0) {
      assign(seed, k0)
      this.queue[tail++] = seed
    }
    while (head < tail) {
      const i = this.queue[head++]
      const s = map.surfaceY[i]
      const cx = map.cx(i)
      const cz = map.cz(i)
      for (let d = 0; d < 4; d++) {
        const nx = cx + (d === 0 ? 1 : d === 1 ? -1 : 0)
        const nz = cz + (d === 2 ? 1 : d === 3 ? -1 : 0)
        if (!map.inBounds(nx, nz)) continue
        const j = map.idx(nx, nz)
        if (assigned[j] || this.candidateCount[j] === 0) continue
        const k = nearest(j, s, true)
        if (k < 0) continue
        assign(j, k)
        if (!(map.flags[j] & CellFlag.LETHAL)) this.queue[tail++] = j
      }
    }

    // pass 2: disconnected columns take the candidate nearest the bot's feet
    for (let i = 0; i < map.cells; i++) {
      if (assigned[i] || this.candidateCount[i] === 0) continue
      const k = nearest(i, feetY, false)
      if (k >= 0) assign(i, k)
    }
  }
}
