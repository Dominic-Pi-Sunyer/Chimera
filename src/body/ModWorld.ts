import { inflateSync } from 'node:zlib'
import { Vec3 } from 'vec3'
import { BlockClass, type BlockClassifier, UNLOADED, VOID } from '../perception/BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'

const OFF = 1 << 20

/** Unique numeric key for a 16^3 section (fits comfortably in a double). */
function sectionKey(sx: number, sy: number, sz: number): number {
  return ((sx + OFF) * 2 ** 21 + (sz + OFF)) * 64 + (sy + 32)
}

interface Section {
  /** Brain-version state ids in YZX order, or null when the whole section is `uniform`. */
  states: Uint16Array | null
  uniform: number
  /** Block ids present (may over-report after edits; only used to skip sections in searches). */
  blocks: Set<number>
}

export interface FindOptions {
  point: { x: number; y: number; z: number }
  maxDistance: number
  count: number
  /** Block ids (brain registry) to look for. */
  ids: Set<number>
  /** Only blocks with at least one non-solid neighbour, i.e. blocks a player could actually see. */
  exposedOnly?: boolean
}

/**
 * The brain's copy of the client's loaded world, fed by the mod's chunk and
 * block-change messages. Stores brain-version state ids (already remapped
 * through StateMapper), so perception, A* and dig-time code work unchanged.
 */
export class ModWorld implements VoxelSource {
  minY = -64
  height = 384
  /** Client state id -> brain state id, from the mod's hello. */
  remap: Uint16Array = new Uint16Array(0)
  private readonly sections = new Map<number, Section>()
  private lastKey = Number.NaN
  private last: Section | undefined

  constructor(private readonly classifier: BlockClassifier) {}

  reset(minY: number, height: number): void {
    this.minY = minY
    this.height = height
    this.sections.clear()
    this.forget()
  }

  get sectionCount(): number {
    return this.sections.size
  }

  stateAt(x: number, y: number, z: number): number {
    if (y < this.minY) return VOID
    if (y >= this.minY + this.height) return this.classifier.airState
    const key = sectionKey(x >> 4, y >> 4, z >> 4)
    let s: Section | undefined
    if (key === this.lastKey) s = this.last
    else {
      s = this.sections.get(key)
      this.lastKey = key
      this.last = s
    }
    if (!s) return UNLOADED
    return s.states ? s.states[((y & 15) << 8) | ((z & 15) << 4) | (x & 15)] : s.uniform
  }

  /** A whole chunk column: one entry per section, either a client state id or base64(deflate(u16le[4096])). */
  loadChunk(cx: number, cz: number, minSectionY: number, secs: Array<number | string>): void {
    const remap = this.remap
    const blockOf = this.classifier.blockIdOfState
    for (let i = 0; i < secs.length; i++) {
      const v = secs[i]
      let sec: Section
      if (typeof v === 'number') {
        const m = remap[v] ?? this.classifier.airState
        sec = { states: null, uniform: m, blocks: new Set([blockOf[m]]) }
      } else {
        const raw = inflateSync(Buffer.from(v, 'base64'))
        const states = new Uint16Array(4096)
        const blocks = new Set<number>()
        let prev = -1
        for (let j = 0; j < 4096; j++) {
          const m = remap[raw[2 * j] | (raw[2 * j + 1] << 8)] ?? this.classifier.airState
          states[j] = m
          if (m !== prev) {
            blocks.add(blockOf[m])
            prev = m
          }
        }
        sec = { states, uniform: 0, blocks }
      }
      this.sections.set(sectionKey(cx, minSectionY + i, cz), sec)
    }
    this.forget()
  }

  unloadChunk(cx: number, cz: number): void {
    for (let sy = this.minY >> 4; sy < (this.minY + this.height) >> 4; sy++) this.sections.delete(sectionKey(cx, sy, cz))
    this.forget()
  }

  /** Apply one block change (client state id). Returns old and new brain state ids, or null if the section is not loaded. */
  setBlock(x: number, y: number, z: number, clientState: number): { old: number; now: number } | null {
    const sec = this.sections.get(sectionKey(x >> 4, y >> 4, z >> 4))
    if (!sec) return null
    const now = this.remap[clientState] ?? this.classifier.airState
    if (!sec.states) {
      if (sec.uniform === now) return { old: now, now }
      sec.states = new Uint16Array(4096).fill(sec.uniform)
    }
    const i = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15)
    const old = sec.states[i]
    sec.states[i] = now
    sec.blocks.add(this.classifier.blockIdOfState[now])
    return { old, now }
  }

  /**
   * Nearest matching blocks, closest first. Sections are visited in order of
   * their distance to the point, and the search stops once `count` hits are
   * closer than the next section could possibly be.
   */
  findBlocks(o: FindOptions): Vec3[] {
    const { point: p, maxDistance: r, ids } = o
    const r2 = r * r
    const blockOf = this.classifier.blockIdOfState
    const candidates: Array<{ s: Section; sx: number; sy: number; sz: number; d2: number }> = []
    const syMin = Math.max(Math.floor((p.y - r) / 16), this.minY >> 4)
    const syMax = Math.min(Math.floor((p.y + r) / 16), ((this.minY + this.height) >> 4) - 1)
    for (let sx = Math.floor((p.x - r) / 16); sx <= Math.floor((p.x + r) / 16); sx++) {
      for (let sz = Math.floor((p.z - r) / 16); sz <= Math.floor((p.z + r) / 16); sz++) {
        for (let sy = syMin; sy <= syMax; sy++) {
          const s = this.sections.get(sectionKey(sx, sy, sz))
          if (!s) continue
          let any = false
          for (const b of s.blocks) {
            if (ids.has(b)) {
              any = true
              break
            }
          }
          if (!any) continue
          const d2 = boxDist2(p, sx * 16, sy * 16, sz * 16)
          if (d2 <= r2) candidates.push({ s, sx, sy, sz, d2 })
        }
      }
    }
    candidates.sort((a, b) => a.d2 - b.d2)
    const hits: Array<{ d2: number; x: number; y: number; z: number }> = []
    for (const c of candidates) {
      if (hits.length >= o.count) {
        hits.sort((a, b) => a.d2 - b.d2)
        hits.length = o.count
        if (c.d2 > hits[o.count - 1].d2) break
      }
      for (let i = 0; i < 4096; i++) {
        const st = c.s.states ? c.s.states[i] : c.s.uniform
        if (!ids.has(blockOf[st])) continue
        const x = c.sx * 16 + (i & 15)
        const z = c.sz * 16 + ((i >> 4) & 15)
        const y = c.sy * 16 + (i >> 8)
        const dx = x + 0.5 - p.x
        const dy = y + 0.5 - p.y
        const dz = z + 0.5 - p.z
        const d2 = dx * dx + dy * dy + dz * dz
        if (d2 > r2) continue
        if (o.exposedOnly && !this.exposed(x, y, z)) continue
        hits.push({ d2, x, y, z })
      }
    }
    hits.sort((a, b) => a.d2 - b.d2)
    return hits.slice(0, o.count).map((h) => new Vec3(h.x, h.y, h.z))
  }

  /** Has a loaded neighbour that is not a solid block (air, water, plants, ...). */
  exposed(x: number, y: number, z: number): boolean {
    for (const [dx, dy, dz] of NEIGHBOURS) {
      const s = this.stateAt(x + dx, y + dy, z + dz)
      if (s >= 0 && (this.classifier.of(s) & BlockClass.SOLID) === 0) return true
    }
    return false
  }

  private forget(): void {
    this.lastKey = Number.NaN
    this.last = undefined
  }
}

const NEIGHBOURS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]] as const

function boxDist2(p: { x: number; y: number; z: number }, x0: number, y0: number, z0: number): number {
  const dx = Math.max(x0 - p.x, 0, p.x - (x0 + 16))
  const dy = Math.max(y0 - p.y, 0, p.y - (y0 + 16))
  const dz = Math.max(z0 - p.z, 0, p.z - (z0 + 16))
  return dx * dx + dy * dy + dz * dz
}
