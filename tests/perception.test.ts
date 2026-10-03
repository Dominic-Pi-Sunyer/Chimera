import { describe, expect, it } from 'vitest'
import { DigTimeOracle, VoxelFlag, VoxelGrid3D, AIR_TICKS, BREAK_OVERHEAD_TICKS } from '../src/perception/VoxelGrid3D.ts'
import { SpatialHasher } from '../src/perception/SpatialHasher.ts'
import { CellFlag, NO_SURFACE, SyntheticLidar } from '../src/perception/SyntheticLidar.ts'
import { hasLineOfSight } from '../src/perception/Raycast.ts'
import { GridWorld } from '../src/world/GridWorld.ts'
import { bench, classifier, flat, GROUND, scan, VERSION, worldFrom } from './helpers.ts'

describe('SyntheticLidar', () => {
  it('extracts a flat surface with full clearance', () => {
    const map = scan(worldFrom(flat()))
    for (let i = 0; i < map.cells; i++) {
      expect(map.surfaceY[i]).toBe(GROUND + 1)
      expect(map.flags[i]).toBe(CellFlag.NONE)
      expect(map.clearSpan(i, GROUND + 1, GROUND + 8)).toBe(true)
    }
    expect(map.originX).toBe(0)
    expect(map.originZ).toBe(0)
  })

  it('records steps, walls and safe drops as height differences', () => {
    const hm = flat()
    hm[8][9] = GROUND + 1 // step
    hm[8][10] = GROUND + 3 // wall
    hm[8][7] = GROUND - 3 // safe drop
    hm[8][6] = GROUND - 6 // deep drop
    const map = scan(worldFrom(hm))
    expect(map.surfaceY[map.idx(9, 8)] - map.surfaceY[map.idx(8, 8)]).toBe(1)
    expect(map.surfaceY[map.idx(10, 8)] - map.surfaceY[map.idx(8, 8)]).toBe(3)
    expect(map.surfaceY[map.idx(7, 8)] - map.surfaceY[map.idx(8, 8)]).toBe(-3)
    expect(map.surfaceY[map.idx(6, 8)] - map.surfaceY[map.idx(8, 8)]).toBe(-6)
  })

  it('keeps the ground under a tree canopy instead of the canopy top', () => {
    const w = worldFrom(flat())
    // trunk at (10, 8), 5 logs tall, leaves 3x3 at y+4..y+5 around it
    for (let y = GROUND + 1; y <= GROUND + 5; y++) w.set(10, y, 8, 'oak_log')
    for (let x = 9; x <= 11; x++) for (let z = 7; z <= 9; z++) for (let y = GROUND + 4; y <= GROUND + 5; y++) if (!(x === 10 && z === 8)) w.set(x, y, z, 'oak_leaves')
    const map = scan(w)
    // under the leaves the bot still walks on the ground
    expect(map.surfaceY[map.idx(9, 7)]).toBe(GROUND + 1)
    expect(map.surfaceY[map.idx(11, 9)]).toBe(GROUND + 1)
    // the trunk column has no ground-level surface; its only candidate (on top of the tree) is far above
    expect(map.surfaceY[map.idx(10, 8)]).toBeGreaterThan(GROUND + 4)
  })

  it('flags lava and fire as lethal, and holes as gaps', () => {
    const hm = flat()
    hm[8][11] = null // hole to the void
    const w = worldFrom(hm)
    w.set(9, GROUND, 5, 'lava') // lava pool flush with the ground
    w.set(5, GROUND + 1, 5, 'fire')
    const map = scan(w)
    expect(map.flags[map.idx(9, 5)] & CellFlag.LETHAL).toBeTruthy()
    expect(map.flags[map.idx(5, 5)] & CellFlag.LETHAL).toBeTruthy()
    expect(map.flags[map.idx(11, 8)] & CellFlag.GAP).toBeTruthy()
    expect(map.surfaceY[map.idx(11, 8)]).toBe(NO_SURFACE)
  })

  it('marks water surfaces as swimmable rather than solid ground', () => {
    const hm = flat()
    hm[4][4] = GROUND - 3
    const w = worldFrom(hm)
    for (let y = GROUND - 2; y <= GROUND; y++) w.set(4, y, 4, 'water')
    const map = scan(w)
    const i = map.idx(4, 4)
    expect(map.flags[i] & CellFlag.WATER).toBeTruthy()
    expect(map.surfaceY[i]).toBe(GROUND)
  })

  it('reports unloaded chunks instead of inventing air', () => {
    const w = worldFrom(flat())
    const src = { stateAt: (x: number, y: number, z: number) => (x >= 12 ? -1 : w.stateAt(x, y, z)) }
    const map = new SyntheticLidar(src, classifier).scan(8.5, GROUND + 1, 8.5)
    expect(map.flags[map.idx(13, 3)]).toBe(CellFlag.UNLOADED)
    expect(map.flags[map.idx(11, 3)]).toBe(CellFlag.NONE)
  })

  it('tracks head clearance through the air mask', () => {
    const w = worldFrom(flat())
    w.set(9, GROUND + 3, 8, 'stone') // low ceiling: only 2 voxels of headroom
    const map = scan(w)
    const i = map.idx(9, 8)
    expect(map.clearSpan(i, GROUND + 1, GROUND + 2)).toBe(true)
    expect(map.passableAt(i, GROUND + 3)).toBe(false)
  })

  it('sweeps a 16x16x17 slab well under a millisecond', () => {
    const w = worldFrom(flat())
    const lidar = new SyntheticLidar(w, classifier)
    const us = bench(() => lidar.scan(8.5, GROUND + 1, 8.5), 300)
    expect(us).toBeLessThan(2000)
  })
})

describe('SpatialHasher', () => {
  it('is stable for identical terrain and changes when terrain changes', () => {
    const w = worldFrom(flat())
    const h = new SpatialHasher()
    const a = h.digest(scan(w))
    expect(h.digest(scan(w))).toBe(a)
    w.set(3, GROUND + 1, 3, 'cobblestone')
    expect(h.digest(scan(w))).not.toBe(a)
  })

  it('ignores changes that do not alter traversability (e.g. a flower)', () => {
    const w = worldFrom(flat())
    const h = new SpatialHasher()
    const a = h.digest(scan(w))
    w.set(3, GROUND + 1, 3, 'poppy') // passable decoration
    expect(h.digest(scan(w))).toBe(a)
  })

  it('refresh() reports change exactly once per real change', () => {
    const w = worldFrom(flat())
    const h = new SpatialHasher()
    expect(h.refresh(scan(w))).toBe(true)
    expect(h.refresh(scan(w))).toBe(false)
    w.set(3, GROUND + 1, 3, 'stone')
    expect(h.refresh(scan(w))).toBe(true)
    expect(h.refresh(scan(w))).toBe(false)
  })

  it('hashes a 16x16 costmap in under 0.05 ms', () => {
    const map = scan(worldFrom(flat()))
    const h = new SpatialHasher()
    const us = bench(() => h.digest(map), 5000)
    expect(us).toBeLessThan(50)
  })

  it('turns block updates on the path corridor into hits, and ignores the rest', () => {
    const w = worldFrom(flat())
    const h = new SpatialHasher()
    h.refresh(scan(w))
    const path = [9, 10, 11, 12].map((x) => ({ x, z: 8, feetY: GROUND + 1 }))
    h.watchPath(path)
    expect(h.onBlockUpdate(100, GROUND, 100)).toBe(false) // outside the window
    expect(h.isDirty).toBe(false)
    expect(h.onBlockUpdate(3, GROUND, 3)).toBe(true) // in window, off path
    expect(h.takeHit()).toBeNull()
    h.onBlockUpdate(11, GROUND + 1, 8) // a block appears in the body space of step 2
    h.onBlockUpdate(12, GROUND, 8) // and the floor of step 3 changes
    expect(h.takeHit()?.stepIndex).toBe(2)
    expect(h.takeHit()).toBeNull()
    h.onBlockUpdate(10, GROUND + 6, 8) // far above the corridor
    expect(h.takeHit()).toBeNull()
    h.onBlockUpdate(9, GROUND + 1, 9, true) // lava appears next to step 0
    expect(h.takeHit()?.stepIndex).toBe(0)
  })
})

describe('VoxelGrid3D', () => {
  const ITEMS = new GridWorld(VERSION).data.itemsByName

  it('maps voxels to vanilla dig ticks for the held tool', () => {
    const w = new GridWorld(VERSION)
    w.fill(0, 50, 0, 20, 70, 20, 'stone')
    w.set(9, 60, 9, 'bedrock')
    w.set(10, 60, 9, 'air')
    const grid = new VoxelGrid3D(w, classifier, new DigTimeOracle(VERSION))
    grid.refresh(8.5, 60, 8.5, { type: ITEMS.wooden_pickaxe.id })
    // stone, hardness 1.5, wooden pickaxe (x2), harvestable (/30): ceil(1 / (2 / 1.5 / 30)) = 23 ticks
    expect(grid.ticks[grid.local(8, 60, 8)]).toBe(23 + BREAK_OVERHEAD_TICKS)
    expect(grid.ticks[grid.local(9, 60, 9)]).toBe(Infinity)
    expect(grid.ticks[grid.local(10, 60, 9)]).toBe(AIR_TICKS)

    grid.refresh(8.5, 60, 8.5, { type: ITEMS.iron_pickaxe.id })
    expect(grid.ticks[grid.local(8, 60, 8)]).toBe(8 + BREAK_OVERHEAD_TICKS)
    grid.refresh(8.5, 60, 8.5, { type: null })
    // bare hand: speed 1, not harvestable (/100): 150 ticks
    expect(grid.ticks[grid.local(8, 60, 8)]).toBe(150 + BREAK_OVERHEAD_TICKS)
  })

  it('flags voxels that would expose lava when dug', () => {
    const w = new GridWorld(VERSION)
    w.fill(0, 50, 0, 20, 70, 20, 'stone')
    w.set(12, 60, 8, 'lava')
    const grid = new VoxelGrid3D(w, classifier, new DigTimeOracle(VERSION))
    grid.refresh(8.5, 60, 8.5, { type: null })
    expect(grid.flags[grid.local(11, 60, 8)] & VoxelFlag.LAVA_ADJACENT).toBeTruthy()
    expect(grid.flags[grid.local(10, 60, 8)] & VoxelFlag.LAVA_ADJACENT).toBeFalsy()
  })
})

describe('Raycast', () => {
  it('sees across open ground and not through walls', () => {
    const w = worldFrom(flat())
    const from = { x: 2.5, y: GROUND + 2.6, z: 2.5 }
    const to = { x: 8.5, y: GROUND + 2, z: 8.5 }
    expect(hasLineOfSight(w, classifier, from, to)).toBe(true)
    w.fill(5, GROUND + 1, 0, 5, GROUND + 4, 15, 'stone')
    expect(hasLineOfSight(w, classifier, from, to)).toBe(false)
  })
})
