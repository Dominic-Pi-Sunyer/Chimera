import { AIR_TICKS, VoxelFlag, type VoxelGrid3D } from '../perception/VoxelGrid3D.ts'
import { MinHeap } from './MinHeap.ts'

export const enum DigMove {
  TUNNEL = 0, // horizontal: clear feet + head in the next column
  ASCEND = 1, // staircase up: clear own headroom + next column's feet/head one higher
  DESCEND = 2, // staircase down: clear three voxels in the next column
  DIG_DOWN = 3, // break the floor and drop one (only when the voxel below that is known solid)
}

export interface ExcavationParams {
  /** Ticks to walk one block once the way is clear (~4.6 at walking speed). */
  moveTicks: number
  /** Ticks for a jump-up step. */
  jumpTicks: number
  /** Extra ticks charged for each cleared voxel that is next to water (flooding, slowed digging). */
  waterAdjacentPenalty: number
  /** Extra ticks for digging straight down: classic Minecraft deathtrap, allowed only with a known floor. */
  digDownPenalty: number
  /** Extra ticks for walking through an open voxel next to lava (spreading flow, knockback). */
  lavaAdjacentAirPenalty: number
  /** A window exit must cut the remaining distance to an out-of-window target by at least this many blocks. */
  minExitProgress: number
}

export const DEFAULT_EXCAVATION: ExcavationParams = {
  moveTicks: 5,
  jumpTicks: 6,
  waterAdjacentPenalty: 40,
  digDownPenalty: 20,
  lavaAdjacentAirPenalty: 400,
  minExitProgress: 2,
}

export interface DigStep {
  /** Feet position after the move (world coords). */
  x: number
  y: number
  z: number
  move: DigMove
  /** World coords of every non-air voxel that must be broken before the move, in dig order. */
  breaks: Array<{ x: number; y: number; z: number }>
  ticks: number
}

export interface Plan3D {
  ok: boolean
  /** The target is outside this 16^3 window and the plan ends on the window edge closest to it. */
  exit: boolean
  steps: DigStep[]
  ticks: number
  expanded: number
  micros: number
}

// module-local copies of imported flags for the hot path (see SyntheticLidar.ts)
const V_SOLID = VoxelFlag.SOLID
const V_LAVA_ADJ = VoxelFlag.LAVA_ADJACENT
const V_WATER_ADJ = VoxelFlag.WATER_ADJACENT
const V_FALLING = VoxelFlag.FALLING
const V_PROTECTED = VoxelFlag.PROTECTED
const AIR = AIR_TICKS

const HX = [1, -1, 0, 0]
const HZ = [0, 0, 1, -1]

/**
 * A* through the 16^3 voxel grid where edge weights are dig ticks. Nodes are
 * feet positions of a 1x2 body. The planner never clears a voxel that touches
 * lava (Infinity), never digs through someone's things, ice or infested stone
 * unless that block is the target, charges for gravel/sand that will fall
 * into the hole, and only digs straight down when it can see solid ground
 * under the drop.
 */
export class ExcavationAStar3D {
  readonly params: ExcavationParams
  private readonly heap = new MinHeap(4096)
  private readonly g = new Float64Array(4097)
  private readonly parent = new Int32Array(4097)
  private readonly parentMove = new Uint8Array(4096)
  private readonly stamp = new Uint32Array(4096)
  private readonly closed = new Uint32Array(4096)
  private gen = 0
  /** Local index of the target voxel (-1 outside the window): the one protected block it may dig. */
  private target = -1

  constructor(params: Partial<ExcavationParams> = {}) {
    this.params = { ...DEFAULT_EXCAVATION, ...params }
  }

  /**
   * Plan from the bot's feet to a target voxel. Success means the bot's body
   * occupies the target (feet or head), i.e. it has been mined out.
   *
   * Targets outside the 16^3 window are handled like the 2D wayfinder: every
   * voxel near the window boundary that gets at least minExitProgress closer
   * is an exit, priced by the admissible remaining-distance estimate, and the
   * plan (marked `exit`) ends there. The caller re-centres the grid and
   * plans again, so a staircase to y=-58 is a sequence of short windows.
   */
  plan(grid: VoxelGrid3D, from: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }): Plan3D {
    const t0 = performance.now()
    const gen = ++this.gen
    const start = grid.local(from.x, from.y, from.z)
    const goalA = grid.local(target.x, target.y, target.z) // target at feet
    const goalB = grid.local(target.x, target.y - 1, target.z) // target at head
    if (start < 0) return { ok: false, exit: false, steps: [], ticks: Infinity, expanded: 0, micros: 0 }
    this.target = goalA
    const exitMode = goalA < 0 && goalB < 0
    const SINK = 4096

    const p = this.params
    const minEdge = AIR + Math.min(p.moveTicks, p.jumpTicks)
    const tx = target.x - grid.originX
    const ty = target.y - grid.originY
    const tz = target.z - grid.originZ
    const h = (i: number): number => {
      const x = i & 15
      const z = (i >> 4) & 15
      const y = i >> 8
      const horiz = Math.abs(x - tx) + Math.abs(z - tz)
      const vert = Math.min(Math.abs(y - ty), Math.abs(y - (ty - 1)))
      return Math.max(horiz, vert) * minEdge
    }

    const minExitH = h(start) - p.minExitProgress * minEdge
    const heap = this.heap
    heap.clear()
    this.stamp[SINK] = 0
    this.g[start] = 0
    this.stamp[start] = gen
    this.parent[start] = -1
    heap.push(h(start), start)
    let expanded = 0
    let found = -1

    while (heap.size > 0) {
      const s = heap.pop()
      if (s === SINK) {
        found = this.parent[SINK]
        break
      }
      if (this.closed[s] === gen) continue
      this.closed[s] = gen
      expanded++
      if (s === goalA || s === goalB) {
        found = s
        break
      }
      const x = s & 15
      const z = (s >> 4) & 15
      const y = s >> 8
      const gs = this.g[s]
      if (exitMode && s !== start && (x <= 1 || x >= 14 || z <= 1 || z >= 14 || y <= 2 || y >= 13)) {
        const hs = h(s)
        if (hs <= minExitH && (this.stamp[SINK] !== gen || gs + hs < this.g[SINK])) {
          this.stamp[SINK] = gen
          this.g[SINK] = gs + hs
          this.parent[SINK] = s
          heap.push(gs + hs, SINK)
        }
      }

      for (let d = 0; d < 4; d++) {
        const nx = x + HX[d]
        const nz = z + HZ[d]
        // TUNNEL
        this.relax(grid, s, gs, nx, y, nz, DigMove.TUNNEL, [[nx, y, nz], [nx, y + 1, nz]], [nx, y - 1, nz], p.moveTicks, h)
        // ASCEND: our own headroom, then the next column one higher
        this.relax(grid, s, gs, nx, y + 1, nz, DigMove.ASCEND, [[x, y + 2, z], [nx, y + 2, nz], [nx, y + 1, nz]], [nx, y, nz], p.jumpTicks, h)
        // DESCEND: clear from the top so nothing is left hanging over our head
        this.relax(grid, s, gs, nx, y - 1, nz, DigMove.DESCEND, [[nx, y + 1, nz], [nx, y, nz], [nx, y - 1, nz]], [nx, y - 2, nz], p.moveTicks, h)
      }
      this.relax(grid, s, gs, x, y - 1, z, DigMove.DIG_DOWN, [[x, y - 1, z]], [x, y - 2, z], p.moveTicks + p.digDownPenalty, h)
    }

    if (found < 0) return { ok: false, exit: exitMode, steps: [], ticks: Infinity, expanded, micros: (performance.now() - t0) * 1000 }
    const steps: DigStep[] = []
    for (let s = found; s !== start; s = this.parent[s]) {
      const prev = this.parent[s]
      steps.push(this.describe(grid, prev, s, this.parentMove[s] as DigMove, this.g[s] - this.g[prev]))
    }
    steps.reverse()
    return { ok: true, exit: exitMode, steps, ticks: this.g[found], expanded, micros: (performance.now() - t0) * 1000 }
  }

  private relax(
    grid: VoxelGrid3D,
    s: number,
    gs: number,
    nx: number,
    ny: number,
    nz: number,
    move: DigMove,
    clear: number[][],
    floor: number[],
    baseTicks: number,
    h: (i: number) => number,
  ): void {
    if (!grid.inBounds(nx, ny, nz)) return
    const n = grid.idx(nx, ny, nz)
    if (this.closed[n] === this.gen) return
    // must land on something solid that we are not about to dig away
    if (!grid.inBounds(floor[0], floor[1], floor[2])) return
    const fi = grid.idx(floor[0], floor[1], floor[2])
    if (!(grid.flags[fi] & V_SOLID)) return
    let cost = baseTicks
    for (const [cx, cy, cz] of clear) {
      if (!grid.inBounds(cx, cy, cz)) return
      const ci = grid.idx(cx, cy, cz)
      const f = grid.flags[ci]
      if (f & V_PROTECTED && ci !== this.target) return
      if (f & V_LAVA_ADJ) {
        if (f & V_SOLID) return // never open a face onto lava
        cost += this.params.lavaAdjacentAirPenalty
      }
      cost += grid.ticks[ci]
      if (f & V_SOLID && f & V_WATER_ADJ) cost += this.params.waterAdjacentPenalty
      // a gravity block resting on what we clear will drop in and need digging again
      if (cy + 1 < 16) {
        const above = grid.idx(cx, cy + 1, cz)
        if (grid.flags[above] & V_FALLING && f & V_SOLID) cost += grid.ticks[above] + 10
      }
    }
    if (!Number.isFinite(cost)) return
    const ng = gs + cost
    if (this.stamp[n] === this.gen && ng >= this.g[n]) return
    this.stamp[n] = this.gen
    this.g[n] = ng
    this.parent[n] = s
    this.parentMove[n] = move
    this.heap.push(ng + h(n), n)
  }

  private describe(grid: VoxelGrid3D, from: number, to: number, move: DigMove, ticks: number): DigStep {
    const fx = from & 15
    const fz = (from >> 4) & 15
    const fy = from >> 8
    const tx = to & 15
    const tz = (to >> 4) & 15
    const ty = to >> 8
    let order: number[][]
    switch (move) {
      case DigMove.TUNNEL:
        order = [[tx, ty + 1, tz], [tx, ty, tz]]
        break
      case DigMove.ASCEND:
        order = [[fx, fy + 2, fz], [tx, ty + 1, tz], [tx, ty, tz]]
        break
      case DigMove.DESCEND:
        order = [[tx, ty + 2, tz], [tx, ty + 1, tz], [tx, ty, tz]]
        break
      default:
        order = [[tx, ty, tz]]
    }
    const breaks = order
      .filter(([x, y, z]) => grid.flags[grid.idx(x, y, z)] & V_SOLID || grid.ticks[grid.idx(x, y, z)] > AIR + 2)
      .map(([x, y, z]) => ({ x: x + grid.originX, y: y + grid.originY, z: z + grid.originZ }))
    return { x: tx + grid.originX, y: ty + grid.originY, z: tz + grid.originZ, move, breaks, ticks }
  }
}
