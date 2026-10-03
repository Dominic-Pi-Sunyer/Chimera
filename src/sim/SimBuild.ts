import { Vec3 } from 'vec3'
import { EYE_HEIGHT } from '../actuators/ActionDispatcher.ts'
import { type CellOptions, faceNormal, hitPoint, type P3, type PlaceOption, REACH } from '../build/Aim.ts'
import type { BuildHands, FillSpec, SchematicInfo, Selection } from '../build/BuildHands.ts'
import { CellStatus, type PaletteEntry, PaletteFlag, type Placement, Site } from '../build/Site.ts'
import { BlockClassifier } from '../perception/BlockClassifier.ts'
import { hasLineOfSight } from '../perception/Raycast.ts'
import type { GridWorld } from '../world/GridWorld.ts'
import type { SimBot } from './SimBot.ts'

export interface SimBlueprint {
  file: string
  size: [number, number, number]
  /** Block name per palette index; index 0 means "leave this cell alone", "air" means air. */
  palette: string[]
  /** Palette index per cell, (y * sz + z) * sx + x. */
  cells: number[]
}

const REPLACEABLE = /^(air|cave_air|short_grass|grass|tall_grass|fern|large_fern|dead_bush|snow|water)$/
const ALL_LOOKS = Array.from({ length: 7 }, () => 0xffff)

/**
 * The mod's build-site handling for the physics sim. Statuses compare block
 * names in the GridWorld; every face of a solid neighbour is a placement
 * option in any look direction (which way a block faces is the mod's
 * business, checked in the real game; the sim checks planning and getting
 * around); placing applies the mod's checks: the item in hand, reach, the
 * face turned toward the eye, nothing in between, not into the player.
 */
export class SimBuildHands implements BuildHands {
  site: Site | null = null
  selection: Selection = { a: null, b: null }
  /** Every block it placed: [x, y, z, name]. */
  readonly placed: Array<[number, number, number, string]> = []
  private gen = 0
  private bp: SimBlueprint | null = null
  /** The site is an area to clear: plants count as in the way too. */
  private clearing = false
  private readonly classifier: BlockClassifier

  constructor(
    private readonly sim: SimBot,
    private readonly world: GridWorld,
  ) {
    this.classifier = BlockClassifier.for(world.version)
    world.listeners.push((x, y, z) => this.changed(x, y, z))
  }

  /** Put a blueprint's ghost at `origin` (its lowest corner). */
  show(bp: SimBlueprint, origin: [number, number, number], clearing = false, format = 'sim'): Site {
    this.bp = bp
    this.clearing = clearing
    const palette: PaletteEntry[] = bp.palette.map((name, i) => {
      if (i === 0) return { state: '', item: null, count: 0, flags: 0 }
      if (name === 'air') return { state: 'minecraft:air', item: null, count: 0, flags: PaletteFlag.AIR }
      const b = this.world.data.blocksByName[name]
      let flags = b?.boundingBox === 'block' ? PaletteFlag.FULL : 0
      if (/^(sand|red_sand|gravel)$/.test(name)) flags |= PaletteFlag.GRAVITY
      return { state: `minecraft:${name}`, item: name, count: 1, flags }
    })
    const n = bp.cells.length
    const status = new Uint8Array(n)
    this.site = new Site({
      file: bp.file, format, origin, size: bp.size, schemSize: bp.size, rotation: 0, mirror: false, gen: ++this.gen, clearing,
      palette, cells: Uint16Array.from(bp.cells), status,
    })
    for (let i = 0; i < n; i++) status[i] = this.status(i)
    return this.site
  }

  private status(i: number): CellStatus {
    const site = this.site!
    const want = this.bp!.palette[site.cells[i]]
    if (site.cells[i] === 0) return CellStatus.IGNORE
    const p = site.pos(i)
    const have = this.classifier.nameOf(this.world.stateAt(p.x, p.y, p.z))
    if (want === 'air') return have === 'air' || have === 'water' || (!this.clearing && REPLACEABLE.test(have)) ? CellStatus.DONE : CellStatus.CLEAR
    if (have === want) return CellStatus.DONE
    return REPLACEABLE.test(have) ? CellStatus.TODO : CellStatus.WRONG
  }

  private changed(x: number, y: number, z: number): void {
    const site = this.site
    if (!site) return
    const i = site.index(x, y, z)
    if (i >= 0) site.applyStatus(site.gen, [i, this.status(i)])
  }

  /* ------------------------------ BuildHands ------------------------------ */

  async listSchematics() {
    return { dir: 'sim', files: this.bp ? [{ name: this.bp.file, bytes: 0 }] : [] }
  }
  async loadSchematic(): Promise<SchematicInfo> {
    const bp = this.bp!
    return { file: bp.file, format: 'sim', size: bp.size, blocks: bp.cells.filter((c) => c !== 0 && bp.palette[c] !== 'air').length }
  }
  async placeSite(p: Placement): Promise<Site> {
    return this.show(this.bp!, p.origin)
  }
  async currentSite() {
    return this.site
  }
  async clearSite() {
    this.site = null
  }

  async markCorner(corner: 1 | 2, pos: P3): Promise<void> {
    this.selection = corner === 1 ? { ...this.selection, a: pos } : { ...this.selection, b: pos }
  }
  async clearSelection(): Promise<void> {
    this.selection = { a: null, b: null }
  }
  async clearArea(a: P3, b: P3): Promise<Site> {
    const lo: [number, number, number] = [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z)]
    const size: [number, number, number] = [Math.abs(a.x - b.x) + 1, Math.abs(a.y - b.y) + 1, Math.abs(a.z - b.z) + 1]
    return this.show({ file: 'clearing', size, palette: ['', 'air'], cells: Array(size[0] * size[1] * size[2]).fill(1) }, lo, true)
  }
  async fillArea(a: P3, b: P3, spec: FillSpec): Promise<Site> {
    if (!this.world.data.blocksByName[spec.block]) throw new Error(`there is no block called ${spec.block}`)
    const lo: [number, number, number] = [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.min(a.z, b.z)]
    const size: [number, number, number] = [Math.abs(a.x - b.x) + 1, Math.abs(a.y - b.y) + 1, Math.abs(a.z - b.z) + 1]
    const [sx, sy, sz] = size
    const cells: number[] = []
    for (let y = 0; y < sy; y++)
      for (let z = 0; z < sz; z++)
        for (let x = 0; x < sx; x++) {
          const side = x === 0 || z === 0 || x === sx - 1 || z === sz - 1
          const shape = spec.shape
          let on = shape === 'walls' ? side : shape === 'box' ? side || y === 0 || y === sy - 1 : shape === 'floor' ? y === 0 : shape === 'ceiling' ? y === sy - 1 : true
          if (on && spec.replace) on = this.classifier.nameOf(this.world.stateAt(lo[0] + x, lo[1] + y, lo[2] + z)) === spec.replace
          cells.push(on ? 1 : 0)
        }
    if (!cells.some(Boolean)) throw new Error(spec.replace ? `there is no ${spec.replace} in that area` : 'nothing to fill')
    const name = spec.block.replace(/_/g, ' ')
    const file = spec.replace ? `replacing ${spec.replace.replace(/_/g, ' ')} with ${name}` : `${spec.shape} of ${name}`
    return this.show({ file, size, palette: ['', spec.block], cells }, lo, false, 'fill')
  }

  async placeOptions(cells: number[], gen: number): Promise<CellOptions[]> {
    await this.nextTick()
    const site = this.site
    if (!site || site.gen !== gen) throw new Error('the build site changed')
    return cells.map((cell) => {
      const p = site.pos(cell)
      const options: PlaceOption[] = []
      for (let n = 0; n < 6; n++) {
        const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][n]
        const real = this.solid(p.x + dx, p.y + dy, p.z + dz)
        options.push({ n, u: 1, v: 1, mask: ALL_LOOKS, real })
      }
      return { cell, options }
    })
  }

  async placeCell(cell: number, gen: number, o: PlaceOption): Promise<void> {
    const site = this.site
    if (!site || site.gen !== gen) throw new Error('the build site changed')
    const want = this.bp!.palette[site.cells[cell]]
    const held = this.sim.heldItem
    if (!held || held.name !== want) throw new Error('item')
    const p = site.pos(cell)
    const [dx, dy, dz] = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]][o.n]
    if (!this.solid(p.x + dx, p.y + dy, p.z + dz)) throw new Error('support')
    const me = this.sim.entity.position
    const eye = { x: me.x, y: me.y + EYE_HEIGHT, z: me.z }
    const hit = hitPoint(p, o)
    if (Math.hypot(hit.x - eye.x, hit.y - eye.y, hit.z - eye.z) > REACH) throw new Error('reach')
    const [nx, ny, nz] = faceNormal(o.n)
    if ((eye.x - hit.x) * nx + (eye.y - hit.y) * ny + (eye.z - hit.z) * nz <= 0.02) throw new Error('face')
    if (!hasLineOfSight(this.world, this.classifier, eye, { x: hit.x + nx * 0.02, y: hit.y + ny * 0.02, z: hit.z + nz * 0.02 })) throw new Error('blocked')
    if (this.overlapsPlayer(p)) throw new Error('occupied')
    await this.nextTick()
    this.sim.setBlock(new Vec3(p.x, p.y, p.z), want)
    this.placed.push([p.x, p.y, p.z, want])
    held.count--
    if (held.count <= 0) {
      this.sim.inventory.slots[held.slot] = null
      this.sim.heldItem = null
    }
  }

  async clickCell(): Promise<void> {}

  private solid(x: number, y: number, z: number): boolean {
    const name = this.classifier.nameOf(this.world.stateAt(x, y, z))
    return !REPLACEABLE.test(name) && name !== 'void' && name !== 'unloaded'
  }

  private overlapsPlayer(p: P3): boolean {
    const me = this.sim.entity.position
    return p.x + 1 > me.x - 0.3 && p.x < me.x + 0.3 && p.z + 1 > me.z - 0.3 && p.z < me.z + 0.3 && p.y + 1 > me.y && p.y < me.y + 1.8
  }

  private nextTick(): Promise<void> {
    return new Promise((resolve) => this.sim.once('physicsTick', resolve))
  }
}
