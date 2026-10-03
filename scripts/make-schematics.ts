// Writes a small test hut as schematic files in every format the mod reads:
//   tsx scripts/make-schematics.ts [dir]     (default: mod/run/schematics, the dev client's folder)
// The hut exercises what placement has to get right: log axes, stair facing,
// top and bottom slabs, a two-high door, glass panes, a wall torch and a
// hanging lantern. pnpm check:schematic <files> should print the same
// materials for every one of them (the pre-1.13 file has glowstone for the lantern).
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import nbt from 'prismarine-nbt'

const SX = 5
const SY = 6
const SZ = 5

/** The hut, cell by cell: block state strings ("minecraft:air" for air). */
function hut(): string[] {
  const cells: string[] = new Array(SX * SY * SZ).fill('minecraft:air')
  const set = (x: number, y: number, z: number, s: string) => (cells[(y * SZ + z) * SX + x] = s.includes(':') ? s : `minecraft:${s}`)
  const edge = (x: number, z: number) => x === 0 || z === 0 || x === SX - 1 || z === SZ - 1
  const corner = (x: number, z: number) => (x === 0 || x === SX - 1) && (z === 0 || z === SZ - 1)
  for (let x = 0; x < SX; x++)
    for (let z = 0; z < SZ; z++) {
      set(x, 0, z, 'cobblestone')
      if (!edge(x, z)) continue
      for (let y = 1; y <= 3; y++) set(x, y, z, corner(x, z) ? 'oak_log[axis=y]' : 'oak_planks')
    }
  // door in the south wall, a log lintel over it, a window east and west
  set(2, 1, 4, 'oak_door[facing=north,half=lower,hinge=left,open=false,powered=false]')
  set(2, 2, 4, 'oak_door[facing=north,half=upper,hinge=left,open=false,powered=false]')
  for (let x = 1; x <= 3; x++) set(x, 3, 4, 'oak_log[axis=x]')
  set(0, 2, 2, 'glass_pane[east=false,north=true,south=true,waterlogged=false,west=false]')
  set(4, 2, 2, 'glass_pane[east=false,north=true,south=true,waterlogged=false,west=false]')
  // a torch on the inside of the north wall, a lantern hanging from the ceiling
  set(2, 2, 1, 'wall_torch[facing=south]')
  set(2, 3, 2, 'lantern[hanging=true,waterlogged=false]')
  // roof: stairs around the edge rising inward, planks inside with one top slab, bottom slabs on top
  for (let x = 0; x < SX; x++)
    for (let z = 0; z < SZ; z++) {
      if (z === 0) set(x, 4, z, 'oak_stairs[facing=south,half=bottom,shape=straight,waterlogged=false]')
      else if (z === SZ - 1) set(x, 4, z, 'oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]')
      else if (x === 0) set(x, 4, z, 'oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]')
      else if (x === SX - 1) set(x, 4, z, 'oak_stairs[facing=west,half=bottom,shape=straight,waterlogged=false]')
      else set(x, 4, z, x === 1 && z === 1 ? 'oak_slab[type=top,waterlogged=false]' : 'oak_planks')
      if (x >= 1 && x <= 3 && z >= 1 && z <= 3) set(x, 5, z, 'oak_slab[type=bottom,waterlogged=false]')
    }
  return cells
}

/** The same hut as pre-1.13 numeric ids and data values. */
const LEGACY: Record<string, [number, number]> = {
  'minecraft:air': [0, 0],
  'minecraft:cobblestone': [4, 0],
  'minecraft:oak_planks': [5, 0],
  'minecraft:oak_log[axis=y]': [17, 0],
  'minecraft:oak_log[axis=x]': [17, 4],
  'minecraft:oak_door[facing=north,half=lower,hinge=left,open=false,powered=false]': [64, 3],
  'minecraft:oak_door[facing=north,half=upper,hinge=left,open=false,powered=false]': [64, 8],
  'minecraft:glass_pane[east=false,north=true,south=true,waterlogged=false,west=false]': [102, 0],
  'minecraft:wall_torch[facing=south]': [50, 3],
  'minecraft:lantern[hanging=true,waterlogged=false]': [89, 0], // no lanterns before 1.14: glowstone
  'minecraft:oak_stairs[facing=south,half=bottom,shape=straight,waterlogged=false]': [53, 2],
  'minecraft:oak_stairs[facing=north,half=bottom,shape=straight,waterlogged=false]': [53, 3],
  'minecraft:oak_stairs[facing=east,half=bottom,shape=straight,waterlogged=false]': [53, 0],
  'minecraft:oak_stairs[facing=west,half=bottom,shape=straight,waterlogged=false]': [53, 1],
  'minecraft:oak_slab[type=top,waterlogged=false]': [126, 8],
  'minecraft:oak_slab[type=bottom,waterlogged=false]': [126, 0],
}

/* ------------------------------ NBT helpers ------------------------------ */

type Tag = { type: string; value: unknown }
const int = (value: number): Tag => ({ type: 'int', value })
const short = (value: number): Tag => ({ type: 'short', value })
const str = (value: string): Tag => ({ type: 'string', value })
const comp = (value: Record<string, Tag>): Tag => ({ type: 'compound', value })
const emptyList = (): Tag => ({ type: 'list', value: { type: 'end', value: [] } })
const compList = (items: Array<Record<string, Tag>>): Tag => ({ type: 'list', value: { type: 'compound', value: items } })
const bytes = (b: number[]): Tag => ({ type: 'byteArray', value: b.map((v) => (v > 127 ? v - 256 : v)) })
const longs = (v: bigint[]): Tag => ({ type: 'longArray', value: v.map((x) => [Number(BigInt.asIntN(32, x >> 32n)), Number(BigInt.asIntN(32, x))]) })

function write(dir: string, file: string, root: Record<string, Tag>, rootName = ''): void {
  const raw = nbt.writeUncompressed({ type: 'compound', name: rootName, value: root } as never, 'big')
  writeFileSync(join(dir, file), gzipSync(raw))
  console.log(`wrote ${join(dir, file)}`)
}

/** {Name, Properties} from "minecraft:x[a=b]". */
function stateTag(s: string): Record<string, Tag> {
  const open = s.indexOf('[')
  const out: Record<string, Tag> = { Name: str(open < 0 ? s : s.slice(0, open)) }
  if (open >= 0) out.Properties = comp(Object.fromEntries(s.slice(open + 1, -1).split(',').map((kv) => kv.split('=')).map(([k, v]) => [k, str(v)])))
  return out
}

function palette(cells: string[]): { states: string[]; index: number[] } {
  const states = ['minecraft:air']
  const index = cells.map((s) => {
    let i = states.indexOf(s)
    if (i < 0) i = states.push(s) - 1
    return i
  })
  return { states, index }
}

function varints(values: number[]): number[] {
  const out: number[] = []
  for (let v of values) {
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(v)
  }
  return out
}

/** Litematica's bit array: fixed-width entries back to back, straddling longs. */
function bitArray(values: number[], bits: number): bigint[] {
  const out = new Array<bigint>(Math.ceil((values.length * bits) / 64)).fill(0n)
  values.forEach((v, i) => {
    const start = i * bits
    const a = Math.floor(start / 64)
    const off = BigInt(start % 64)
    out[a] |= (BigInt(v) << off) & 0xffffffffffffffffn
    if ((start % 64) + bits > 64) out[a + 1] |= BigInt(v) >> (64n - off)
  })
  return out.map((x) => BigInt.asIntN(64, x))
}

/* ------------------------------ formats ------------------------------ */

function litematic(dir: string, cells: string[], file: string, negative: boolean): void {
  const { states, index } = palette(cells)
  const bits = Math.max(2, Math.ceil(Math.log2(states.length)))
  const blocks = cells.filter((s) => s !== 'minecraft:air').length
  // a region may be stored from its far corner with a negative size; the blocks still run from the low corner
  const position = negative ? { x: int(SX - 1), y: int(SY - 1), z: int(SZ - 1) } : { x: int(0), y: int(0), z: int(0) }
  const size = negative ? { x: int(-SX), y: int(-SY), z: int(-SZ) } : { x: int(SX), y: int(SY), z: int(SZ) }
  write(dir, file, {
    MinecraftDataVersion: int(3953), // 1.21
    Version: int(6),
    SubVersion: int(1),
    Metadata: comp({
      Name: str('test hut'), Author: str('chimera'), Description: str(''), RegionCount: int(1), TotalBlocks: int(blocks), TotalVolume: int(SX * SY * SZ),
      EnclosingSize: comp({ x: int(SX), y: int(SY), z: int(SZ) }),
    }),
    Regions: comp({
      hut: comp({
        Position: comp(position),
        Size: comp(size),
        BlockStatePalette: compList(states.map(stateTag)),
        BlockStates: longs(bitArray(index, bits)),
        TileEntities: emptyList(), Entities: emptyList(), PendingBlockTicks: emptyList(), PendingFluidTicks: emptyList(),
      }),
    }),
  })
}

function sponge(dir: string, cells: string[], version: 2 | 3): void {
  const { states, index } = palette(cells)
  const pal = comp(Object.fromEntries(states.map((s, i) => [s, int(i)])))
  const data = bytes(varints(index))
  if (version === 2) {
    write(dir, 'test_hut_v2.schem', {
      Version: int(2), DataVersion: int(2586), // 1.16.5
      Width: short(SX), Height: short(SY), Length: short(SZ),
      PaletteMax: int(states.length), Palette: pal, BlockData: data,
      Offset: { type: 'intArray', value: [0, 0, 0] }, BlockEntities: emptyList(),
    }, 'Schematic')
    return
  }
  write(dir, 'test_hut_v3.schem', {
    Schematic: comp({
      Version: int(3), DataVersion: int(3700), // 1.20.4
      Width: short(SX), Height: short(SY), Length: short(SZ),
      Offset: { type: 'intArray', value: [0, 0, 0] },
      Blocks: comp({ Palette: pal, Data: data, BlockEntities: emptyList() }),
    }),
  })
}

function mcedit(dir: string, cells: string[]): void {
  const ids = cells.map((s) => {
    const l = LEGACY[s]
    if (!l) throw new Error(`no pre-1.13 id for ${s}`)
    return l
  })
  write(dir, 'test_hut_old.schematic', {
    Width: short(SX), Height: short(SY), Length: short(SZ), Materials: str('Alpha'),
    Blocks: bytes(ids.map(([id]) => id)), Data: bytes(ids.map(([, meta]) => meta)),
    Entities: emptyList(), TileEntities: emptyList(),
  }, 'Schematic')
}

/** A bench, 4 wide, 2 high and 3 deep: not square, so turning it must swap width and depth. */
function bench(dir: string): void {
  const [w, h, l] = [4, 2, 3]
  const cells: string[] = new Array(w * h * l).fill('minecraft:air')
  const set = (x: number, y: number, z: number, s: string) => (cells[(y * l + z) * w + x] = `minecraft:${s}`)
  for (let x = 0; x < w; x++) set(x, 0, 0, 'oak_stairs[facing=south,half=bottom,shape=straight,waterlogged=false]')
  set(0, 0, 1, 'oak_log[axis=z]')
  set(3, 0, 1, 'spruce_log[axis=x]')
  set(0, 1, 0, 'lantern[hanging=false,waterlogged=false]')
  set(3, 0, 2, 'birch_slab[type=top,waterlogged=false]')
  const { states, index } = palette(cells)
  write(dir, 'test_bench.schem', {
    Version: int(2), DataVersion: int(3953),
    Width: short(w), Height: short(h), Length: short(l),
    PaletteMax: int(states.length), Palette: comp(Object.fromEntries(states.map((st, i) => [st, int(i)]))), BlockData: bytes(varints(index)),
    Offset: { type: 'intArray', value: [0, 0, 0] }, BlockEntities: emptyList(),
  }, 'Schematic')
}

const dir = process.argv[2] ?? 'mod/run/schematics'
mkdirSync(dir, { recursive: true })
const cells = hut()
litematic(dir, cells, 'test_hut.litematic', false)
litematic(dir, cells, 'test_hut_flipped_region.litematic', true)
sponge(dir, cells, 2)
sponge(dir, cells, 3)
mcedit(dir, cells)
bench(dir)
