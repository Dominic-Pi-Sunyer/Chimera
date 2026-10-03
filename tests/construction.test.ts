import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Agent } from '../src/Agent.ts'
import { inMask, lookBin, mcLook } from '../src/build/Aim.ts'
import { BuildNav } from '../src/build/BuildNav.ts'
import { CellStatus } from '../src/build/Site.ts'
import { MoveKind } from '../src/navigation/EconomicCostEvaluator.ts'
import { BlockClassifier } from '../src/perception/BlockClassifier.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { type SimBlueprint, SimBuildHands } from '../src/sim/SimBuild.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

/** A 5 x 4 x 5 hut: cobblestone floor, plank walls with a doorway in the south wall, a plank roof. */
function hut(): SimBlueprint {
  const [sx, sy, sz] = [5, 4, 5]
  const cells: number[] = []
  for (let y = 0; y < sy; y++)
    for (let z = 0; z < sz; z++)
      for (let x = 0; x < sx; x++) {
        const edge = x === 0 || z === 0 || x === sx - 1 || z === sz - 1
        const door = x === 2 && z === sz - 1 && (y === 1 || y === 2)
        cells.push(y === 0 ? 2 : y === sy - 1 ? 3 : edge && !door ? 3 : 1)
      }
  return { file: 'hut.sim', size: [sx, sy, sz], palette: ['', 'air', 'cobblestone', 'oak_planks'], cells }
}

function builder(items: Array<[string, number]>, terrain?: (w: GridWorld) => void) {
  const w = new GridWorld()
  w.fill(-24, 55, -24, 40, 63, 40, 'stone')
  terrain?.(w)
  const sim = new SimBot(w, { x: 8.5, y: 64, z: 8.5 })
  for (const [name, n] of items) sim.give(name, n)
  const hands = new SimBuildHands(sim, w)
  const said: string[] = []
  const agent = new Agent(sim.asBody(), { voxels: w, orchestrator: true, sharedBody: true, build: hands, say: (m) => said.push(m) })
  agent.start()
  return { w, sim, hands, agent, said }
}

describe('aiming like the mod', () => {
  it('uses Minecraft look angles: yaw 0 south, 90 west, pitch down positive', () => {
    const eye = { x: 0, y: 0, z: 0 }
    expect(mcLook(eye, { x: 0, y: 0, z: 1 }).yaw).toBeCloseTo(0) // south
    expect(mcLook(eye, { x: -1, y: 0, z: 0 }).yaw).toBeCloseTo(90) // west
    expect(lookBin(mcLook(eye, { x: 0, y: 0, z: -1 }).yaw, 0)[0]).toBe(8) // north = 180
    expect(lookBin(mcLook(eye, { x: 1, y: 0, z: 0 }).yaw, 0)[0]).toBe(12) // east = 270 (-90)
    expect(mcLook(eye, { x: 0, y: -1, z: 1 }).pitch).toBeCloseTo(45)
    expect(lookBin(0, 89)[1]).toBe(6)
    expect(lookBin(0, -89)[1]).toBe(0)
  })

  it('reads masks, and calls a look robust only when its neighbours also work', () => {
    const southOnly = Array.from({ length: 7 }, () => 0b1000000000000011) // sectors 15, 0, 1
    expect(inMask(southOnly, 0, 3)).toBe(true)
    expect(inMask(southOnly, 0, 3, true)).toBe(true)
    expect(inMask(southOnly, 1, 3)).toBe(true)
    expect(inMask(southOnly, 1, 3, true)).toBe(false) // sector 2 is out
    expect(inMask(southOnly, 4, 3)).toBe(false)
  })
})

describe('getting around a build', () => {
  it('walks on the ground and pillars straight up where scaffold may go', () => {
    const w = new GridWorld()
    w.fill(0, 55, 0, 16, 63, 16, 'stone')
    const nav = new BuildNav(w, BlockClassifier.for(w.version))
    const r = nav.explore({ x: 8, y: 64, z: 8 }, { x0: 2, y0: 60, z0: 2, x1: 14, y1: 72, z1: 14 }, { maxPillar: 3, scaffoldOk: () => true })
    const up = r.path({ x: 10, y: 67, z: 8 })!
    expect(up.steps.map((s) => s.kind)).toEqual([MoveKind.WALK, MoveKind.WALK, MoveKind.PILLAR, MoveKind.PILLAR, MoveKind.PILLAR])
    expect(up.scaffold).toEqual([{ x: 10, y: 64, z: 8 }, { x: 10, y: 65, z: 8 }, { x: 10, y: 66, z: 8 }])
    expect(r.has({ x: 10, y: 68, z: 8 })).toBe(false) // higher than maxPillar
    const none = nav.explore({ x: 8, y: 64, z: 8 }, { x0: 2, y0: 60, z0: 2, x1: 14, y1: 72, z1: 14 }, { maxPillar: 3, scaffoldOk: () => false })
    expect(none.has({ x: 10, y: 65, z: 8 })).toBe(false)
  })
})

describe('building in the sim', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.3)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('builds a hut from the inventory: floor, walls, a roof off a scaffold pillar, scaffold gone after', async () => {
    const b = builder([['cobblestone', 25], ['oak_planks', 55], ['dirt', 16]])
    const site = b.hands.show(hut(), [12, 64, 6])
    const reply = await b.agent.orc!.instruct('build go')
    expect(reply).toMatch(/Building hut\.sim: 80 blocks to place\. I have everything/)
    await b.sim.runAsync(12000, () => b.agent.orc!.building === null)
    const said = b.said.join('\n')
    expect(said).toMatch(/Finished hut\.sim: 80 of 80 blocks in place/)
    expect(site.counts()[CellStatus.TODO]).toBe(0)
    expect(b.hands.placed).toHaveLength(80)
    // no scaffold left standing, and nothing placed outside the hut
    for (let x = 4; x <= 22; x++) for (let z = -2; z <= 16; z++) for (let y = 64; y <= 72; y++) if (site.index(x, y, z) < 0) expect(b.w.stateAt(x, y, z), `${x},${y},${z}`).toBe(0)
    expect(b.sim.health).toBe(20)
  }, 60_000)

  it('goes up a scaffold pillar for a wall too tall to reach, and takes the pillar down after', async () => {
    // 2 wide, 7 high: the top row is out of reach from the ground
    const wall: SimBlueprint = { file: 'wall.sim', size: [2, 7, 1], palette: ['', 'oak_planks'], cells: Array(14).fill(1) }
    const b = builder([['oak_planks', 14], ['dirt', 16]])
    const site = b.hands.show(wall, [12, 64, 8])
    await b.agent.orc!.instruct('build go')
    await b.sim.runAsync(8000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Finished wall\.sim: 14 of 14/)
    expect(site.counts()[CellStatus.TODO]).toBe(0)
    for (let x = 4; x <= 20; x++) for (let z = 0; z <= 16; z++) for (let y = 64; y <= 74; y++) if (site.index(x, y, z) < 0) expect(b.w.stateAt(x, y, z), `${x},${y},${z}`).toBe(0)
  }, 60_000)

  it('clears natural ground in the way, and stops for anything someone built', async () => {
    const dirt = builder([['cobblestone', 25], ['oak_planks', 55], ['dirt', 16]], (w) => {
      w.set(14, 65, 8, 'dirt') // a mound inside the hut
      w.set(12, 66, 6, 'stone') // where a wall plank goes
    })
    const site = dirt.hands.show(hut(), [12, 64, 6])
    expect(site.counts()[CellStatus.CLEAR]).toBe(1)
    expect(site.counts()[CellStatus.WRONG]).toBe(1)
    await dirt.agent.orc!.instruct('build go')
    await dirt.sim.runAsync(12000, () => dirt.agent.orc!.building === null)
    expect(dirt.said.join('\n')).toMatch(/Finished hut\.sim: 80 of 80/)
    expect(site.counts()[CellStatus.CLEAR] + site.counts()[CellStatus.WRONG]).toBe(0)

    const chest = builder([['cobblestone', 25], ['oak_planks', 55]], (w) => w.set(14, 65, 8, 'chest'))
    chest.hands.show(hut(), [12, 64, 6])
    await chest.agent.orc!.instruct('build go')
    await chest.sim.runAsync(400, () => chest.agent.orc!.building === null)
    expect(chest.said.join('\n')).toMatch(/Stopping the build: a chest at 14 65 8 is in the way/)
    expect(chest.hands.placed).toHaveLength(0)
  }, 60_000)

  it('fights off a zombie that turns up mid-build, then finishes', async () => {
    const b = builder([['cobblestone', 25], ['oak_planks', 55], ['dirt', 16], ['iron_sword', 1]])
    const site = b.hands.show(hut(), [12, 64, 6])
    const modes: string[] = []
    b.agent.bb.bus.on('MODE_CHANGED', (e) => modes.push(e.to))
    await b.agent.orc!.instruct('build go')
    let zombie: ReturnType<SimBot['spawnMob']> | null = null
    await b.sim.runAsync(15000, () => {
      // the sim's zombie walks straight at the bot, so it turns up beside it while it works outside on the floor
      if (!zombie && b.hands.placed.length >= 8) zombie = b.sim.spawnMob('zombie', b.sim.entity.position.x - 3, 64, b.sim.entity.position.z)
      return b.agent.orc!.building === null
    })
    expect(zombie!.isValid).toBe(false)
    // it fought, and went back to building afterwards
    expect(modes.indexOf('COMBAT')).toBeGreaterThan(0)
    expect(modes.lastIndexOf('CONSTRUCTION')).toBeGreaterThan(modes.indexOf('COMBAT'))
    expect(b.said.join('\n')).toMatch(/Finished hut\.sim: 80 of 80/)
    expect(site.counts()[CellStatus.TODO]).toBe(0)
  }, 60_000)

  it('builds what it has blocks for, says what is missing, and finishes once given them', async () => {
    const b = builder([['cobblestone', 25], ['oak_planks', 20], ['dirt', 16]])
    const site = b.hands.show(hut(), [12, 64, 6])
    expect(await b.agent.orc!.instruct('build go')).toMatch(/short of 35 oak planks/)
    await b.sim.runAsync(8000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Still needed: 35 oak planks/)
    expect(site.progress().done).toBe(45)
    b.sim.give('oak_planks', 35)
    await b.agent.orc!.instruct('build go')
    await b.sim.runAsync(8000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Finished hut\.sim: 80 of 80/)
  }, 60_000)

  it('digs out a hill marked with the stick, tools and all', async () => {
    const b = builder([['iron_pickaxe', 1], ['iron_shovel', 1], ['dirt', 16]], (w) => {
      w.fill(12, 64, 6, 16, 66, 10, 'dirt')
      w.fill(13, 64, 7, 15, 65, 9, 'stone')
      w.set(14, 67, 8, 'short_grass')
    })
    expect(await b.agent.orc!.instruct('clear')).toMatch(/Mark the area first/)
    await b.hands.markCorner(1, { x: 12, y: 64, z: 6 })
    await b.hands.markCorner(2, { x: 16, y: 67, z: 10 })
    expect(await b.agent.orc!.instruct('selection')).toBe('Selected 12 64 6 to 16 67 10: 5 × 4 × 5 (100 blocks).')
    const reply = await b.agent.orc!.instruct('clear')
    expect(reply).toMatch(/Clearing 5 × 4 × 5: 76 blocks to dig out, natural ground and plants/)
    await b.sim.runAsync(20000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Cleared the area: dug out 76 blocks\./)
    for (let x = 12; x <= 16; x++) for (let y = 64; y <= 67; y++) for (let z = 6; z <= 10; z++) expect(b.w.stateAt(x, y, z), `${x},${y},${z}`).toBe(0)
    // the ground under it is untouched
    for (let x = 12; x <= 16; x++) for (let z = 6; z <= 10; z++) expect(b.w.stateAt(x, 63, z)).not.toBe(0)
  }, 60_000)

  it('pillars up to clear a tall tower even when changing items is slow, holding the block before each jump', async () => {
    const b = builder([['iron_shovel', 1], ['dirt', 16]], (w) => w.fill(12, 64, 8, 12, 72, 8, 'dirt'))
    b.sim.equipTicks = 6 // like swapping a block in from the main inventory on the mod body
    const failures: string[] = []
    b.agent.bb.bus.on('TASK_COMPLETE', (e) => {
      if (e.mode === 'CONSTRUCTION' && e.reason === 'FAILED') failures.push(String(e.detail?.error))
    })
    await b.hands.markCorner(1, { x: 12, y: 64, z: 8 })
    await b.hands.markCorner(2, { x: 12, y: 72, z: 8 })
    await b.agent.orc!.instruct('clear')
    await b.sim.runAsync(20000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Cleared the area: dug out 9 blocks\./)
    for (let y = 64; y <= 72; y++) expect(b.w.stateAt(12, y, 8), `y ${y}`).toBe(0)
    expect(failures).toEqual([])
  }, 60_000)

  it('fills a marked area from the inventory: replace, fill and walls', async () => {
    const b = builder([['oak_planks', 64], ['cobblestone', 16], ['iron_shovel', 1]], (w) => w.set(13, 64, 7, 'dirt').set(15, 64, 9, 'dirt'))
    await b.hands.markCorner(1, { x: 12, y: 64, z: 6 })
    await b.hands.markCorner(2, { x: 16, y: 64, z: 10 })
    expect(await b.agent.orc!.instruct('replace dirt with cobble stone')).toMatch(/^Replacing dirt with cobblestone: 5 × 1 × 5, 2 blocks to place\.\nI have 16\./)
    await b.sim.runAsync(4000, () => b.agent.orc!.building === null)
    expect([b.w.stateAt(13, 64, 7), b.w.stateAt(15, 64, 9)]).toEqual([b.w.state('cobblestone'), b.w.state('cobblestone')])
    // the floor: planks everywhere else, the cobblestone (someone's, as far as it can tell) left alone
    b.said.length = 0
    expect(await b.agent.orc!.instruct('fill oak plank')).toMatch(/^Fill of oak planks: 5 × 1 × 5, 25 blocks to place\./)
    await b.sim.runAsync(8000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Finished fill of oak planks: 23 of 25 blocks in place\. Left alone: 2 cobblestone \(placed by someone, or next to lava\)\./)
    for (let x = 12; x <= 16; x++) for (let z = 6; z <= 10; z++) expect(b.w.stateAt(x, 64, z)).not.toBe(0)
    // walls one higher: the edge of the box only
    await b.hands.markCorner(1, { x: 12, y: 65, z: 6 })
    await b.hands.markCorner(2, { x: 14, y: 65, z: 8 })
    expect(await b.agent.orc!.instruct('walls oak planks')).toMatch(/^Walls of oak planks: 3 × 1 × 3, 8 blocks to place\./)
    await b.sim.runAsync(8000, () => b.agent.orc!.building === null)
    expect(b.w.stateAt(13, 65, 7)).toBe(0)
    for (const [x, z] of [[12, 6], [13, 6], [14, 6], [12, 7], [14, 7], [12, 8], [13, 8], [14, 8]]) expect(b.w.stateAt(x, 65, z), `${x},${z}`).toBe(b.w.state('oak_planks'))
  }, 60_000)

  it("leaves someone's things alone unless told to clear all", async () => {
    const b = builder([['iron_pickaxe', 1], ['iron_shovel', 1], ['dirt', 16]], (w) => {
      w.fill(12, 64, 6, 14, 65, 8, 'dirt')
      w.set(13, 66, 7, 'chest')
      w.set(12, 66, 6, 'oak_planks')
    })
    await b.hands.markCorner(1, { x: 12, y: 64, z: 6 })
    await b.hands.markCorner(2, { x: 14, y: 66, z: 8 })
    await b.agent.orc!.instruct('clear')
    await b.sim.runAsync(20000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Cleared the area: dug out 18 blocks\. Left alone: 1 chest, 1 oak planks/)
    expect(b.w.stateAt(13, 66, 7)).not.toBe(0)
    b.said.length = 0
    await b.agent.orc!.instruct('clear all')
    await b.sim.runAsync(20000, () => b.agent.orc!.building === null)
    expect(b.said.join('\n')).toMatch(/Cleared the area: dug out 2 blocks\.$/m)
    expect(b.w.stateAt(13, 66, 7)).toBe(0)
  }, 60_000)
})
