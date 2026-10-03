import { CellFlag, type SurfaceMap } from '../perception/SyntheticLidar.ts'

export const enum MoveKind {
  WALK = 0,
  STEP_UP = 1,
  DROP = 2,
  PILLAR = 3,
  BRIDGE = 4,
  DIAGONAL = 5,
}

export const MOVE_NAMES = ['WALK', 'STEP_UP', 'DROP', 'PILLAR', 'BRIDGE', 'DIAGONAL'] as const

/**
 * Cost model, in "walk units": 1.0 = one block of flat walking (~4.6 ticks).
 *   C = T_traversal + alpha * N_blocks + P_risk
 */
export interface CostParams {
  walk: number // dY = 0
  stepUp: number // dY = +1
  drop: number // dY in [-3, -1]
  /** T_jump for a pillar step (jump, place under self, step onto the ledge). */
  jump: number
  /** T_sneak_place per bridged block. */
  sneakPlace: number
  /** alpha: value of one placeable block at comfortable stock levels. */
  alphaBlock: number
  /**
   * Blocks get pricier as stock runs low: alpha_eff = alpha * max(1, comfortStock / blocks)^scarcityExponent.
   * A bot with 3 cobblestone should walk around a gap it would happily bridge with 64.
   */
  comfortStock: number
  scarcityExponent: number
  /** Longest gap (in blocks) the planner will bridge. */
  maxBridge: number
  waterMultiplier: number
  damagingPenalty: number
  /** P_risk for standing next to lava/fire/void. */
  lethalAdjacentPenalty: number
  /** P_risk for walking along a drop of 4+ (knockback, misstep). */
  ledgePenalty: number
}

export const DEFAULT_COSTS: CostParams = {
  walk: 1.0,
  stepUp: 1.5,
  drop: 1.2,
  jump: 2.5,
  sneakPlace: 4.0,
  alphaBlock: 2.0,
  comfortStock: 16,
  scarcityExponent: 0.5,
  maxBridge: 4,
  waterMultiplier: 3,
  damagingPenalty: 25,
  lethalAdjacentPenalty: 4,
  ledgePenalty: 0.5,
}

/** Edge buffer filled by expand(): parallel arrays, reused across calls. */
export class MoveBuffer {
  readonly to = new Int32Array(16)
  readonly cost = new Float64Array(16)
  readonly blocks = new Int32Array(16)
  readonly kind = new Uint8Array(16)
  count = 0
  push(to: number, cost: number, blocks: number, kind: MoveKind): void {
    const n = this.count++
    this.to[n] = to
    this.cost[n] = cost
    this.blocks[n] = blocks
    this.kind[n] = kind
  }
}

// module-local copies of imported flags for the hot path (see SyntheticLidar.ts)
const F_LETHAL = CellFlag.LETHAL
const F_UNLOADED = CellFlag.UNLOADED
const F_WATER = CellFlag.WATER
const F_GAP = CellFlag.GAP
const F_DAMAGING = CellFlag.DAMAGING

const CARD_DX = [1, -1, 0, 0]
const CARD_DZ = [0, 0, 1, -1]
const DIAG_DX = [1, 1, -1, -1]
const DIAG_DZ = [1, -1, 1, -1]

/**
 * Turns a SurfaceMap into weighted edges, including the "economic" moves that
 * spend blocks: pillaring up a 2-high ledge and sneak-bridging a gap of up to
 * maxBridge blocks. A* then trades those against walking around, because both
 * show up as ordinary edges with a cost and a block count.
 */
export class EconomicCostEvaluator {
  readonly params: CostParams
  private risk: Float32Array = new Float32Array(0)
  private map: SurfaceMap | null = null
  private alphaEff = 0

  constructor(params: Partial<CostParams> = {}) {
    this.params = { ...DEFAULT_COSTS, ...params }
  }

  /** Bind a map and inventory level. Precomputes per-cell risk once so expand() stays branch-light. */
  prepare(map: SurfaceMap, blocksInInventory: number): void {
    const p = this.params
    this.map = map
    this.alphaEff = p.alphaBlock * Math.pow(Math.max(1, p.comfortStock / Math.max(1, blocksInInventory)), p.scarcityExponent)
    if (this.risk.length !== map.cells) this.risk = new Float32Array(map.cells)
    for (let i = 0; i < map.cells; i++) {
      const f = map.flags[i]
      let r = 0
      if (f & F_DAMAGING) r += p.damagingPenalty
      const y = map.surfaceY[i]
      const cx = map.cx(i)
      const cz = map.cz(i)
      let lethalNear = false
      let ledgeNear = false
      for (let d = 0; d < 4; d++) {
        const nx = cx + CARD_DX[d]
        const nz = cz + CARD_DZ[d]
        if (!map.inBounds(nx, nz)) continue
        const j = map.idx(nx, nz)
        const nf = map.flags[j]
        if (nf & F_LETHAL) lethalNear = true
        else if (nf & F_GAP || (map.hasSurface(j) && map.surfaceY[j] <= y - 4)) ledgeNear = true
      }
      if (lethalNear) r += p.lethalAdjacentPenalty
      if (ledgeNear) r += p.ledgePenalty
      this.risk[i] = r
    }
  }

  /** Effective alpha after scarcity scaling (exposed for logging/tests). */
  get alpha(): number {
    return this.alphaEff
  }

  /** Walkable destination: has a surface, not lethal, not unloaded. */
  private standable(j: number): boolean {
    const m = this.map!
    return m.hasSurface(j) && !(m.flags[j] & (F_LETHAL | F_UNLOADED))
  }

  private terrainMultiplier(j: number): number {
    return this.map!.flags[j] & F_WATER ? this.params.waterMultiplier : 1
  }

  /**
   * Fill `out` with every edge leaving cell `a` that needs at most
   * `blocksLeft` blocks. Edge cost already includes alpha * blocks and risk.
   */
  expand(a: number, blocksLeft: number, out: MoveBuffer): void {
    const m = this.map!
    const p = this.params
    out.count = 0
    const ya = m.surfaceY[a]
    const ax = m.cx(a)
    const az = m.cz(a)

    for (let d = 0; d < 4; d++) {
      const bx = ax + CARD_DX[d]
      const bz = az + CARD_DZ[d]
      if (!m.inBounds(bx, bz)) continue
      const b = m.idx(bx, bz)

      if (this.standable(b)) {
        const dy = m.surfaceY[b] - ya
        let base = -1
        let kind = MoveKind.WALK
        let blocks = 0
        if (dy === 0) {
          base = p.walk
        } else if (dy === 1) {
          if (m.passableAt(a, ya + 2)) {
            base = p.stepUp
            kind = MoveKind.STEP_UP
          }
        } else if (dy === 2) {
          // pillar: jump-place one block under ourselves, then step-jump onto the ledge
          if (blocksLeft >= 1 && m.clearSpan(a, ya + 2, ya + 3)) {
            base = p.jump + this.alphaEff
            kind = MoveKind.PILLAR
            blocks = 1
          }
        } else if (dy >= -3 && dy <= -1) {
          // the body crosses into column b at our height, then falls
          if (m.clearSpan(b, ya + dy, ya + 1)) {
            base = p.drop
            kind = MoveKind.DROP
          }
        }
        if (base >= 0) {
          out.push(b, base * this.terrainMultiplier(b) + this.risk[b], blocks, kind)
          continue
        }
      }

      // bridging: a run of 1..maxBridge gap cells, then a landing at or a safe drop below our level
      if (blocksLeft >= 1 && this.isGapAt(b, ya)) {
        for (let L = 2; L <= p.maxBridge + 1; L++) {
          const cx = ax + CARD_DX[d] * L
          const cz = az + CARD_DZ[d] * L
          if (!m.inBounds(cx, cz)) break
          const c = m.idx(cx, cz)
          if (this.isGapAt(c, ya)) continue
          const gap = L - 1
          if (gap > blocksLeft || !this.standable(c)) break
          const dy = m.surfaceY[c] - ya
          if (dy > 0 || dy < -3 || !m.clearSpan(c, ya + dy, ya + 1)) break
          const base = gap * (p.sneakPlace + this.alphaEff) + (dy === 0 ? p.walk : p.drop)
          out.push(c, base * this.terrainMultiplier(c) + this.risk[c], gap, MoveKind.BRIDGE)
          break
        }
      }
    }

    // flat diagonals only, and only when both orthogonal corners are flat and safe (no corner cutting)
    for (let d = 0; d < 4; d++) {
      const bx = ax + DIAG_DX[d]
      const bz = az + DIAG_DZ[d]
      if (!m.inBounds(bx, bz)) continue
      const b = m.idx(bx, bz)
      if (!this.standable(b) || m.surfaceY[b] !== ya || m.flags[b] & F_WATER) continue
      const o1 = m.idx(bx, az)
      const o2 = m.idx(ax, bz)
      if (!this.standable(o1) || !this.standable(o2) || m.surfaceY[o1] !== ya || m.surfaceY[o2] !== ya) continue
      out.push(b, p.walk * Math.SQRT2 + this.risk[b], 0, MoveKind.DIAGONAL)
    }
  }

  /**
   * Is column c a gap at bridge height ya? No floor within 3 below, but the
   * body voxels at ya and ya+1 are open and not lethal (bridging over lava is
   * fine as long as we stay above it).
   */
  private isGapAt(c: number, ya: number): boolean {
    const m = this.map!
    if (m.flags[c] & F_UNLOADED) return false
    const f = m.flags[c]
    const deep = !m.hasSurface(c) || m.surfaceY[c] <= ya - 4 || (f & F_LETHAL) !== 0
    // airMask only admits air/water, so this also rejects lava or fire in the body voxels;
    // lava at ya-1 is fine, the placed block simply replaces it
    return deep && m.clearSpan(c, ya, ya + 1)
  }
}
