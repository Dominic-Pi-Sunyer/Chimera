import { MoveKind } from '../navigation/EconomicCostEvaluator.ts'
import type { PathStep } from '../navigation/ElevationAStar2D.ts'
import { MinHeap } from '../navigation/MinHeap.ts'
import { BlockClass, type BlockClassifier, LETHAL } from '../perception/BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'
import type { P3 } from './Aim.ts'

export interface Box {
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
}

export interface NavOptions {
  /** Highest scaffold pillar to build (blocks). */
  maxPillar: number
  /** May a scaffold block go in this cell (outside the build, or where it is air)? */
  scaffoldOk(x: number, y: number, z: number): boolean
  /** Do not stand here (a cell about to be built). */
  avoid?(x: number, y: number, z: number): boolean
}

interface Node {
  x: number
  y: number
  z: number
  cost: number
  prev: number
  move: MoveKind
  /** Scaffold blocks under this spot placed by the path so far (a pillar). */
  pillar: number
}

const CARD = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const
const COST = { walk: 1, stepUp: 1.5, drop: 1.3, pillar: 3 }
const MAX_DROP = 3

/**
 * Where the bot can stand around a build, and how to get there: a Dijkstra
 * over standing spots (feet cells) in a box, with walking, stepping up one,
 * dropping up to three, and pillaring straight up on scaffold. That is all a
 * builder needs to reach the top of a small house: walk round it on the
 * ground, and go up on a pillar for the roof.
 *
 * A spot on a pillar stands on scaffold the path itself puts down, so it is
 * standable without a real block under it; nothing else is assumed solid
 * that is not solid now.
 */
export class BuildNav {
  constructor(
    private readonly voxels: VoxelSource,
    private readonly classifier: BlockClassifier,
  ) {}

  /** A body fits here: both cells passable (not water, nothing lethal). */
  fits(x: number, y: number, z: number): boolean {
    return this.open(x, y, z) && this.open(x, y + 1, z)
  }

  /** Standing room with a real floor: solid (and not a fence) below, room for the body. */
  standable(x: number, y: number, z: number): boolean {
    const below = this.classifier.of(this.voxels.stateAt(x, y - 1, z))
    return (below & BlockClass.SOLID) !== 0 && (below & BlockClass.TALL) === 0 && (below & LETHAL) === 0 && this.fits(x, y, z)
  }

  private open(x: number, y: number, z: number): boolean {
    const s = this.voxels.stateAt(x, y, z)
    if (s < 0) return false
    const c = this.classifier.of(s)
    return (c & BlockClass.PASSABLE) !== 0 && (c & (LETHAL | BlockClass.WATER | BlockClass.DAMAGING)) === 0
  }

  explore(start: P3, box: Box, opts: NavOptions, maxNodes = 40_000): NavResult {
    const W = box.x1 - box.x0 + 1
    const H = box.y1 - box.y0 + 1
    const D = box.z1 - box.z0 + 1
    const key = (x: number, y: number, z: number) =>
      x < box.x0 || y < box.y0 || z < box.z0 || x > box.x1 || y > box.y1 || z > box.z1 ? -1 : ((y - box.y0) * D + (z - box.z0)) * W + (x - box.x0)
    const nodes = new Map<number, Node>()
    const done = new Set<number>()
    const heap = new MinHeap(1024)
    const sk = key(start.x, start.y, start.z)
    const result = new NavResult(nodes, key)
    if (sk < 0) return result
    nodes.set(sk, { x: start.x, y: start.y, z: start.z, cost: 0, prev: -1, move: MoveKind.WALK, pillar: 0 })
    heap.push(0, sk)
    const relax = (from: Node, fk: number, x: number, y: number, z: number, cost: number, move: MoveKind, pillar: number) => {
      const k = key(x, y, z)
      if (k < 0 || done.has(k)) return
      const c = from.cost + cost
      const old = nodes.get(k)
      if (old && old.cost <= c) return
      nodes.set(k, { x, y, z, cost: c, prev: fk, move, pillar })
      heap.push(c, k)
    }
    while (heap.size > 0 && done.size < maxNodes) {
      const k = heap.pop()
      if (done.has(k)) continue
      done.add(k)
      const n = nodes.get(k)!
      for (const [dx, dz] of CARD) {
        const x = n.x + dx
        const z = n.z + dz
        if (this.standable(x, n.y, z)) {
          relax(n, k, x, n.y, z, COST.walk, MoveKind.WALK, 0)
          continue
        }
        // step up one: room to jump here, a spot one higher there
        if (this.open(n.x, n.y + 2, n.z) && this.standable(x, n.y + 1, z)) {
          relax(n, k, x, n.y + 1, z, COST.stepUp, MoveKind.STEP_UP, 0)
          continue
        }
        // drop: move across at our height, then fall
        if (!this.fits(x, n.y, z)) continue
        for (let d = 1; d <= MAX_DROP; d++) {
          if (!this.open(x, n.y - d, z)) break
          if (this.standable(x, n.y - d, z)) {
            relax(n, k, x, n.y - d, z, COST.drop + 0.3 * d, MoveKind.DROP, 0)
            break
          }
        }
      }
      // pillar: jump and put a block where the feet were
      if (n.pillar < opts.maxPillar && this.open(n.x, n.y + 2, n.z) && opts.scaffoldOk(n.x, n.y, n.z)) {
        relax(n, k, n.x, n.y + 1, n.z, COST.pillar, MoveKind.PILLAR, n.pillar + 1)
      }
    }
    for (const kk of [...nodes.keys()]) if (!done.has(kk)) nodes.delete(kk)
    if (opts.avoid) for (const [kk, n] of nodes) if (opts.avoid(n.x, n.y, n.z)) result.blocked.add(kk)
    return result
  }
}

/** Reachable spots, cheapest path to each. */
export class NavResult {
  /** Spots that can be passed but not stood on to work (about to be built). */
  readonly blocked = new Set<number>()

  constructor(
    private readonly nodes: Map<number, Node>,
    private readonly keyOf: (x: number, y: number, z: number) => number,
  ) {}

  /** Every spot it may work from: position, path cost and the pillar under it. */
  *spots(): Generator<{ x: number; y: number; z: number; cost: number; pillar: number }> {
    for (const [k, n] of this.nodes) if (!this.blocked.has(k)) yield { x: n.x, y: n.y, z: n.z, cost: n.cost, pillar: n.pillar }
  }

  has(p: P3): boolean {
    const k = this.keyOf(p.x, p.y, p.z)
    return k >= 0 && this.nodes.has(k)
  }

  /** Steps for MovementController from the start to `p`, and the scaffold blocks those steps put down. */
  path(p: P3): { steps: PathStep[]; scaffold: P3[] } | null {
    let k = this.keyOf(p.x, p.y, p.z)
    if (k < 0 || !this.nodes.has(k)) return null
    const chain: Node[] = []
    while (k >= 0) {
      const n = this.nodes.get(k)!
      chain.push(n)
      k = n.prev
    }
    chain.reverse()
    const steps: PathStep[] = []
    const scaffold: P3[] = []
    for (let i = 1; i < chain.length; i++) {
      const n = chain[i]
      steps.push({ cell: -1, x: n.x, z: n.z, feetY: n.y, kind: n.move, blocks: n.move === MoveKind.PILLAR ? 1 : 0 })
      if (n.move === MoveKind.PILLAR) scaffold.push({ x: n.x, y: n.y - 1, z: n.z })
    }
    return { steps, scaffold }
  }
}
