import { EconomicCostEvaluator, MoveBuffer, MoveKind } from './EconomicCostEvaluator.ts'
import { MinHeap } from './MinHeap.ts'
import { CellFlag, type SurfaceMap } from '../perception/SyntheticLidar.ts'

export type Goal2D =
  /** Reach exactly this cell. */
  | { kind: 'cell'; cell: number }
  /**
   * Head toward a world (x, z) that may lie outside the window. If it is
   * inside it becomes a cell goal; otherwise every perimeter
   * cell is an exit whose terminal cost is its straight-line distance to the
   * target, and A* picks the cheapest exit.
   */
  | { kind: 'toward'; x: number; z: number }
  /**
   * Stand within `radius` of a world (x, z) inside the window, with the feet
   * at y (give or take one): the ground next to a tree trunk rather than its
   * canopy, which is the only "surface" its own column has. Unreachable, the
   * path goes to the closest reachable cell at that height.
   */
  | { kind: 'around'; x: number; z: number; y: number; radius: number }

/** A perimeter exit must be at least this much closer to an out-of-window target than the start. */
export const MIN_EXIT_PROGRESS = 1

const F_LETHAL = CellFlag.LETHAL
const F_UNLOADED = CellFlag.UNLOADED

export interface PathStep {
  cell: number
  x: number
  z: number
  feetY: number
  kind: MoveKind
  /** Blocks placed on the edge that enters this step (pillar: 1, bridge: gap length). */
  blocks: number
}

export interface Plan2D {
  ok: boolean
  /** True when the goal was not reachable and this is the path to the closest reachable cell. */
  partial: boolean
  steps: PathStep[]
  cost: number
  blocksUsed: number
  expanded: number
  micros: number
  /** The path ends on the window perimeter (wayfinding should rescan and continue). */
  endsOnPerimeter: boolean
}

export interface Plan2DOptions {
  /** Placeable blocks in inventory. Capped at maxBlockBudget for the search state space. */
  blocks?: number
  /** Return the path to the closest reachable cell if the goal is unreachable (default true). */
  allowPartial?: boolean
}

/**
 * A* over the 2.5D surface map.
 *
 * Search state is (cell, blocks used). Without the block dimension a plan can
 * pick three bridges that each look affordable but together need more blocks
 * than the bot carries; with it, block spending is a hard constraint. The
 * budget is capped (default 32), so a plan never spends more than that inside
 * one 16x16 window; above the cap extra blocks are simply not considered.
 *
 * All buffers are typed arrays reused across calls with a generation stamp,
 * so steady-state planning allocates only the returned path.
 */
export class ElevationAStar2D {
  private readonly heap = new MinHeap(2048)
  private readonly moves = new MoveBuffer()
  private g = new Float64Array(0)
  private parent = new Int32Array(0)
  private parentKind = new Uint8Array(0)
  private parentBlocks = new Uint8Array(0)
  private stamp = new Uint32Array(0)
  private closed = new Uint32Array(0)
  private gen = 0

  constructor(
    readonly evaluator = new EconomicCostEvaluator(),
    readonly maxBlockBudget = 32,
  ) {}

  plan(map: SurfaceMap, start: number, goal: Goal2D, opts: Plan2DOptions = {}): Plan2D {
    const t0 = performance.now()
    const inventory = Math.max(0, opts.blocks ?? 0)
    const budget = Math.min(inventory, this.maxBlockBudget)
    const layers = budget + 1
    const cells = map.cells
    const states = cells * layers
    const SINK = states
    this.ensure(states + 1)
    const gen = ++this.gen
    const ev = this.evaluator
    ev.prepare(map, inventory)

    // resolve the goal into (target cell | cells around a spot | perimeter exits) + heuristic
    let goalCell = -1
    let tx = 0
    let tz = 0
    /** 'around' goals: 1 = a goal cell, 2 = at the right height (a fallback for a partial path). */
    let around: Uint8Array | null = null
    let reach = 0
    if (goal.kind === 'cell') {
      goalCell = goal.cell
      tx = map.cx(goal.cell)
      tz = map.cz(goal.cell)
    } else {
      tx = goal.x - map.originX - 0.5
      tz = goal.z - map.originZ - 0.5
      if (goal.kind === 'around') {
        around = new Uint8Array(cells)
        reach = goal.radius
        for (let c = 0; c < cells; c++) {
          if (!map.hasSurface(c) || map.flags[c] & (F_LETHAL | F_UNLOADED) || Math.abs(map.surfaceY[c] - goal.y) > 1) continue
          around[c] = Math.hypot(map.cx(c) - tx, map.cz(c) - tz) <= goal.radius ? 1 : 2
        }
      } else {
        // inside the window the target cell is the goal even if it is not standable (a tree trunk,
        // a block in a wall): partial search then returns the closest reachable cell
        goalCell = map.cellOfWorld(goal.x, goal.z)
      }
    }
    const exitMode = !around && goalCell < 0
    const dist = (cell: number): number => {
      const dx = Math.abs(map.cx(cell) - tx)
      const dz = Math.abs(map.cz(cell) - tz)
      // octile (admissible: min walk cost 1, diagonal sqrt2); straight-line in exit mode
      return exitMode ? Math.sqrt(dx * dx + dz * dz) : Math.max(dx, dz) + (Math.SQRT2 - 1) * Math.min(dx, dz)
    }
    // around a spot: every goal cell is within `reach` of it, and octile overstates a straight line by under 10%
    const h = around ? (cell: number) => Math.max(0, dist(cell) - reach * 1.1) : dist
    const isGoal = (cell: number) => (around ? around[cell] === 1 : !exitMode && cell === goalCell)
    const fallback = (cell: number) => !around || around[cell] !== 0

    const heap = this.heap
    heap.clear()
    const g = this.g
    const stamp = this.stamp
    const closed = this.closed
    const startState = start * layers
    g[startState] = 0
    stamp[startState] = gen
    this.parent[startState] = -1
    heap.push(h(start), startState)

    const minExitH = h(start) - MIN_EXIT_PROGRESS
    let expanded = 0
    let bestState = startState
    let bestH = fallback(start) ? dist(start) : Infinity
    let found = -1

    while (heap.size > 0) {
      const s = heap.pop()
      if (s === SINK) {
        found = SINK
        break
      }
      if (closed[s] === gen) continue
      closed[s] = gen
      expanded++
      const cell = (s / layers) | 0
      const used = s - cell * layers
      const gs = g[s]

      if (isGoal(cell)) {
        found = s
        break
      }
      const hc = h(cell)
      if (fallback(cell) && dist(cell) < bestH) {
        bestH = dist(cell)
        bestState = s
      }
      if (exitMode && map.isPerimeter(cell) && hc <= minExitH) {
        // virtual edge into the sink, priced by remaining straight-line distance. Exits must
        // get us at least MIN_EXIT_PROGRESS closer than where we started, otherwise windowed
        // planning against an unreachable target walks back and forth between window edges
        const f = gs + hc
        if (stamp[SINK] !== gen || f < g[SINK]) {
          stamp[SINK] = gen
          g[SINK] = f
          this.parent[SINK] = s
          heap.push(f, SINK)
        }
      }

      ev.expand(cell, budget - used, this.moves)
      const mv = this.moves
      for (let k = 0; k < mv.count; k++) {
        const nu = used + mv.blocks[k]
        if (nu > budget) continue
        const ns = mv.to[k] * layers + nu
        if (closed[ns] === gen) continue
        const ng = gs + mv.cost[k]
        if (stamp[ns] === gen && ng >= g[ns]) continue
        stamp[ns] = gen
        g[ns] = ng
        this.parent[ns] = s
        this.parentKind[ns] = mv.kind[k]
        this.parentBlocks[ns] = mv.blocks[k]
        heap.push(ng + h(mv.to[k]), ns)
      }
    }

    let partial = false
    let end = found
    if (found === SINK) end = this.parent[SINK]
    if (end < 0) {
      if (!(opts.allowPartial ?? true) || bestState === startState) {
        return { ok: false, partial: false, steps: [], cost: Infinity, blocksUsed: 0, expanded, micros: (performance.now() - t0) * 1000, endsOnPerimeter: false }
      }
      partial = true
      end = bestState
    }

    const steps: PathStep[] = []
    for (let s = end; s !== startState && s >= 0; s = this.parent[s]) {
      const cell = (s / layers) | 0
      steps.push({
        cell,
        x: map.worldX(cell),
        z: map.worldZ(cell),
        feetY: map.surfaceY[cell],
        kind: this.parentKind[s] as MoveKind,
        blocks: this.parentBlocks[s],
      })
    }
    steps.reverse()
    const lastCell = (end / layers) | 0
    return {
      ok: true,
      partial,
      steps,
      cost: g[end],
      blocksUsed: end - lastCell * layers,
      expanded,
      micros: (performance.now() - t0) * 1000,
      endsOnPerimeter: map.isPerimeter(lastCell),
    }
  }

  private ensure(n: number): void {
    if (this.g.length >= n) return
    this.g = new Float64Array(n)
    this.parent = new Int32Array(n)
    this.parentKind = new Uint8Array(n)
    this.parentBlocks = new Uint8Array(n)
    this.stamp = new Uint32Array(n)
    this.closed = new Uint32Array(n)
  }
}
