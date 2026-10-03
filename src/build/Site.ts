import { inflateSync } from 'node:zlib'

/** What a cell of the build needs, as the mod works it out from the live world (BuildSite.java). */
export const enum CellStatus {
  /** Not part of the build (structure void, gaps between regions). */
  IGNORE = 0,
  DONE = 1,
  /** Empty (or grass, water...): the block can go straight in. A single slab or candle there means "add one more". */
  TODO = 2,
  /** Something else is there: break it first. */
  WRONG = 3,
  /** The schematic has air here but the world has a block. */
  CLEAR = 4,
  /** Not built: water, crops, unknown or unobtainable blocks. */
  SKIP = 5,
  /** The top half of a door or bed, waiting for its bottom half. */
  WAIT = 6,
  /** The right block, but it needs a click (a door to open, a repeater's delay). */
  ADJUST = 7,
  UNLOADED = 8,
}

export const enum PaletteFlag {
  AIR = 1,
  FULL = 2,
  GRAVITY = 4,
  /** Comes with another cell (door top, bed head): never placed on its own. */
  SECONDARY = 8,
}

export interface PaletteEntry {
  /** Block state in the client's own version, e.g. "minecraft:oak_stairs[facing=north,half=bottom,...]" ("" for entry 0). */
  state: string
  /** The item that places it, if any. */
  item: string | null
  /** Items one cell uses: 2 for a double slab, 0 for a door's top half or air. */
  count: number
  flags: number
  /** Why it is not built (water, crops, not obtainable in survival, unknown block). */
  skip?: string
}

/** Where a schematic goes: its lowest corner, quarter turns clockwise, mirrored east-west (before turning). */
export interface Placement {
  file: string
  origin: [number, number, number]
  rotation: number
  mirror: boolean
}

export interface SiteData extends Placement {
  format: string
  /** An area to dig out rather than a build. */
  clearing?: boolean
  /** Box size in the world (after turning) and in the file. */
  size: [number, number, number]
  schemSize: [number, number, number]
  /** Which placement this is; status updates for an older one are ignored. */
  gen: number
  palette: PaletteEntry[]
  /** Palette index per cell, (y * sz + z) * sx + x. */
  cells: Uint16Array
  status: Uint8Array
}

/** Parse the mod's site description (BuildSite.describe). */
export function decodeSite(raw: Record<string, unknown>): SiteData {
  const cellBytes = inflateSync(Buffer.from(String(raw.cells), 'base64'))
  const cells = new Uint16Array(cellBytes.length >> 1)
  for (let i = 0; i < cells.length; i++) cells[i] = cellBytes[2 * i] | (cellBytes[2 * i + 1] << 8)
  const status = new Uint8Array(inflateSync(Buffer.from(String(raw.status), 'base64')))
  return {
    file: String(raw.file),
    format: String(raw.format),
    origin: raw.origin as [number, number, number],
    size: raw.size as [number, number, number],
    schemSize: raw.schemSize as [number, number, number],
    rotation: Number(raw.rotation),
    mirror: !!raw.mirror,
    clearing: !!raw.clearing,
    gen: Number(raw.gen),
    palette: (raw.palette as Array<Record<string, unknown>>).map((e) => ({
      state: String(e.state),
      item: typeof e.item === 'string' ? e.item : null,
      count: Number(e.count),
      flags: Number(e.flags),
      skip: typeof e.skip === 'string' ? e.skip : undefined,
    })),
    cells,
    status,
  }
}

/**
 * A schematic placed in the world, with a live status for every cell. The mod
 * owns the truth (it compares each cell with the real block); this side keeps
 * a copy current from its buildStatus events and answers the planner's
 * questions: what is left, in which layers, and which items that takes.
 */
export class Site {
  readonly file: string
  readonly format: string
  readonly gen: number
  readonly ox: number
  readonly oy: number
  readonly oz: number
  readonly sx: number
  readonly sy: number
  readonly sz: number
  readonly schemSize: [number, number, number]
  readonly rotation: number
  readonly mirror: boolean
  /** An area to dig out (every cell air) rather than a build. */
  readonly clearing: boolean
  readonly palette: PaletteEntry[]
  readonly cells: Uint16Array
  readonly status: Uint8Array
  /** Told which cells changed status, after each update. */
  readonly listeners: Array<(cells: number[]) => void> = []

  constructor(d: SiteData) {
    this.file = d.file
    this.format = d.format
    this.gen = d.gen
    ;[this.ox, this.oy, this.oz] = d.origin
    ;[this.sx, this.sy, this.sz] = d.size
    this.schemSize = d.schemSize
    this.rotation = d.rotation
    this.mirror = d.mirror
    this.clearing = !!d.clearing
    this.palette = d.palette
    this.cells = d.cells
    this.status = d.status
  }

  get placement(): Placement {
    return { file: this.file, origin: [this.ox, this.oy, this.oz], rotation: this.rotation, mirror: this.mirror }
  }

  /** Cell index of a world position, or -1 outside the box. */
  index(x: number, y: number, z: number): number {
    const lx = x - this.ox
    const ly = y - this.oy
    const lz = z - this.oz
    if (lx < 0 || ly < 0 || lz < 0 || lx >= this.sx || ly >= this.sy || lz >= this.sz) return -1
    return (ly * this.sz + lz) * this.sx + lx
  }

  pos(i: number): { x: number; y: number; z: number } {
    return { x: this.ox + (i % this.sx), y: this.oy + Math.floor(i / (this.sx * this.sz)), z: this.oz + (Math.floor(i / this.sx) % this.sz) }
  }

  entry(i: number): PaletteEntry {
    return this.palette[this.cells[i]]
  }

  /** Apply a buildStatus event: [index, status, ...] for placement `gen`. */
  applyStatus(gen: number, list: number[]): void {
    if (gen !== this.gen) return
    const changed: number[] = []
    for (let k = 0; k + 1 < list.length; k += 2) {
      if (list[k] < 0 || list[k] >= this.status.length || this.status[list[k]] === list[k + 1]) continue
      this.status[list[k]] = list[k + 1]
      changed.push(list[k])
    }
    if (changed.length) for (const l of this.listeners) l(changed)
  }

  /** Is this cell a block to place (not air, not skipped, not the second half of something)? */
  isBlock(i: number): boolean {
    const e = this.entry(i)
    return this.cells[i] !== 0 && !e.skip && !(e.flags & PaletteFlag.AIR) && !(e.flags & PaletteFlag.SECONDARY)
  }

  /** Blocks in place out of blocks to place. */
  progress(): { done: number; total: number } {
    let done = 0
    let total = 0
    for (let i = 0; i < this.cells.length; i++) {
      if (!this.isBlock(i)) continue
      total++
      if (this.status[i] === CellStatus.DONE || this.status[i] === CellStatus.ADJUST) done++
    }
    return { done, total }
  }

  /** Cells per status. */
  counts(): number[] {
    const n = new Array<number>(9).fill(0)
    for (let i = 0; i < this.cells.length; i++) n[this.status[i]]++
    return n
  }

  /** Items the whole build takes. */
  bill(): Map<string, number> {
    return this.items(() => true)
  }

  /** Items still to place: every block not in yet (cells that are not loaded count too). */
  needed(): Map<string, number> {
    return this.items((s) => s === CellStatus.TODO || s === CellStatus.WRONG || s === CellStatus.UNLOADED)
  }

  private items(pick: (s: number) => boolean): Map<string, number> {
    const out = new Map<string, number>()
    for (let i = 0; i < this.cells.length; i++) {
      const e = this.entry(i)
      if (this.cells[i] === 0 || e.skip || !e.item || e.count <= 0 || !pick(this.status[i])) continue
      out.set(e.item, (out.get(e.item) ?? 0) + e.count)
    }
    return new Map([...out].sort((a, b) => b[1] - a[1]))
  }

  /** Skipped blocks by reason. */
  skipped(): Map<string, number> {
    const out = new Map<string, number>()
    for (let i = 0; i < this.cells.length; i++) {
      const e = this.entry(i)
      if (this.cells[i] !== 0 && e.skip) out.set(e.skip, (out.get(e.skip) ?? 0) + 1)
    }
    return out
  }

  /** The lowest layer (world y) that still has work, or null when everything is done. */
  lowestOpenLayer(): number | null {
    for (let i = 0; i < this.cells.length; i++) {
      const s = this.status[i]
      if (s === CellStatus.TODO || s === CellStatus.WRONG || s === CellStatus.CLEAR || s === CellStatus.ADJUST) return this.oy + Math.floor(i / (this.sx * this.sz))
    }
    return null
  }
}

/* ------------------------------ placement maths ------------------------------ */

/** World box size of a schematic turned `rotation` quarter turns. */
export function turnedSize(schemSize: [number, number, number], rotation: number): [number, number, number] {
  const [x, y, z] = schemSize
  return rotation % 2 === 1 ? [z, y, x] : [x, y, z]
}

/** The horizontal direction someone with this (mineflayer) yaw is facing: [dx, dz]. */
export function cardinal(yaw: number): [number, number] {
  const dx = -Math.sin(yaw)
  const dz = -Math.cos(yaw)
  if (Math.abs(dx) > Math.abs(dz)) return [Math.sign(dx), 0]
  return [0, Math.sign(dz) || -1]
}

/** How far in front of the player the near edge of a new build goes. */
const AHEAD = 2

/** Put a schematic in front of someone standing at `feet` looking along `yaw`: near edge AHEAD blocks away, centred, bottom layer at their feet. */
export function inFront(file: string, schemSize: [number, number, number], feet: { x: number; y: number; z: number }, yaw: number, rotation = 0, mirror = false): Placement {
  const [sx, , sz] = turnedSize(schemSize, rotation)
  const fx = Math.floor(feet.x)
  const fy = Math.floor(feet.y + 1e-3)
  const fz = Math.floor(feet.z)
  const [dx, dz] = cardinal(yaw)
  let x: number
  let z: number
  if (dz !== 0) {
    x = fx - Math.floor((sx - 1) / 2)
    z = dz < 0 ? fz - AHEAD - (sz - 1) : fz + AHEAD
  } else {
    z = fz - Math.floor((sz - 1) / 2)
    x = dx < 0 ? fx - AHEAD - (sx - 1) : fx + AHEAD
  }
  return { file, origin: [x, fy, z], rotation: ((rotation % 4) + 4) % 4, mirror }
}

/** Turn a placement by `quarters` (positive = clockwise) about the middle of its footprint. */
export function turned(p: Placement, schemSize: [number, number, number], quarters: number): Placement {
  const rotation = (((p.rotation + quarters) % 4) + 4) % 4
  const [sx, , sz] = turnedSize(schemSize, p.rotation)
  const [nx, , nz] = turnedSize(schemSize, rotation)
  // twice the centre, so odd sizes stay exact
  const cx2 = 2 * p.origin[0] + sx - 1
  const cz2 = 2 * p.origin[2] + sz - 1
  return { ...p, rotation, origin: [Math.floor((cx2 - (nx - 1)) / 2), p.origin[1], Math.floor((cz2 - (nz - 1)) / 2)] }
}

export function moved(p: Placement, dx: number, dy: number, dz: number): Placement {
  return { ...p, origin: [p.origin[0] + dx, p.origin[1] + dy, p.origin[2] + dz] }
}
