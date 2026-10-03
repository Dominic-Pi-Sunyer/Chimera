import type { PathStep } from '../navigation/ElevationAStar2D.ts'
import { BlockClass, type BlockClassifier } from '../perception/BlockClassifier.ts'
import { hasLineOfSight } from '../perception/Raycast.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'
import { aimFrom, type CellOptions, eyeAt, faceNormal, type P3, type PlaceOption, REACH } from './Aim.ts'
import { type Box, BuildNav } from './BuildNav.ts'
import { CellStatus, PaletteFlag, type Site } from './Site.ts'

export interface PlaceStep {
  cell: number
  option: PlaceOption
}

/** One stretch of building from one spot. */
export interface Work {
  /** Where to stand (feet block), the steps there, and the scaffold those steps put down. */
  stand: P3
  steps: PathStep[]
  scaffold: P3[]
  /** Blocks to break first (top down), cells to place, cells to click (a door to open, a repeater's delay). */
  digs: P3[]
  places: PlaceStep[]
  clicks: number[]
}

export type Plan =
  | { kind: 'work'; work: Work }
  /** Ask the body how these cells can be placed, then plan again. */
  | { kind: 'options'; cells: number[] }
  /** Something it must not break is in the way. */
  | { kind: 'blocked'; reason: string }
  /** What is left needs items it does not have. */
  | { kind: 'waiting'; items: Map<string, number> }
  /** Work left, but nowhere to do it from (or nothing to place it against). */
  | { kind: 'stuck'; reason: string }
  | { kind: 'done' }

export interface PlannerContext {
  voxels: VoxelSource
  classifier: BlockClassifier
  /** How many of an item the inventory holds. */
  have(item: string): number
  /** Clearing an area: leave blocks it may not break where they are (and report them) instead of stopping. */
  skipForeign?: boolean
  /** Break anything in the way, player-made or not (still never bedrock, nor next to lava). */
  breakAll?: boolean
}

/** A cell that failed this often is given up on (and reported): failures of the block itself, and of spots tried for it. */
const MAX_FAILURES = 3
const MAX_SPOT_FAILURES = 10
/** Cells considered per plan, lowest first. */
const MAX_TARGETS = 48
/** Options asked for per request. */
const OPTIONS_BATCH = 32
/** How far around the site to look for spots to stand. */
const MARGIN = 5
const MAX_PILLAR = 6
/** Plans before a cell that had no way to be placed is asked about again. */
const RETRY_EMPTY = 3
const WORK_REACH = REACH - 0.2

/**
 * Natural ground and plants, the only things the builder may break that it
 * did not put there itself. Anything else in the way (someone's wall, a chest)
 * stops the build instead.
 */
const NATURAL = /^(dirt|grass_block|coarse_dirt|podzol|mycelium|rooted_dirt|mud|moss_block|sand|red_sand|gravel|clay|stone|deepslate|granite|diorite|andesite|tuff|calcite|netherrack|snow|snow_block|ice|short_grass|tall_grass|grass|fern|large_fern|dead_bush|bush|leaf_litter|moss_carpet|vine|sweet_berry_bush|.*_leaves|.*_ore|dandelion|poppy|blue_orchid|allium|azure_bluet|.*_tulip|oxeye_daisy|cornflower|lily_of_the_valley|sunflower|lilac|rose_bush|peony|pink_petals|wildflowers|brown_mushroom|red_mushroom|.*_sapling)$/

/**
 * Decides what to build next and where to stand to build it.
 *
 * Order: whatever is in the way first (top down, natural ground only), then
 * blocks bottom up, full blocks before the ones that hang on them (torches,
 * doors, lanterns), each only once something it can be placed against
 * exists. The mod says, per cell, which faces work and which look directions
 * give the right block (placeOptions); a spot to stand is chosen so that an
 * honest look at one of those faces, in reach and in plain view, falls inside
 * its mask. Spots come from BuildNav: on the ground around the build, on the
 * build itself, or on a scaffold pillar for the high parts.
 */
export class BuildPlanner {
  readonly nav: BuildNav
  private readonly options = new Map<number, PlaceOption[]>()
  /** Plan count when each cell's options came in (an empty answer is asked again later). */
  private readonly learnedAt = new Map<number, number>()
  private plans = 0
  private readonly stale = new Set<number>()
  private readonly failures = new Map<number, number>()
  private readonly spotFailures = new Map<number, number>()
  /** (cell, spot) pairs that did not work: the angle was off or something was in the way. */
  private readonly badSpot = new Set<string>()
  /** Blocks it put down as scaffold: never "in the way" until the end, then removed. */
  readonly scaffold = new Map<string, P3>()
  /** Blocks in the way it is leaving alone, by name (as of the last plan). */
  private left = new Map<string, number>()

  constructor(private readonly ctx: PlannerContext) {
    this.nav = new BuildNav(ctx.voxels, ctx.classifier)
  }

  /* ------------------------------ learning ------------------------------ */

  learn(cells: CellOptions[]): void {
    for (const c of cells) {
      this.options.set(c.cell, c.options)
      this.learnedAt.set(c.cell, this.plans)
      this.stale.delete(c.cell)
    }
  }

  /** Cells changed: their own options and their neighbours' are out of date. */
  touched(site: Site, cells: number[]): void {
    for (const i of cells) {
      this.stale.add(i)
      const p = site.pos(i)
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const j = site.index(p.x + dx, p.y + dy, p.z + dz)
        if (j >= 0) this.stale.add(j)
      }
    }
  }

  /**
   * A cell did not get placed from `spot`. An off angle or a blocked view is
   * the spot's fault: another spot is tried. Anything else is the block's.
   */
  failed(cell: number, reason: string, spot: P3): void {
    if (/angle|blocked|reach|face|occupied/.test(reason)) {
      this.badSpot.add(`${cell}@${key(spot)}`)
      this.spotFailures.set(cell, (this.spotFailures.get(cell) ?? 0) + 1)
    } else this.failures.set(cell, (this.failures.get(cell) ?? 0) + 1)
  }

  /** Cells given up on (left out and reported). */
  parked(): number[] {
    const out = new Set<number>()
    for (const [c, n] of this.failures) if (n >= MAX_FAILURES) out.add(c)
    for (const [c, n] of this.spotFailures) if (n >= MAX_SPOT_FAILURES) out.add(c)
    return [...out]
  }

  addScaffold(blocks: P3[]): void {
    for (const b of blocks) this.scaffold.set(key(b), b)
  }

  /** Scaffold still standing (anything since broken is forgotten). */
  scaffoldLeft(): P3[] {
    for (const [k, b] of this.scaffold) if ((this.ctx.classifier.of(this.ctx.voxels.stateAt(b.x, b.y, b.z)) & BlockClass.SOLID) === 0) this.scaffold.delete(k)
    return [...this.scaffold.values()]
  }

  /* ------------------------------ planning ------------------------------ */

  next(site: Site, me: P3): Plan {
    const { voxels, classifier } = this.ctx
    this.plans++
    this.left = new Map()
    const parked = new Set(this.parked())

    // 1. what is in the way, top down
    const digs: number[] = []
    for (let i = site.cells.length - 1; i >= 0; i--) {
      const s = site.status[i]
      if (s !== CellStatus.WRONG && s !== CellStatus.CLEAR) continue
      const p = site.pos(i)
      if (this.scaffold.has(key(p))) continue
      const state = voxels.stateAt(p.x, p.y, p.z)
      const name = classifier.nameOf(state)
      // never bedrock and the like; never open a hole onto lava
      if (classifier.of(state) & BlockClass.UNBREAKABLE || this.nextToLava(p)) {
        this.leave(name)
        continue
      }
      if (!this.ctx.breakAll && !this.mayBreak(name, p)) {
        if (this.ctx.skipForeign) {
          this.leave(name)
          continue
        }
        return { kind: 'blocked', reason: `a ${name.replace(/_/g, ' ')} at ${p.x} ${p.y} ${p.z} is in the way, and I only clear natural ground and plants. Move it, or move the build (/chimera build move ...).` }
      }
      if (!parked.has(i)) digs.push(i)
    }

    // 2. what to place: the lowest layer with work (and the one above), with items to hand
    const waiting = new Map<string, number>()
    let lowest = Infinity
    const todo: number[] = []
    for (let i = 0; i < site.cells.length; i++) {
      if (site.status[i] !== CellStatus.TODO || parked.has(i)) continue
      const e = site.entry(i)
      if (!e.item || e.flags & PaletteFlag.SECONDARY) continue
      if (this.ctx.have(e.item) <= 0) {
        waiting.set(e.item, (waiting.get(e.item) ?? 0) + Math.max(1, e.count))
        continue
      }
      todo.push(i)
      lowest = Math.min(lowest, site.pos(i).y)
    }
    const clicks: number[] = []
    for (let i = 0; i < site.cells.length; i++) if (site.status[i] === CellStatus.ADJUST && !parked.has(i)) clicks.push(i)
    // never asked, or asked when nothing worked (the bot was standing in the cell, say): ask (again)
    const unknown = (cells: number[]) => cells.filter((i) => !this.options.has(i) || (this.options.get(i)!.length === 0 && this.plans - (this.learnedAt.get(i) ?? 0) >= RETRY_EMPTY))
    // asked before something changed next to it: still a good guess (the body checks every click), refreshed when stuck
    const refresh = (cells: number[]) => cells.filter((i) => this.stale.has(i))
    // cells come in layer order, so this is the lowest layer with work and the one above it
    let candidates = todo.filter((i) => site.pos(i).y <= lowest + 1).slice(0, MAX_TARGETS)
    if (digs.length === 0 && unknown(candidates).length > 0) return { kind: 'options', cells: unknown(candidates).slice(0, OPTIONS_BATCH) }
    let ready = candidates.filter((i) => this.ready(site, i))
    if (digs.length === 0 && ready.length === 0 && refresh(candidates).length > 0) return { kind: 'options', cells: refresh(candidates).slice(0, OPTIONS_BATCH) }
    if (digs.length === 0 && ready.length === 0 && todo.length > candidates.length) {
      // nothing low can go in yet (a lantern waiting for its ceiling): look further up
      candidates = todo.slice(0, MAX_TARGETS * 2)
      const ask = [...unknown(candidates), ...refresh(candidates)]
      if (ask.length > 0) return { kind: 'options', cells: ask.slice(0, OPTIONS_BATCH) }
      ready = candidates.filter((i) => this.ready(site, i))
    }
    let targets: Target[]
    if (digs.length > 0) targets = digs.slice(0, MAX_TARGETS).map((i) => ({ kind: 'dig', cell: i, at: site.pos(i) }))
    else if (ready.length + clicks.length > 0) {
      targets = [
        ...ready.map((i): Target => ({ kind: 'place', cell: i, at: site.pos(i) })),
        ...clicks.map((i): Target => ({ kind: 'click', cell: i, at: site.pos(i) })),
      ]
    } else {
      const scaffold = this.scaffoldLeft()
      if (todo.length > 0) return { kind: 'stuck', reason: `nothing to place ${todo.length} block${todo.length === 1 ? '' : 's'} against yet` }
      if (waiting.size > 0) return { kind: 'waiting', items: waiting }
      if (scaffold.length > 0) targets = scaffold.map((b): Target => ({ kind: 'dig', cell: -1, at: b }))
      else return { kind: 'done' }
    }

    // 3. a spot to work from
    const box: Box = {
      x0: Math.min(site.ox - MARGIN, me.x), y0: Math.min(site.oy - 4, me.y), z0: Math.min(site.oz - MARGIN, me.z),
      x1: Math.max(site.ox + site.sx + MARGIN, me.x), y1: Math.max(site.oy + site.sy + 3, me.y), z1: Math.max(site.oz + site.sz + MARGIN, me.z),
    }
    const building = new Set(targets.filter((t) => t.kind === 'place').map((t) => t.cell))
    const nav = this.nav.explore(me, box, {
      maxPillar: MAX_PILLAR,
      scaffoldOk: (x, y, z) => {
        const i = site.index(x, y, z)
        return i < 0 || site.cells[i] === 0 || !!(site.entry(i).flags & PaletteFlag.AIR)
      },
      // never stand where a block is about to go, or on one about to be broken
      avoid: (x, y, z) => {
        for (const yy of [y, y + 1]) {
          const i = site.index(x, yy, z)
          if (i >= 0 && building.has(i)) return true
        }
        const below = site.index(x, y - 1, z)
        return below >= 0 && targets.some((t) => t.kind === 'dig' && t.cell === below)
      },
    })
    let best: { spot: P3 & { cost: number; pillar: number }; doable: Array<{ t: Target; option?: PlaceOption; robust: boolean }>; score: number } | null = null
    const tx0 = Math.min(...targets.map((t) => t.at.x)) - MARGIN
    const tx1 = Math.max(...targets.map((t) => t.at.x)) + MARGIN
    const tz0 = Math.min(...targets.map((t) => t.at.z)) - MARGIN
    const tz1 = Math.max(...targets.map((t) => t.at.z)) + MARGIN
    for (const spot of nav.spots()) {
      if (spot.x < tx0 || spot.x > tx1 || spot.z < tz0 || spot.z > tz1) continue
      const eye = eyeAt(spot)
      const doable: Array<{ t: Target; option?: PlaceOption; robust: boolean }> = []
      for (const t of targets) {
        const d = this.doable(t, spot, eye)
        if (d) doable.push({ t, ...d })
      }
      if (doable.length === 0) continue
      const inside = site.index(spot.x, Math.max(site.oy, Math.min(site.oy + site.sy - 1, spot.y)), spot.z) >= 0
      const score = doable.length * 10 + doable.filter((d) => d.robust).length - spot.cost - spot.pillar * 3 - (inside ? 4 : 0)
      if (!best || score > best.score) best = { spot, doable, score }
    }
    if (!best) return { kind: 'stuck', reason: `no spot to stand from which I can reach the next ${targets.length} block${targets.length === 1 ? '' : 's'}` }

    const path = nav.path(best.spot)!
    const stand = { x: best.spot.x, y: best.spot.y, z: best.spot.z }
    const work: Work = { stand, steps: path.steps, scaffold: path.scaffold, digs: [], places: [], clicks: [] }
    const doable = best.doable
    // top down for digging; for placing bottom up, full blocks first, and far before near (a placed block
    // in front would hide the faces behind it)
    const dist = (p: P3) => Math.hypot(p.x + 0.5 - (stand.x + 0.5), p.y - stand.y, p.z + 0.5 - (stand.z + 0.5))
    for (const d of doable.filter((d) => d.t.kind === 'dig').sort((a, b) => b.t.at.y - a.t.at.y)) work.digs.push(d.t.at)
    const full = (i: number) => (site.entry(i).flags & PaletteFlag.FULL ? 0 : 1)
    for (const d of doable.filter((d) => d.t.kind === 'place').sort((a, b) => a.t.at.y - b.t.at.y || full(a.t.cell) - full(b.t.cell) || dist(b.t.at) - dist(a.t.at))) {
      work.places.push({ cell: d.t.cell, option: d.option! })
    }
    for (const d of doable.filter((d) => d.t.kind === 'click')) work.clicks.push(d.t.cell)
    return { kind: 'work', work }
  }

  /** Can it be placed now: something to click against, and a block under anything that falls. */
  private ready(site: Site, i: number): boolean {
    const opts = this.options.get(i)
    if (!opts || !opts.some((o) => o.real)) return false
    if (site.entry(i).flags & PaletteFlag.GRAVITY) {
      const p = site.pos(i)
      if ((this.ctx.classifier.of(this.ctx.voxels.stateAt(p.x, p.y - 1, p.z)) & BlockClass.SOLID) === 0) return false
    }
    return true
  }

  /** From `spot`: in reach, in view, and (to place) an option whose honest look gives the right block. */
  private doable(t: Target, spot: P3, eye: P3): { option?: PlaceOption; robust: boolean } | null {
    const { voxels, classifier } = this.ctx
    const p = t.at
    // not into the cells the body is in, nor the block it stands on
    if (p.x === spot.x && p.z === spot.z && p.y >= spot.y - 1 && p.y <= spot.y + 1) return null
    if (t.cell >= 0 && this.badSpot.has(`${t.cell}@${key(spot)}`)) return null
    if (Math.hypot(p.x + 0.5 - eye.x, p.y + 0.5 - eye.y, p.z + 0.5 - eye.z) > WORK_REACH + 0.9) return null
    if (t.kind !== 'place') {
      const c = { x: p.x + 0.5, y: p.y + 0.5, z: p.z + 0.5 }
      if (Math.hypot(c.x - eye.x, c.y - eye.y, c.z - eye.z) > WORK_REACH) return null
      return hasLineOfSight(voxels, classifier, eye, c) ? { robust: true } : null
    }
    let pick: { option: PlaceOption; robust: boolean; distance: number } | null = null
    for (const o of this.options.get(t.cell) ?? []) {
      if (!o.real) continue
      const aim = aimFrom(eye, p, o, WORK_REACH)
      if (!aim) continue
      // aim a hair inside the target cell, so the cell itself (empty) is the end of the ray
      const [nx, ny, nz] = faceNormal(o.n)
      if (!hasLineOfSight(voxels, classifier, eye, { x: aim.hit.x + nx * 0.02, y: aim.hit.y + ny * 0.02, z: aim.hit.z + nz * 0.02 })) continue
      const better = !pick || (aim.robust && !pick.robust) || (aim.robust === pick.robust && (!!o.sneak < !!pick.option.sneak || aim.distance < pick.distance))
      if (better) pick = { option: o, robust: aim.robust, distance: aim.distance }
    }
    return pick ? { option: pick.option, robust: pick.robust } : null
  }

  /** Blocks in the way it left alone in the last plan (player-made, bedrock, next to lava), by name. */
  leftAlone(): Map<string, number> {
    return this.left
  }

  private leave(name: string): void {
    this.left.set(name, (this.left.get(name) ?? 0) + 1)
  }

  private nextToLava(p: P3): boolean {
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      if (this.ctx.classifier.of(this.ctx.voxels.stateAt(p.x + dx, p.y + dy, p.z + dz)) & BlockClass.LAVA) return true
    }
    return false
  }

  /** Natural ground and plants; a log only when it is part of a tree (leaves next to it). */
  private mayBreak(name: string, p: P3): boolean {
    if (NATURAL.test(name)) return true
    if (!/_(log|stem)$/.test(name)) return false
    for (let dx = -2; dx <= 2; dx++)
      for (let dy = -1; dy <= 3; dy++)
        for (let dz = -2; dz <= 2; dz++) if (this.ctx.classifier.nameOf(this.ctx.voxels.stateAt(p.x + dx, p.y + dy, p.z + dz)).endsWith('_leaves')) return true
    return false
  }
}

interface Target {
  kind: 'dig' | 'place' | 'click'
  /** Site cell (-1: a scaffold block outside the site). */
  cell: number
  at: P3
}

function key(p: P3): string {
  return `${p.x},${p.y},${p.z}`
}
