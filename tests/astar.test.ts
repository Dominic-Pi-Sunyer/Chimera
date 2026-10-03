import { describe, expect, it } from 'vitest'
import { EconomicCostEvaluator, MoveKind } from '../src/navigation/EconomicCostEvaluator.ts'
import { ElevationAStar2D, type Plan2D } from '../src/navigation/ElevationAStar2D.ts'
import { DigMove, ExcavationAStar3D } from '../src/navigation/ExcavationAStar3D.ts'
import { DigTimeOracle, VoxelGrid3D } from '../src/perception/VoxelGrid3D.ts'
import { CellFlag } from '../src/perception/SyntheticLidar.ts'
import { GridWorld } from '../src/world/GridWorld.ts'
import { bench, classifier, flat, GROUND, scan, VERSION, worldFrom } from './helpers.ts'

const astar = new ElevationAStar2D()
const at = (x: number, z: number) => z * 16 + x
const kinds = (p: Plan2D) => p.steps.map((s) => s.kind)
const cells = (p: Plan2D) => p.steps.map((s) => [s.x, s.z])

describe('ElevationAStar2D', () => {
  it('walks straight and diagonally across flat ground', () => {
    const map = scan(worldFrom(flat()))
    const straight = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(straight.ok && !straight.partial).toBe(true)
    expect(straight.steps).toHaveLength(6)
    expect(straight.cost).toBeCloseTo(6)
    const diag = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(12, 12) })
    expect(kinds(diag).every((k) => k === MoveKind.DIAGONAL)).toBe(true)
    expect(diag.cost).toBeCloseTo(4 * Math.SQRT2)
  })

  it('takes a +1 step as a step-jump (cost 1.5)', () => {
    const hm = flat()
    for (let z = 0; z < 16; z++) for (let x = 11; x < 16; x++) hm[z][x] = GROUND + 1
    const p = astar.plan(scan(worldFrom(hm)), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(kinds(p).filter((k) => k === MoveKind.STEP_UP)).toHaveLength(1)
    expect(p.cost).toBeCloseTo(5 + 1.5)
  })

  it('refuses a step-jump under a low ceiling', () => {
    const hm = flat()
    for (let z = 0; z < 16; z++) for (let x = 11; x < 16; x++) hm[z][x] = GROUND + 1
    const w = worldFrom(hm)
    for (let z = 0; z < 16; z++) w.set(10, GROUND + 3, z, 'stone') // no headroom to jump from x=10
    const p = astar.plan(scan(w), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(p.partial).toBe(true)
  })

  it('detours around a +3 wall through the only opening', () => {
    const hm = flat()
    for (let z = 0; z <= 13; z++) hm[z][11] = GROUND + 3
    const p = astar.plan(scan(worldFrom(hm)), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(p.ok && !p.partial).toBe(true)
    const crossing = p.steps.find((s) => s.x === 11)!
    expect(crossing.z).toBeGreaterThanOrEqual(14)
  })

  it('pillars up a +2 ledge only when it has a block', () => {
    const hm = flat()
    for (let z = 0; z < 16; z++) hm[z][11] = GROUND + 2
    const map = scan(worldFrom(hm))
    const none = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 0 })
    expect(none.partial).toBe(true)
    const some = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 10 })
    expect(some.partial).toBe(false)
    expect(kinds(some)).toContain(MoveKind.PILLAR)
    expect(some.blocksUsed).toBe(1)
  })

  it('accepts drops of up to 3 and rejects 4', () => {
    const hm = flat()
    for (let z = 0; z < 16; z++) for (let x = 11; x < 16; x++) hm[z][x] = GROUND - 3
    const ok = astar.plan(scan(worldFrom(hm)), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(ok.partial).toBe(false)
    expect(kinds(ok)).toContain(MoveKind.DROP)
    for (let z = 0; z < 16; z++) for (let x = 11; x < 16; x++) hm[z][x] = GROUND - 4
    const deep = astar.plan(scan(worldFrom(hm)), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(deep.partial).toBe(true)
  })

  describe('bridging economics', () => {
    const trench = (openFrom: number | null) => {
      const hm = flat()
      for (let z = 0; z < 16; z++) {
        if (openFrom !== null && z >= openFrom) continue
        hm[z][10] = null
        hm[z][11] = null
      }
      return scan(worldFrom(hm))
    }

    it('bridges a 2-wide trench when there is no way around', () => {
      const map = trench(null)
      expect(map.flags[at(10, 8)] & CellFlag.GAP).toBeTruthy()
      const p = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 64 })
      expect(p.partial).toBe(false)
      const bridge = p.steps.find((s) => s.kind === MoveKind.BRIDGE)!
      expect(bridge.blocks).toBe(2)
      expect([bridge.x, bridge.z]).toEqual([12, 8])
      expect(p.blocksUsed).toBe(2)
    })

    it('cannot bridge with too few blocks', () => {
      const p = astar.plan(trench(null), at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 1 })
      expect(p.partial).toBe(true)
    })

    it('walks around when the detour is short', () => {
      const p = astar.plan(trench(9), at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 64 })
      expect(kinds(p)).not.toContain(MoveKind.BRIDGE)
      expect(p.blocksUsed).toBe(0)
    })

    it('prices blocks higher when stock is low', () => {
      const map = trench(null)
      const ev = new EconomicCostEvaluator()
      ev.prepare(map, 64)
      expect(ev.alpha).toBeCloseTo(2)
      ev.prepare(map, 4)
      expect(ev.alpha).toBeCloseTo(4) // 2 * sqrt(16 / 4)
    })

    it('enforces the block budget across the whole path, not per edge', () => {
      // two full-width 2-gap trenches: 4 blocks total. Each bridge alone is affordable with 3.
      const hm = flat()
      for (let z = 0; z < 16; z++) {
        hm[z][9] = null
        hm[z][10] = null
        hm[z][12] = null
        hm[z][13] = null
      }
      const map = scan(worldFrom(hm))
      const short = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(15, 8) }, { blocks: 3 })
      expect(short.partial).toBe(true)
      expect(short.blocksUsed).toBeLessThanOrEqual(3)
      const enough = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(15, 8) }, { blocks: 4 })
      expect(enough.partial).toBe(false)
      expect(enough.blocksUsed).toBe(4)
    })
  })

  it('never steps on lava and prefers not to brush past it', () => {
    const w = worldFrom(flat())
    for (let z = 6; z <= 10; z++) w.set(11, GROUND, z, 'lava')
    const map = scan(w)
    const p = astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(p.partial).toBe(false)
    for (const s of p.steps) expect(map.flags[s.cell] & CellFlag.LETHAL).toBe(0)
  })

  it('walks around cobwebs and berry bushes instead of into them', () => {
    const w = worldFrom(flat())
    for (let z = 5; z <= 11; z++) w.set(11, GROUND + 1, z, z % 2 ? 'cobweb' : 'sweet_berry_bush')
    const p = astar.plan(scan(w), at(8, 8), { kind: 'cell', cell: at(14, 8) })
    expect(p.ok && !p.partial).toBe(true)
    expect(p.steps.some((s) => s.x === 11 && s.z >= 5 && s.z <= 11)).toBe(false)
  })

  it('heads for the perimeter when the target is outside the window', () => {
    const map = scan(worldFrom(flat()))
    const p = astar.plan(map, at(8, 8), { kind: 'toward', x: 200, z: 8.5 })
    expect(p.endsOnPerimeter).toBe(true)
    expect(cells(p).at(-1)).toEqual([15, 8])
  })

  it('plans 256 cells in under 0.5 ms', () => {
    const hm = flat()
    for (let z = 0; z <= 13; z++) hm[z][11] = GROUND + 3
    for (let x = 2; x <= 8; x++) hm[3][x] = GROUND + 1
    const map = scan(worldFrom(hm))
    const open = scan(worldFrom(flat()))
    const usCorner = bench(() => astar.plan(open, at(0, 0), { kind: 'cell', cell: at(15, 15) }))
    const usWall = bench(() => astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) }))
    const usBudget = bench(() => astar.plan(map, at(8, 8), { kind: 'cell', cell: at(14, 8) }, { blocks: 64 }))
    expect(usCorner).toBeLessThan(500)
    expect(usWall).toBeLessThan(500)
    expect(usBudget).toBeLessThan(500)
  })
})

describe('ExcavationAStar3D', () => {
  const items = new GridWorld(VERSION).data.itemsByName
  const stoneWorld = () => {
    const w = new GridWorld(VERSION)
    w.fill(0, 50, 0, 16, 70, 16, 'stone')
    w.set(8, 60, 8, 'air').set(8, 61, 8, 'air') // the bot's pocket
    return w
  }
  const plan = (w: GridWorld, target: { x: number; y: number; z: number }) => {
    const grid = new VoxelGrid3D(w, classifier, new DigTimeOracle(VERSION))
    grid.refresh(8.5, 60, 8.5, { type: items.stone_pickaxe.id })
    return new ExcavationAStar3D().plan(grid, { x: 8, y: 60, z: 8 }, target)
  }

  it('tunnels straight to a target through solid stone', () => {
    const p = plan(stoneWorld(), { x: 12, y: 60, z: 8 })
    expect(p.ok).toBe(true)
    expect(p.steps.every((s) => s.move === DigMove.TUNNEL)).toBe(true)
    expect(p.steps).toHaveLength(4)
    // stone pickaxe: ceil(1 / (4 / 1.5 / 30)) = 12 ticks + 5 delay, two voxels per step, plus 5 walking
    expect(p.ticks).toBe(4 * (2 * 17 + 5))
    expect(p.steps.at(-1)!.breaks).toContainEqual({ x: 12, y: 60, z: 8 })
  })

  it('routes around a voxel that would open onto lava', () => {
    const w = stoneWorld()
    w.set(10, 62, 8, 'lava') // directly above the head voxel at x = 10
    const p = plan(w, { x: 12, y: 60, z: 8 })
    expect(p.ok).toBe(true)
    const broken = p.steps.flatMap((s) => s.breaks)
    expect(broken).not.toContainEqual({ x: 10, y: 61, z: 8 })
  })

  it('prefers a longer existing cave over digging', () => {
    const w = stoneWorld()
    // L-shaped open corridor: 8,8 -> 8,11 -> 12,11 -> 12,8 (target)
    for (let z = 8; z <= 11; z++) w.set(8, 60, z, 'air').set(8, 61, z, 'air')
    for (let x = 8; x <= 12; x++) w.set(x, 60, 11, 'air').set(x, 61, 11, 'air')
    for (let z = 9; z <= 11; z++) w.set(12, 60, z, 'air').set(12, 61, z, 'air')
    const p = plan(w, { x: 12, y: 60, z: 8 })
    expect(p.ok).toBe(true)
    expect(p.steps.flatMap((s) => s.breaks)).toEqual([{ x: 12, y: 61, z: 8 }, { x: 12, y: 60, z: 8 }])
  })

  it('tunnels around a chest, ice and infested stone instead of through them', () => {
    for (const block of ['chest', 'ice', 'infested_stone', 'oak_door']) {
      const w = stoneWorld()
      w.set(10, 60, 8, block).set(10, 61, 8, block)
      const p = plan(w, { x: 12, y: 60, z: 8 })
      expect(p.ok).toBe(true)
      const broken = p.steps.flatMap((s) => s.breaks)
      expect(broken, block).not.toContainEqual({ x: 10, y: 60, z: 8 })
      expect(broken, block).not.toContainEqual({ x: 10, y: 61, z: 8 })
    }
  })

  it('cuts through natural leaves, but goes around a hedge someone planted', () => {
    const leaves = new GridWorld(VERSION).data.blocksByName.oak_leaves
    // the default state is natural; minStateId + 1 is distance 1, persistent, not waterlogged
    for (const [state, natural] of [[leaves.defaultState, true], [leaves.minStateId + 1, false]] as const) {
      const w = stoneWorld()
      w.setState(10, 60, 8, state).setState(10, 61, 8, state)
      const broken = plan(w, { x: 12, y: 60, z: 8 }).steps.flatMap((s) => s.breaks)
      if (natural) expect(broken).toContainEqual({ x: 10, y: 60, z: 8 })
      else expect(broken).not.toContainEqual({ x: 10, y: 60, z: 8 })
    }
  })

  it('still digs a protected block when it is the target', () => {
    const w = stoneWorld()
    w.set(12, 60, 8, 'ice')
    const p = plan(w, { x: 12, y: 60, z: 8 })
    expect(p.ok).toBe(true)
    expect(p.steps.at(-1)!.breaks).toContainEqual({ x: 12, y: 60, z: 8 })
  })

  it('climbs with a staircase to a higher target', () => {
    const p = plan(stoneWorld(), { x: 11, y: 63, z: 8 })
    expect(p.ok).toBe(true)
    expect(p.steps.some((s) => s.move === DigMove.ASCEND)).toBe(true)
  })
})
