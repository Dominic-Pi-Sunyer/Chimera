import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import minecraftData from 'minecraft-data'
import prismarineBlock, { type Block } from 'prismarine-block'
import { Vec3 } from 'vec3'
import { type BotBody, EYE_HEIGHT } from '../actuators/ActionDispatcher.ts'
import { hotbarMove } from '../actuators/Inventory.ts'
import type { CellOptions, P3, PlaceOption } from '../build/Aim.ts'
import type { BuildHands, FillSpec, SchematicFile, SchematicInfo, Selection } from '../build/BuildHands.ts'
import { decodeSite, type Placement, Site } from '../build/Site.ts'
import { BlockClassifier } from '../perception/BlockClassifier.ts'
import { ModLink, type ModEvent } from './ModLink.ts'
import { ModWorld } from './ModWorld.ts'
import { StateMapper } from './StateMapper.ts'

/** minecraft-data version the brain plans with: the newest it has (the client itself may be newer, e.g. 26.3). */
export const DATA_VERSION = '26.1'
/** Message format this brain speaks (the mod's Body.PROTOCOL). */
export const MOD_PROTOCOL = 9

type ControlState = 'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak'
type ClickMode = 'PICKUP' | 'QUICK_MOVE' | 'SWAP' | 'THROW' | 'PICKUP_ALL'

/** Same fields the brain reads from mineflayer / prismarine-item items. */
export interface ModItem {
  type: number
  name: string
  displayName: string
  count: number
  slot: number
  metadata: number
  stackSize: number
  durabilityUsed: number
  maxDurability: number
  nbt: null
}

export interface ModEntity {
  id: number
  name: string
  type: string
  username?: string
  position: Vec3
  velocity: Vec3
  height: number
  width: number
  isValid: boolean
  health?: number
  /** Ticks left of the red hurt flash (the mob's damage-immunity window). */
  hurtTime?: number
  /** Creepers: swell progress 0..1 (explodes at 1). */
  fuse?: number
  /** What marks an animal as somebody's (see PreyGuard). */
  named?: boolean
  leashed?: boolean
  baby?: boolean
  /** Item entities: what is lying there. */
  item?: { name: string; count: number }
}

/** One entity in the mod's `entities` / `near` reports. */
interface EntityReport {
  id: number
  type: string
  x: number
  y: number
  z: number
  h: number
  w: number
  vx: number
  vy: number
  vz: number
  hp?: number
  hurt?: number
  dead?: boolean
  fuse?: number
  named?: boolean
  leashed?: boolean
  baby?: boolean
  item?: string
  count?: number
  name?: string
}

interface Menu {
  id: number
  type: string
  slots: Array<ModItem | null>
  carried: { name: string; count: number } | null
  lit?: boolean
  litProgress?: number
  burnProgress?: number
}

/** A crafting recipe from minecraft-data, in the shape InteractionMode passes back to craft(). */
export interface ModRecipe {
  result: { id: number; count: number }
  inShape: Array<Array<number | null>> | null
  ingredients: number[] | null
  requiresTable: boolean
  /** Net inventory change of one craft (ingredients negative, result positive). */
  delta: Array<{ id: number; count: number }>
}

export interface ModBodyOptions {
  port?: number
  token?: string
  /**
   * 'exposed' (default): block searches only return blocks touching air,
   * water or plants, i.e. what a player could actually see. 'full' also
   * returns blocks buried in stone, which on someone else's server is x-ray.
   */
  oreVision?: 'exposed' | 'full'
}

const DEG = 180 / Math.PI
/** Player inventory window: main 9-35, hotbar 36-44, offhand 45. */
const INV = { lo: 9, hi: 45 }

/**
 * A BotBody backed by the Chimera Body Fabric mod: the agent drives the
 * player's own client. Implements the slice of mineflayer's Bot the brain
 * uses, translating to the mod's primitives (keys, look, dig, use-on-block,
 * slot clicks) and mirroring the client's world, inventory and entities.
 */
export class ModBody extends EventEmitter implements BuildHands {
  readonly version = DATA_VERSION
  readonly registry = minecraftData(DATA_VERSION)
  readonly link: ModLink
  readonly world: ModWorld
  readonly classifier = BlockClassifier.for(DATA_VERSION)
  readonly game = { minY: -64, height: 384, gameMode: 'survival', dimension: 'minecraft:overworld' }
  readonly entity: {
    id: number
    type: string
    name: string
    username: string
    position: Vec3
    velocity: Vec3
    yaw: number
    pitch: number
    onGround: boolean
    height: number
    width: number
    isInWater: boolean
    isInLava: boolean
    isCollidedHorizontally: boolean
    isCollidedVertically: boolean
    /** What the client actually does (releasing the sprint key does not stop a sprint). */
    isSprinting: boolean
    effects: Record<string, unknown>
    isValid: boolean
  }
  entities: Record<number, ModEntity> = {}
  players: Record<string, { username: string; entity?: ModEntity | ModBody['entity'] }> = {}
  health = 20
  food = 20
  foodSaturation = 5
  quickBarSlot = 0
  username = 'player'
  /** Minecraft version the client runs (from the mod). */
  clientVersion = '?'
  targetDigBlock: Block | null = null
  readonly inventory: { slots: Array<ModItem | null>; items(): ModItem[]; count(id: number, meta?: number | null): number }
  menu: Menu | null = null
  enabled = true
  oreVision: 'exposed' | 'full'
  /** The build site the mod is showing, its statuses kept current from the mod's buildStatus events. */
  site: Site | null = null
  /** The area the player marked with the selection stick (the mod tells us as it changes). */
  selection: Selection = { a: null, b: null }

  private readonly Block: ReturnType<typeof prismarineBlock>
  private readonly protos = new Map<number, Block>()
  private readonly mapper = new StateMapper(DATA_VERSION)
  private readonly controls: Record<ControlState, boolean> = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
  private controlsQueued = false
  private driving = false
  private readonly syntheticIds = new Map<string, number>()
  private carried: { name: string; count: number } | null = null
  private inWorld = false
  private lastOverlay = ''

  private constructor(opts: ModBodyOptions) {
    super()
    this.setMaxListeners(200)
    this.link = new ModLink(opts.port ?? 25599)
    this.oreVision = opts.oreVision ?? 'exposed'
    this.world = new ModWorld(this.classifier)
    this.Block = prismarineBlock(DATA_VERSION)
    this.entity = {
      id: -1, type: 'player', name: 'player', username: 'player',
      position: new Vec3(0, 0, 0), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0, onGround: true, height: 1.8, width: 0.6,
      isInWater: false, isInLava: false, isCollidedHorizontally: false, isCollidedVertically: false, isSprinting: false, effects: {}, isValid: true,
    }
    const slots: Array<ModItem | null> = new Array(46).fill(null)
    this.inventory = {
      slots,
      items: () => this.inventory.slots.slice(INV.lo, INV.hi + 1).filter((s): s is ModItem => s !== null),
      count: (id) => this.inventory.items().filter((i) => i.type === id).reduce((n, i) => n + i.count, 0),
    }
    this.wire()
  }

  /** Connect to the mod, then wait until the player is in a world and the chunks around them have arrived. */
  static async connect(opts: ModBodyOptions = {}, log: (m: string) => void = console.log): Promise<ModBody> {
    const body = new ModBody(opts)
    const hello = new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('the mod accepted the connection but sent no hello (wrong token?)')), 15_000)
      body.link.once('hello', (m: ModEvent) => {
        clearTimeout(t)
        if (m.protocol === MOD_PROTOCOL) return resolve()
        body.link.close()
        reject(new Error(`the installed Chimera Body mod speaks protocol ${m.protocol}, this brain needs ${MOD_PROTOCOL}: run pnpm mod:install with Minecraft closed, then start it again`))
      })
    })
    await body.link.connect(opts.token)
    await hello
    if (!body.inWorld) {
      log('Connected to the mod. Waiting for you to join a world...')
      await new Promise<void>((resolve) => body.once('spawn', () => resolve()))
    }
    await body.waitFor(() => body.world.stateAt(Math.floor(body.entity.position.x), Math.floor(body.entity.position.y) - 1, Math.floor(body.entity.position.z)) >= 0, 400)
    return body
  }

  asBody(): BotBody {
    return this as unknown as BotBody
  }

  /* ------------------------------ mod events ------------------------------ */

  private wire(): void {
    const l = this.link
    l.on('hello', (m: ModEvent) => {
      this.clientVersion = String(m.mc)
      this.username = String(m.name)
      this.entity.username = this.username
      this.world.remap = this.mapper.build(m.states as string[], m.stateFlags as number[])
      this.protos.clear()
      if (this.mapper.unknownBlocks.size) this.emit('note', `${this.mapper.unknownBlocks.size} block types newer than the ${DATA_VERSION} data; treated as stone/air by collision`)
    })
    l.on('world', (m: ModEvent) => {
      this.world.reset(Number(m.minY), Number(m.height))
      this.game.minY = Number(m.minY)
      this.game.height = Number(m.height)
      this.game.dimension = String(m.dim)
      this.entity.id = Number(m.entity)
      this.entities = {}
      this.menu = null
      this.inWorld = true
      this.emit('spawn')
    })
    l.on('tick', (m: ModEvent) => this.onTick(m))
    l.on('chunk', (m: ModEvent) => {
      this.world.loadChunk(Number(m.x), Number(m.z), Number(m.sy), m.secs as Array<number | string>)
      this.emit('chunkColumnLoad', new Vec3(Number(m.x) * 16, 0, Number(m.z) * 16))
    })
    l.on('unload', (m: ModEvent) => {
      const c = m.chunks as number[]
      for (let i = 0; i + 1 < c.length; i += 2) this.world.unloadChunk(c[i], c[i + 1])
    })
    l.on('blocks', (m: ModEvent) => {
      const list = m.list as number[]
      for (let i = 0; i + 3 < list.length; i += 4) {
        const [x, y, z, s] = [list[i], list[i + 1], list[i + 2], list[i + 3]]
        const r = this.world.setBlock(x, y, z, s)
        if (!r || r.old === r.now) continue
        const pos = new Vec3(x, y, z)
        this.emit('blockUpdate', this.blockFromState(r.old, pos), this.blockFromState(r.now, pos))
      }
    })
    l.on('inventory', (m: ModEvent) => {
      const slots = this.inventory.slots
      slots.fill(null)
      for (const [i, name, count, dmg, max] of m.slots as Array<[number, string, number, number, number]>) slots[i] = this.item(name, count, i, dmg, max)
      const c = m.carried as [string, number] | null
      this.carried = c ? { name: c[0], count: c[1] } : null
    })
    l.on('menu', (m: ModEvent) => {
      if (!m.id) {
        this.menu = null
        return
      }
      const slots: Array<ModItem | null> = new Array(Number(m.size)).fill(null)
      for (const [i, name, count, dmg, max] of m.slots as Array<[number, string, number, number, number]>) slots[i] = this.item(name, count, i, dmg, max)
      const c = m.carried as [string, number] | null
      this.menu = {
        id: Number(m.id), type: String(m.type), slots, carried: c ? { name: c[0], count: c[1] } : null,
        lit: m.lit as boolean | undefined, litProgress: m.litProgress as number | undefined, burnProgress: m.burnProgress as number | undefined,
      }
    })
    l.on('entities', (m: ModEvent) => this.onEntities(m.list as EntityReport[], true))
    l.on('buildStatus', (m: ModEvent) => this.site?.applyStatus(Number(m.gen), m.list as number[]))
    l.on('selection', (m: ModEvent) => {
      const p = (v: unknown) => (Array.isArray(v) ? { x: Number(v[0]), y: Number(v[1]), z: Number(v[2]) } : null)
      this.selection = { a: p(m.a), b: p(m.b) }
      this.emit('selection', this.selection)
    })
    l.on('near', (m: ModEvent) => this.onEntities(m.list as EntityReport[], false))
    l.on('order', (m: ModEvent) => this.emit('order', { from: String(m.from), text: String(m.text) }))
    // the game says who hit the player (-1: nobody, a fall say)
    l.on('hurt', (m: ModEvent) => this.emit('hurtBy', this.entities[Number(m.by)] ?? null))
    l.on('control', (m: ModEvent) => {
      this.enabled = !!m.on
      this.emit('control', { on: !!m.on, reason: String(m.reason ?? '') })
    })
    l.on('close', () => this.emit('end', 'mod connection closed'))
    l.on('error', (err: Error) => this.emit('note', `mod link error: ${err.message}`))
  }

  private onTick(m: ModEvent): void {
    const e = this.entity
    e.position.set(Number(m.x), Number(m.y), Number(m.z))
    e.velocity.set(Number(m.vx), Number(m.vy), Number(m.vz))
    e.yaw = fromMcYaw(Number(m.yaw))
    e.pitch = -Number(m.pitch) / DEG
    e.onGround = !!m.ground
    e.isInWater = !!m.water
    e.isInLava = !!m.lava
    e.isCollidedHorizontally = !!m.hcol
    e.isSprinting = !!m.sprinting
    const hp = Number(m.hp)
    const wasAlive = this.health > 0
    if (hp !== this.health) {
      this.health = hp
      this.emit('health')
    }
    this.food = Number(m.food)
    this.foodSaturation = Number(m.sat)
    this.quickBarSlot = Number(m.sel)
    this.enabled = !!m.enabled
    this.game.gameMode = String(m.gm)
    this.players[this.username] = { username: this.username, entity: e }
    if (wasAlive && hp <= 0) this.emit('death')
    this.emit('physicsTick')
  }

  /** `full` lists everything in range (anything missing is gone); `near` reports only update what they list. */
  private onEntities(list: EntityReport[], full: boolean): void {
    const seen = new Set<number>()
    for (const r of list) {
      seen.add(r.id)
      let e = this.entities[r.id]
      if (!e) {
        e = { id: r.id, name: r.type, type: kindOf(r.type), position: new Vec3(r.x, r.y, r.z), velocity: new Vec3(r.vx, r.vy, r.vz), height: r.h, width: r.w, isValid: true }
        this.entities[r.id] = e
      } else {
        e.position.set(r.x, r.y, r.z)
        e.velocity.set(r.vx, r.vy, r.vz)
      }
      e.health = r.hp
      e.hurtTime = r.hurt ?? 0
      e.fuse = r.fuse
      e.named = !!r.named
      e.leashed = !!r.leashed
      e.baby = !!r.baby
      if (r.item) e.item = { name: r.item, count: r.count ?? 1 }
      if (r.name) {
        e.username = r.name
        this.players[r.name] = { username: r.name, entity: e }
      }
      // the body lingers for its death animation; it stops being a threat now
      if (r.dead && e.isValid) {
        e.isValid = false
        this.emit('entityDead', e)
      }
    }
    if (!full) return
    for (const [k, e] of Object.entries(this.entities)) {
      if (seen.has(e.id)) continue
      e.isValid = false
      delete this.entities[Number(k)]
      if (e.username) delete this.players[e.username]
      this.emit('entityGone', e)
    }
  }

  /* ------------------------------ BotBody: controls ------------------------------ */

  setControlState(control: ControlState, state: boolean): void {
    if (this.controls[control] === state) return
    this.controls[control] = state
    this.queueControls()
  }

  getControlState(control: ControlState): boolean {
    return this.controls[control]
  }

  clearControlStates(): void {
    for (const k of Object.keys(this.controls) as ControlState[]) this.controls[k] = false
    this.queueControls()
  }

  /** All control changes of one tick go out as a single message. */
  private queueControls(): void {
    if (this.controlsQueued) return
    this.controlsQueued = true
    queueMicrotask(() => {
      this.controlsQueued = false
      this.link.send('controls', { ...this.controls })
    })
  }

  /** mineflayer conventions: yaw 0 = north (-Z), counter-clockwise; pitch up positive. */
  async look(yaw: number, pitch: number): Promise<void> {
    this.entity.yaw = yaw
    this.entity.pitch = pitch
    this.link.send('look', { yaw: toMcYaw(yaw), pitch: -pitch * DEG })
  }

  async lookAt(p: Vec3): Promise<void> {
    const e = this.entity.position
    const dx = p.x - e.x
    const dy = p.y - (e.y + EYE_HEIGHT)
    const dz = p.z - e.z
    await this.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)))
  }

  /** The overlay last sent (JSON), for debugging. */
  get overlay(): string {
    return this.lastOverlay
  }

  /** What the overlay should show; sent only when it changed. */
  setOverlay(data: object): void {
    const s = JSON.stringify(data)
    if (s === this.lastOverlay) return
    this.lastOverlay = s
    this.link.send('overlay', data as Record<string, unknown>)
  }

  /** Save the game screen to <game dir>/screenshots/<name>.png; resolves with the path once the file exists. */
  async screenshot(name = 'chimera'): Promise<string> {
    const r = await this.link.request('screenshot', { name })
    const file = String(r.file)
    await this.waitFor(() => existsSync(file), 100)
    return file
  }

  /** Tell the mod whether the agent wants the body (it swaps the keyboard out only while true). */
  setDriving(on: boolean): void {
    if (on === this.driving) return
    this.driving = on
    this.link.send('drive', { on })
  }

  attack(target: { id: number }): void {
    this.link.request('attack', { entity: target.id }).catch(() => {})
  }

  chat(message: string): void {
    this.link.send('say', { text: message })
  }

  /* ------------------------------ BotBody: world ------------------------------ */

  blockAt(pos: Vec3): Block | null {
    const x = Math.floor(pos.x)
    const y = Math.floor(pos.y)
    const z = Math.floor(pos.z)
    const s = this.world.stateAt(x, y, z)
    if (s < 0) return null
    return this.blockFromState(s, new Vec3(x, y, z))
  }

  private blockFromState(state: number, pos: Vec3): Block {
    let proto = this.protos.get(state)
    if (!proto) {
      proto = this.Block.fromStateId(state, 0)
      this.protos.set(state, proto)
    }
    const b = Object.create(proto) as Block
    b.position = pos
    return b
  }

  findBlocks(opts: { matching: number | number[] | Set<number>; maxDistance?: number; count?: number; point?: Vec3 }): Vec3[] {
    const ids = opts.matching instanceof Set ? opts.matching : new Set(Array.isArray(opts.matching) ? opts.matching : [opts.matching])
    return this.world.findBlocks({
      point: opts.point ?? this.entity.position,
      maxDistance: opts.maxDistance ?? 16,
      count: opts.count ?? 1,
      ids,
      exposedOnly: this.oreVision === 'exposed',
    })
  }

  findBlock(opts: { matching: number | number[]; maxDistance?: number; point?: Vec3 }): Block | null {
    const p = this.findBlocks({ ...opts, count: 1 })[0]
    return p ? this.blockAt(p) : null
  }

  /* ------------------------------ BotBody: actions ------------------------------ */

  async dig(block: Block): Promise<void> {
    this.targetDigBlock = block
    try {
      await this.link.request('dig', xyz(block.position), 70_000)
    } finally {
      this.targetDigBlock = null
    }
  }

  stopDigging(): void {
    if (this.link.connected) this.link.request('stopDig').catch(() => {})
  }

  async placeBlock(reference: Block, face: Vec3): Promise<void> {
    const dest = reference.position.plus(face)
    await this.link.request('place', { ...xyz(reference.position), fx: face.x, fy: face.y, fz: face.z })
    const placed = await this.waitFor(() => this.blockAt(dest)?.boundingBox === 'block', 20)
    if (!placed) throw new Error(`placing against ${reference.name} at ${reference.position} had no effect`)
  }

  async equip(item: { name: string; slot?: number }, destination: string = 'hand'): Promise<void> {
    if (destination !== 'hand') throw new Error(`equip to ${destination} is not supported`)
    if (this.menu) await this.closeMenu()
    const move = hotbarMove(this.inventory.slots, item, this.quickBarSlot)
    if (!move) throw new Error(`no ${item.name} to equip`)
    if ('select' in move) {
      if (move.select !== this.quickBarSlot) await this.select(move.select)
      return
    }
    await this.link.request('click', { container: 0, slot: move.swap, button: move.into, mode: 'SWAP' })
    await this.select(move.into)
    if (!(await this.waitFor(() => this.inventory.slots[36 + move.into]?.name === item.name, 10))) throw new Error(`could not equip ${item.name}`)
  }

  /** Throw a whole stack out of the inventory (the game's Ctrl+Q): it lands where the player faces, and cannot be picked up again for two seconds. */
  async tossStack(item: { slot: number; name: string }): Promise<void> {
    if (this.menu) await this.closeMenu()
    const slot = item.slot
    if (this.inventory.slots[slot]?.name !== item.name) throw new Error(`no ${item.name} in slot ${slot}`)
    await this.link.request('click', { container: 0, slot, button: 1, mode: 'THROW' })
    if (!(await this.waitFor(() => this.inventory.slots[slot]?.name !== item.name, 10))) throw new Error(`could not drop the ${item.name}`)
  }

  get heldItem(): ModItem | null {
    return this.inventory.slots[36 + this.quickBarSlot] ?? null
  }

  private async select(hotbar: number): Promise<void> {
    await this.link.request('select', { slot: hotbar })
    this.quickBarSlot = hotbar
  }

  async consume(): Promise<void> {
    await this.link.request('useItem', { ticks: 45 }, 8_000)
  }

  /* ------------------------------ building ------------------------------ */

  async listSchematics(): Promise<{ dir: string; files: SchematicFile[] }> {
    const r = await this.link.request('schematics')
    return { dir: String(r.dir), files: (r.files as Array<[string, number]>).map(([name, bytes]) => ({ name, bytes })) }
  }

  /** Reading an old file goes through the game's DataFixer, which takes a moment the first time. */
  async loadSchematic(name: string): Promise<SchematicInfo> {
    const r = await this.link.request('buildLoad', { name }, 120_000)
    return { file: String(r.file), format: String(r.format), size: r.size as [number, number, number], blocks: Number(r.blocks) }
  }

  async placeSite(p: Placement): Promise<Site> {
    const r = await this.link.request('buildSite', { name: p.file, origin: p.origin, rotation: p.rotation, mirror: p.mirror }, 120_000)
    this.site = new Site(decodeSite(r.site as Record<string, unknown>))
    return this.site
  }

  async currentSite(): Promise<Site | null> {
    const r = await this.link.request('buildSite', { get: true })
    this.site = r.site ? new Site(decodeSite(r.site as Record<string, unknown>)) : null
    return this.site
  }

  async clearSite(): Promise<void> {
    await this.link.request('buildSite', { clear: true })
    this.site = null
  }

  async markCorner(corner: 1 | 2, pos: P3): Promise<void> {
    await this.link.request('selectArea', { corner, pos: [pos.x, pos.y, pos.z] })
  }

  async clearSelection(): Promise<void> {
    await this.link.request('selectArea', { clear: true })
  }

  async clearArea(a: P3, b: P3): Promise<Site> {
    const r = await this.link.request('buildSite', { area: [a.x, a.y, a.z, b.x, b.y, b.z] }, 30_000)
    this.site = new Site(decodeSite(r.site as Record<string, unknown>))
    return this.site
  }

  async fillArea(a: P3, b: P3, spec: FillSpec): Promise<Site> {
    const area = [a.x, a.y, a.z, b.x, b.y, b.z]
    const r = await this.link.request('buildSite', { area, fill: spec.block, shape: spec.shape, ...(spec.replace ? { replace: spec.replace } : {}) }, 30_000)
    this.site = new Site(decodeSite(r.site as Record<string, unknown>))
    return this.site
  }

  /** The mod tries clicks against the game's own placement code: a few milliseconds per cell, spread over ticks. */
  async placeOptions(cells: number[], gen: number): Promise<CellOptions[]> {
    const r = await this.link.request('placeOptions', { cells, gen }, 20_000 + cells.length * 500)
    return (r.cells as Array<{ cell: number; options: PlaceOption[] }>).map((c) => ({ cell: c.cell, options: c.options }))
  }

  async placeCell(cell: number, gen: number, o: PlaceOption): Promise<void> {
    await this.link.request('placeCell', { cell, gen, n: o.n, u: o.u, v: o.v })
  }

  async clickCell(cell: number, gen: number): Promise<void> {
    const s = this.site
    if (!s || s.gen !== gen) throw new Error('the build site changed')
    await this.link.request('activate', s.pos(cell))
  }

  /* ------------------------------ crafting ------------------------------ */

  recipesFor(itemType: number, _metadata: number | null, minResultCount: number | null, craftingTable: Block | boolean | null): ModRecipe[] {
    const out: ModRecipe[] = []
    for (const raw of (this.registry.recipes[itemType] ?? []) as RawRecipe[]) {
      const r = toRecipe(raw)
      if (r.requiresTable && !craftingTable) continue
      const crafts = Math.ceil((minResultCount ?? 1) / r.result.count)
      if (r.delta.every((d) => d.count >= 0 || this.countByName(this.itemName(d.id)) + d.count * crafts >= 0)) out.push(r)
    }
    return out
  }

  /**
   * Fill the grid by slot clicks (pick up a stack, right-click one into each
   * cell, put the rest back), shift-click the result, then empty the grid.
   * Crafts as many times as the inventory allows, up to `count`.
   */
  async craft(recipe: ModRecipe, count = 1, table?: Block): Promise<void> {
    if (recipe.requiresTable && !table) throw new Error('this recipe needs a crafting table')
    let w = 2
    let menuId = 0
    let range = INV
    if (table) {
      const menu = await this.openContainer(table.position, (t) => t.endsWith(':crafting'))
      menuId = menu.id
      w = 3
      range = { lo: 10, hi: 45 }
    } else if (this.menu) await this.closeMenu()
    const result = this.itemName(recipe.result.id)
    try {
      const cells: Array<{ slot: number; name: string }> = []
      if (recipe.inShape) {
        recipe.inShape.forEach((row, y) => row.forEach((id, x) => {
          if (id !== null && id >= 0) cells.push({ slot: 1 + x + w * y, name: this.itemName(id) })
        }))
      } else recipe.ingredients!.forEach((id, i) => cells.push({ slot: 1 + i, name: this.itemName(id) }))
      const perCraft = new Map<string, number>()
      for (const c of cells) perCraft.set(c.name, (perCraft.get(c.name) ?? 0) + 1)
      let crafts = Math.min(count, 64)
      for (const [name, n] of perCraft) crafts = Math.min(crafts, Math.floor(this.countIn(menuId, name, range) / n))
      if (crafts <= 0) throw new Error(`missing ingredients for ${result}`)
      const before = this.countByName(result)
      for (let s = 1; s <= w * w; s++) if (this.slotIn(menuId, s)) await this.click(menuId, s, 0, 'QUICK_MOVE') // clear leftovers
      for (const [name] of perCraft) {
        const targets = cells.filter((c) => c.name === name).map((c) => ({ slot: c.slot, left: crafts }))
        while (targets.some((t) => t.left > 0)) {
          const src = this.findIn(menuId, name, range)
          if (src < 0) throw new Error(`ran out of ${name}`)
          let carried = await this.click(menuId, src, 0, 'PICKUP')
          for (const t of targets) {
            while (t.left > 0 && carried > 0) {
              carried = await this.click(menuId, t.slot, 1, 'PICKUP')
              t.left--
            }
          }
          if (carried > 0) await this.click(menuId, src, 0, 'PICKUP')
        }
      }
      await this.click(menuId, 0, 0, 'QUICK_MOVE')
      for (let s = 1; s <= w * w; s++) if (this.slotIn(menuId, s)) await this.click(menuId, s, 0, 'QUICK_MOVE')
      if (!(await this.waitFor(() => this.countByName(result) > before, 20))) throw new Error(`crafting ${result} produced nothing`)
    } finally {
      if (table) await this.closeMenu().catch(() => {})
    }
  }

  /* ------------------------------ furnaces ------------------------------ */

  async openFurnace(block: Block): Promise<ModFurnace> {
    const menu = await this.openContainer(block.position, (t) => /furnace|smoker/.test(t))
    return new ModFurnace(this, menu.id)
  }

  /** Move `count` of an item from the player's part of an open container into slot `target`. */
  async transfer(menuId: number, name: string, count: number, target: number, range: { lo: number; hi: number }): Promise<void> {
    let left = count
    while (left > 0) {
      const src = this.findIn(menuId, name, range)
      if (src < 0) throw new Error(`no ${name} left to move`)
      let carried = await this.click(menuId, src, 0, 'PICKUP')
      if (carried <= left) {
        const after = await this.click(menuId, target, 0, 'PICKUP')
        if (after === carried) throw new Error(`slot ${target} will not take ${name}`)
        left -= carried - after
        carried = after
      } else {
        while (left > 0 && carried > 0) {
          carried = await this.click(menuId, target, 1, 'PICKUP')
          left--
        }
      }
      if (carried > 0) await this.click(menuId, src, 0, 'PICKUP')
    }
  }

  /* ------------------------------ containers ------------------------------ */

  /** Right-click a block and wait for its container to open. */
  async openContainer(pos: Vec3, accept: (type: string) => boolean): Promise<Menu> {
    if (this.menu) await this.closeMenu()
    await this.link.request('activate', xyz(pos))
    const opened = await this.waitFor(() => this.menu !== null, 40)
    const menu = this.menu
    if (!opened || !menu) throw new Error(`nothing opened at ${pos}`)
    if (!accept(menu.type)) {
      await this.closeMenu()
      throw new Error(`opened ${menu.type} at ${pos}, not the expected container`)
    }
    return menu
  }

  async closeMenu(): Promise<void> {
    await this.link.request('closeMenu')
    await this.waitFor(() => this.menu === null, 10)
  }

  /** One slot click; resolves with how many items are on the cursor afterwards. */
  async click(menuId: number, slot: number, button: number, mode: ClickMode): Promise<number> {
    const r = await this.link.request('click', { container: menuId, slot, button, mode })
    const c = r.carried as [string, number] | null
    return c ? c[1] : 0
  }

  slotIn(menuId: number, slot: number): ModItem | null {
    if (menuId === 0) return this.inventory.slots[slot] ?? null
    return this.menu?.id === menuId ? this.menu.slots[slot] ?? null : null
  }

  private findIn(menuId: number, name: string, range: { lo: number; hi: number }): number {
    for (let s = range.lo; s <= range.hi; s++) if (this.slotIn(menuId, s)?.name === name) return s
    return -1
  }

  private countIn(menuId: number, name: string, range: { lo: number; hi: number }): number {
    let n = 0
    for (let s = range.lo; s <= range.hi; s++) {
      const it = this.slotIn(menuId, s)
      if (it?.name === name) n += it.count
    }
    return n
  }

  /* ------------------------------ helpers ------------------------------ */

  /** Resolves true once `pred` holds (checked every tick), false after `ticks`. */
  waitFor(pred: () => boolean, ticks: number): Promise<boolean> {
    if (pred()) return Promise.resolve(true)
    return new Promise((resolve) => {
      let left = ticks
      const onTick = () => {
        if (pred()) {
          this.off('physicsTick', onTick)
          resolve(true)
        } else if (--left <= 0) {
          this.off('physicsTick', onTick)
          resolve(false)
        }
      }
      this.on('physicsTick', onTick)
    })
  }

  itemName(id: number): string {
    return this.registry.items[id]?.name ?? [...this.syntheticIds].find(([, v]) => v === id)?.[0] ?? `#${id}`
  }

  private countByName(name: string): number {
    return this.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0)
  }

  private item(name: string, count: number, slot: number, damage: number, maxDamage: number): ModItem {
    const def = this.registry.itemsByName[name]
    let type = def?.id
    if (type === undefined) {
      // newer than the brain's data: give it a stable id of its own
      type = this.syntheticIds.get(name) ?? 100_000 + this.syntheticIds.size
      this.syntheticIds.set(name, type)
    }
    return {
      type, name, count, slot, metadata: 0, nbt: null,
      displayName: def?.displayName ?? name,
      stackSize: def?.stackSize ?? 64,
      durabilityUsed: damage,
      maxDurability: maxDamage || (def as { maxDurability?: number } | undefined)?.maxDurability || 0,
    }
  }
}

/** The furnace interface InteractionMode expects (mineflayer's Furnace). */
export class ModFurnace {
  private static readonly RANGE = { lo: 3, hi: 38 }

  constructor(
    private readonly body: ModBody,
    readonly id: number,
  ) {}

  /** Fraction of the current fuel item left to burn. */
  get fuel(): number {
    return this.body.menu?.id === this.id ? (this.body.menu.litProgress ?? 0) : 0
  }
  get progress(): number {
    return this.body.menu?.id === this.id ? (this.body.menu.burnProgress ?? 0) : 0
  }

  inputItem(): ModItem | null {
    return this.body.slotIn(this.id, 0)
  }
  fuelItem(): ModItem | null {
    return this.body.slotIn(this.id, 1)
  }
  outputItem(): ModItem | null {
    return this.body.slotIn(this.id, 2)
  }

  async putInput(type: number, _meta: number | null, count: number): Promise<void> {
    await this.body.transfer(this.id, this.body.itemName(type), count, 0, ModFurnace.RANGE)
  }
  async putFuel(type: number, _meta: number | null, count: number): Promise<void> {
    await this.body.transfer(this.id, this.body.itemName(type), count, 1, ModFurnace.RANGE)
  }

  takeInput(): Promise<ModItem> {
    return this.take(0)
  }
  takeFuel(): Promise<ModItem> {
    return this.take(1)
  }
  takeOutput(): Promise<ModItem> {
    return this.take(2)
  }

  close(): void {
    this.body.closeMenu().catch(() => {})
  }

  private async take(slot: number): Promise<ModItem> {
    const it = this.body.slotIn(this.id, slot)
    if (!it) throw new Error(`furnace slot ${slot} is empty`)
    await this.body.click(this.id, slot, 0, 'QUICK_MOVE')
    return it
  }
}

interface RawRecipe {
  inShape?: Array<Array<number | null>>
  ingredients?: number[]
  result: { id: number; count: number }
}

function toRecipe(raw: RawRecipe): ModRecipe {
  const delta = new Map<number, number>()
  const add = (id: number, n: number) => delta.set(id, (delta.get(id) ?? 0) + n)
  const shape = raw.inShape ?? null
  if (shape) for (const row of shape) for (const id of row) if (id !== null && id >= 0) add(id, -1)
  const ingredients = raw.ingredients ?? null
  if (ingredients) for (const id of ingredients) add(id, -1)
  add(raw.result.id, raw.result.count)
  const requiresTable = shape ? shape.length > 2 || shape.some((r) => r.length > 2) : (ingredients?.length ?? 0) > 4
  return {
    result: raw.result,
    inShape: shape,
    ingredients,
    requiresTable,
    delta: [...delta].map(([id, count]) => ({ id, count })),
  }
}

function kindOf(type: string): string {
  if (type === 'player') return 'player'
  if (type === 'item' || type === 'experience_orb') return 'object'
  if (/arrow|trident|fireball|potion|snowball|egg/.test(type)) return 'projectile'
  return 'mob'
}

/** Minecraft yaw: degrees, 0 = south (+Z), clockwise. */
function toMcYaw(yaw: number): number {
  return (Math.PI - yaw) * DEG
}

function fromMcYaw(deg: number): number {
  const r = Math.PI - deg / DEG
  return ((r % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI)
}

function xyz(p: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
}
