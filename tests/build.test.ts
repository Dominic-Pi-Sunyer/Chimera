import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { blockName, BuildCommands } from '../src/build/BuildCommands.ts'
import type { BuildHands, SchematicFile } from '../src/build/BuildHands.ts'
import { cardinal, CellStatus, decodeSite, inFront, moved, type PaletteEntry, PaletteFlag, type Placement, Site, turned, turnedSize } from '../src/build/Site.ts'

/** A site description the way the mod's BuildSite.describe() sends it. */
function siteJson(p: Placement, schemSize: [number, number, number], palette: PaletteEntry[], cells: number[], status: number[], gen = 1): Record<string, unknown> {
  const size = turnedSize(schemSize, p.rotation)
  const n = size[0] * size[1] * size[2]
  const raw = Buffer.alloc(n * 2)
  cells.forEach((c, i) => raw.writeUInt16LE(c, i * 2))
  const st = Buffer.alloc(n)
  status.forEach((s, i) => (st[i] = s))
  return {
    file: p.file, format: 'Litematica', origin: p.origin, size, schemSize, rotation: p.rotation, mirror: p.mirror, gen, palette,
    cells: deflateSync(raw).toString('base64'), status: deflateSync(st).toString('base64'),
  }
}

const PALETTE: PaletteEntry[] = [
  { state: '', item: null, count: 0, flags: 0 },
  { state: 'minecraft:air', item: null, count: 0, flags: PaletteFlag.AIR },
  { state: 'minecraft:oak_planks', item: 'oak_planks', count: 1, flags: PaletteFlag.FULL },
  { state: 'minecraft:cobblestone', item: 'cobblestone', count: 1, flags: PaletteFlag.FULL },
  { state: 'minecraft:oak_slab[type=double,waterlogged=false]', item: 'oak_slab', count: 2, flags: PaletteFlag.FULL },
  { state: 'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false,powered=false]', item: 'oak_door', count: 0, flags: PaletteFlag.SECONDARY },
  { state: 'minecraft:water[level=0]', item: null, count: 0, flags: 0, skip: 'water' },
  { state: 'minecraft:lantern[hanging=true,waterlogged=false]', item: 'lantern', count: 1, flags: 0 },
]
//            planks planks planks planks cobble slab  door-top water lantern air(clear) air
const CELLS = [2, 2, 2, 2, 3, 4, 5, 6, 7, 1, 1]
const STATUS = [
  CellStatus.TODO, CellStatus.TODO, CellStatus.TODO, CellStatus.WRONG, CellStatus.DONE, CellStatus.TODO,
  CellStatus.WAIT, CellStatus.SKIP, CellStatus.TODO, CellStatus.CLEAR, CellStatus.DONE,
]
const SCHEM: [number, number, number] = [5, 6, 3]

describe('placement maths', () => {
  it('reads the facing from a mineflayer yaw', () => {
    expect(cardinal(0)).toEqual([0, -1]) // north
    expect(cardinal(Math.PI)).toEqual([0, 1]) // south
    expect(cardinal(-Math.PI / 2)).toEqual([1, 0]) // east
    expect(cardinal(Math.PI / 2)).toEqual([-1, 0]) // west
  })

  it('puts a new build in front of the player: near edge 2 blocks ahead, centred, at their feet', () => {
    const feet = { x: 8.5, y: 64, z: 8.5 }
    // 5 wide, 3 deep
    expect(inFront('h', SCHEM, feet, 0).origin).toEqual([6, 64, 4]) // north: z 4..6, x 6..10
    expect(inFront('h', SCHEM, feet, Math.PI).origin).toEqual([6, 64, 10]) // south: z 10..12
    expect(inFront('h', SCHEM, feet, -Math.PI / 2).origin).toEqual([10, 64, 7]) // east: x 10..14, z 7..9
    expect(inFront('h', SCHEM, feet, Math.PI / 2).origin).toEqual([2, 64, 7]) // west: x 2..6
  })

  it('turns about the middle of the footprint, and four turns come back to the start', () => {
    const start = inFront('h', SCHEM, { x: 8.5, y: 64, z: 8.5 }, 0) // x 6..10, z 4..6: centre (8, 5)
    const once = turned(start, SCHEM, 1)
    expect(once.rotation).toBe(1)
    expect(turnedSize(SCHEM, 1)).toEqual([3, 6, 5])
    expect(once.origin).toEqual([7, 64, 3]) // x 7..9, z 3..7: same centre
    expect(turned(once, SCHEM, -1)).toEqual(start)
    let p = start
    for (let i = 0; i < 4; i++) p = turned(p, SCHEM, 1)
    expect(p).toEqual(start)
    expect(moved(start, 1, -2, 3).origin).toEqual([7, 62, 7])
  })
})

describe('Site', () => {
  const placement: Placement = { file: 'hut.litematic', origin: [100, 64, -20], rotation: 0, mirror: false }
  const site = () => new Site(decodeSite(siteJson(placement, SCHEM, PALETTE, CELLS, STATUS)))

  it('maps cells to world positions and back', () => {
    const s = site()
    expect(s.pos(0)).toEqual({ x: 100, y: 64, z: -20 })
    expect(s.pos(7)).toEqual({ x: 102, y: 64, z: -19 }) // x = 7 % 5, z = floor(7 / 5) % 3
    expect(s.pos(5 * 3 + 1)).toEqual({ x: 101, y: 65, z: -20 })
    for (const i of [0, 7, 16, 89]) {
      const p = s.pos(i)
      expect(s.index(p.x, p.y, p.z)).toBe(i)
    }
    expect(s.index(99, 64, -20)).toBe(-1)
  })

  it('counts progress over real blocks only, and the items still needed', () => {
    const s = site()
    // blocks: 4 planks, cobble, slab, lantern; the door top, water and air do not count
    expect(s.progress()).toEqual({ done: 1, total: 7 })
    expect(Object.fromEntries(s.needed())).toEqual({ oak_planks: 4, oak_slab: 2, lantern: 1 })
    expect(Object.fromEntries(s.bill())).toEqual({ oak_planks: 4, cobblestone: 1, oak_slab: 2, lantern: 1 })
    expect(Object.fromEntries(s.skipped())).toEqual({ water: 1 })
    expect(s.lowestOpenLayer()).toBe(64)
  })

  it('applies status updates for its own placement only', () => {
    const s = site()
    s.applyStatus(2, [0, CellStatus.DONE])
    expect(s.status[0]).toBe(CellStatus.TODO)
    s.applyStatus(1, [0, CellStatus.DONE, 1, CellStatus.DONE])
    expect(s.progress().done).toBe(3)
  })
})

/** In-memory stand-in for the mod's build site handling. */
class FakeHands implements BuildHands {
  site: Site | null = null
  placed: Placement[] = []
  files: SchematicFile[] = [{ name: 'test_hut.litematic', bytes: 900 }, { name: 'tower_a.schem', bytes: 2000 }, { name: 'tower_b.schem', bytes: 2100 }]
  async listSchematics() {
    return { dir: '/game/schematics', files: this.files }
  }
  async loadSchematic(name: string) {
    return { file: name, format: 'Litematica', size: SCHEM, blocks: 7 }
  }
  async placeSite(p: Placement) {
    this.placed.push(p)
    this.site = new Site(decodeSite(siteJson(p, SCHEM, PALETTE, CELLS, STATUS, this.placed.length)))
    return this.site
  }
  async currentSite() {
    return this.site
  }
  async clearSite() {
    this.site = null
  }
  selection = { a: null, b: null }
  async markCorner() {}
  async clearSelection() {}
  async clearArea(): Promise<Site> {
    throw new Error('not here')
  }
  async fillArea(): Promise<Site> {
    throw new Error('not here')
  }
  async placeOptions() {
    return []
  }
  async placeCell() {}
  async clickCell() {}
}

function commands(opts: { have?: Record<string, number>; canGet?: (item: string) => boolean } = {}) {
  const hands = new FakeHands()
  const said: string[] = []
  const cmd = new BuildCommands({
    hands,
    me: () => ({ position: { x: 8.5, y: 64, z: 8.5 }, yaw: 0 }),
    have: (item) => opts.have?.[item] ?? 0,
    canGet: opts.canGet ?? ((item) => item !== 'lantern'),
    say: (l) => said.push(l),
  })
  return { hands, said, cmd }
}

describe('/chimera build', () => {
  it('only takes "build ..." orders', () => {
    expect(BuildCommands.matches('build test_hut')).toBe(true)
    expect(BuildCommands.matches('  Build')).toBe(true)
    expect(BuildCommands.matches('builder stuff')).toBe(false)
    expect(BuildCommands.matches('mine 3 iron and build')).toBe(false)
  })

  it('lists the schematics folder', async () => {
    const { cmd, hands } = commands()
    expect(await cmd.handle('build list')).toBe('Schematics (3): test_hut.litematic, tower_a.schem, tower_b.schem')
    hands.files = []
    expect(await cmd.handle('build list')).toMatch(/empty.*\/game\/schematics/)
  })

  it('shows a schematic in front of the player, with what it takes and who gets it', async () => {
    const { cmd, hands, said } = commands({ have: { oak_planks: 1 } })
    const reply = await cmd.handle('build hut')
    expect(hands.placed[0]).toEqual({ file: 'test_hut.litematic', origin: [6, 64, 4], rotation: 0, mirror: false })
    expect(reply).toMatch(/test_hut\.litematic \(Litematica\): 5 × 6 × 3, 1 of 7 blocks in place, at 6 64 4/)
    expect(reply).toContain('It takes 4 oak planks, 2 oak slabs, 1 lantern.')
    expect(reply).toContain('Still to get: 3 oak planks, 2 oak slabs, 1 lantern.')
    expect(reply).toContain('Skipping 1 (water).')
    expect(reply).toContain('2 blocks are in the way')
    expect(said.length).toBeGreaterThan(4) // every line goes to chat
  })

  it('turns, flips and moves the ghost', async () => {
    const { cmd, hands } = commands()
    await cmd.handle('build test_hut.litematic')
    await cmd.handle('build rotate')
    expect(hands.placed.at(-1)).toMatchObject({ rotation: 1, origin: [7, 64, 3] })
    await cmd.handle('build rotate left')
    expect(hands.placed.at(-1)).toMatchObject({ rotation: 0, origin: [6, 64, 4] })
    await cmd.handle('build flip')
    expect(hands.placed.at(-1)!.mirror).toBe(true)
    await cmd.handle('build move 1 -1 2')
    expect(hands.placed.at(-1)!.origin).toEqual([7, 63, 6])
    await cmd.handle('build up 3')
    expect(hands.placed.at(-1)!.origin).toEqual([7, 66, 6])
    await cmd.handle('build right 2') // facing north: right is east
    expect(hands.placed.at(-1)!.origin).toEqual([9, 66, 6])
    await cmd.handle('build back')
    expect(hands.placed.at(-1)!.origin).toEqual([9, 66, 7])
    await cmd.handle('build here')
    expect(hands.placed.at(-1)).toEqual({ file: 'test_hut.litematic', origin: [6, 64, 4], rotation: 0, mirror: true })
  })

  it('says what is wrong with a name, and needs a ghost before adjusting or starting', async () => {
    const { cmd } = commands()
    expect(await cmd.handle('build rotate')).toMatch(/No build shown yet/)
    expect(await cmd.handle('build go')).toMatch(/No build shown yet/)
    expect(await cmd.handle('build castle')).toMatch(/no schematic called castle\. You have: test_hut/)
    expect(await cmd.handle('build tower')).toBe('Which one? tower_a.schem, tower_b.schem')
    expect(await cmd.handle('build tower_b')).toMatch(/^tower_b\.schem/)
  })

  it('cancels: the ghost goes, nothing is torn down', async () => {
    const { cmd, hands } = commands()
    await cmd.handle('build hut')
    expect(await cmd.handle('build cancel')).toMatch(/Nothing was torn down/)
    expect(hands.site).toBeNull()
    expect(await cmd.handle('build cancel')).toMatch(/no build to cancel/)
  })
})

describe('/chimera fill and friends', () => {
  it('reads block names the way people type them', () => {
    const known = (n: string) => ['oak_planks', 'stone_bricks', 'glass', 'iron_block', 'oak_stairs', 'cobblestone'].includes(n)
    expect(blockName('oak_plank', known)).toBe('oak_planks')
    expect(blockName('Stone Brick', known)).toBe('stone_bricks')
    expect(blockName('minecraft:glass', known)).toBe('glass')
    expect(blockName('iron', known)).toBe('iron_block')
    expect(blockName('oak stair', known)).toBe('oak_stairs')
    expect(blockName('cobble stone', known)).toBe('cobblestone')
    expect(blockName('copper grate', known)).toBe('copper_grate') // not known here: the mod decides
  })

  it('takes fill, walls, box, floor, ceiling and replace, on the marked area', async () => {
    for (const t of ['fill stone', 'walls oak planks', 'box glass', 'hollow glass', 'floor dirt', 'ceiling glass', 'roof glass', 'replace dirt with stone']) {
      expect(BuildCommands.matches(t), t).toBe(true)
    }
    expect(BuildCommands.matches('fillet')).toBe(false)
    const { cmd } = commands()
    expect(await cmd.handle('fill stone')).toMatch(/^Mark the area first/)
    expect(await cmd.handle('fill cancel')).toBe('Not filling anything.')
  })
})
