import { EventEmitter } from 'node:events'
import minecraftData from 'minecraft-data'
import prismarineBlock, { type Block } from 'prismarine-block'
import { Physics, PlayerState } from 'prismarine-physics'
import { Vec3 } from 'vec3'
import type { BotBody } from '../actuators/ActionDispatcher.ts'
import { attackSpeedOf, attackStrength } from '../combat/TimingManager.ts'
import { GridWorld } from '../world/GridWorld.ts'

type ControlState = 'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak'

export interface SimItem {
  name: string
  type: number
  count: number
  slot: number
}

export interface SimMob {
  id: number
  name: string
  type: string
  position: Vec3
  velocity: Vec3
  height: number
  width: number
  health: number
  isValid: boolean
  hurtTicks: number
  attackCooldown: number
  /** Arrows: stuck in a block. */
  stuck?: boolean
  /** Creepers: swell progress 0..1 (explodes at 1). Same field the agent reads on real entities. */
  fuse?: number
  /** Creepers: swell ticks (0..30) and direction; skeletons: ticks until the next shot. */
  swell?: number
  swellDir?: -1 | 1
  reload?: number
  /** Animals: ticks of panic left after being hit. */
  panic?: number
  /** Other players: their name, whether they come at the bot, and how hard they hit. */
  username?: string
  aggressive?: boolean
  damage?: number
  /** What the agent's PreyGuard reads. */
  named?: boolean
  leashed?: boolean
  baby?: boolean
  /** Item entities: what is lying there, and ticks until it can be picked up. */
  item?: { name: string; count: number }
  pickupDelay?: number
}

/** Vanilla creeper: swells while its target is within 3 blocks, calms beyond 7, explodes after 30 ticks. */
const CREEPER = { startRange: 3, stopRange: 7, fuseTicks: 30, power: 3, speed: 0.1 }
/**
 * Passive animals: amble about; when hit, bolt away from the player for 3
 * seconds, a little slower than they can be walked down. Health and drops
 * are vanilla (with the loot count fixed at its average so tests are stable).
 */
const ANIMALS: Record<string, { health: number; drops: Array<[string, number]> }> = {
  cow: { health: 10, drops: [['beef', 2], ['leather', 1]] },
  pig: { health: 10, drops: [['porkchop', 2]] },
  sheep: { health: 8, drops: [['mutton', 1], ['white_wool', 1]] },
  chicken: { health: 4, drops: [['chicken', 1], ['feather', 1]] },
}
const ANIMAL = { wander: 0.02, panicSpeed: 0.17, panicTicks: 60 }

/** Skeleton: holds 6..12 blocks, shoots every 40 ticks at 1.6 blocks/tick. */
const SKELETON = { near: 6, far: 12, reloadTicks: 40, arrowSpeed: 1.6, speed: 0.1 }

export interface HitRecord {
  tick: number
  strength: number
  crit: boolean
  damage: number
  ignored: boolean
}

const WEAPON_DAMAGE: Record<string, number> = { wooden_sword: 4, stone_sword: 5, iron_sword: 6, diamond_sword: 7, netherite_sword: 8 }

/**
 * Headless stand-in for a mineflayer Bot. Player movement runs through
 * prismarine-physics (the engine mineflayer itself runs client-side), so
 * control-state sign conventions, jump arcs, sneak edge clipping and
 * collisions are the real thing. The server side is a deliberately small
 * model: block digging/placing with vanilla timings, a walking zombie that
 * hits back, and arrows with vanilla drag and gravity. Attacks are judged
 * server-side with the sim's own attack-strength ticker and crit rule, so the
 * agent's TimingManager is checked against an independent implementation.
 */
export class SimBot extends EventEmitter {
  readonly version: string
  readonly data: ReturnType<typeof minecraftData>
  readonly registry: ReturnType<typeof minecraftData>
  readonly world: GridWorld
  readonly Block: ReturnType<typeof prismarineBlock>
  private readonly physics: ReturnType<typeof Physics>
  private readonly physWorld: { getBlock(pos: Vec3): Block | null }
  readonly game = { minY: -64, height: 384, gameMode: 'survival' }
  readonly controlState: Record<ControlState, boolean> = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false }
  entity: any
  entities: Record<number, any> = {}
  health = 20
  food = 20
  heldItem: SimItem | null = null
  jumpTicks = 0
  jumpQueued = false
  fireworkRocketDuration = 0
  targetDigBlock: Block | null = null
  readonly inventory: { slots: Array<SimItem | null>; items(): SimItem[] }
  tickCount = 0
  /** Server-side attack strength ticker (independent of the agent's TimingManager). */
  private serverAttackTicker = 100
  private fallDistance = 0
  private nextId = 100
  private digging: { reject: (e: Error) => void } | null = null
  readonly hits: HitRecord[] = []
  outOfReachAttacks = 0
  damageTaken = 0
  readonly explosions: Array<{ tick: number; distance: number; damage: number }> = []
  readonly pickups: Array<{ tick: number; name: string; count: number }> = []
  readonly meals: Array<{ tick: number; name: string; food: number }> = []
  /** Stacks thrown out of the inventory. */
  readonly tossed: Array<{ tick: number; name: string; count: number; at: Vec3 }> = []
  /** Blocks it digs drop their items (vanilla loot, needing the right tool). Off by default so other tests stay simple. */
  dropsOnDig = false

  constructor(world: GridWorld, spawn: { x: number; y: number; z: number }) {
    super()
    this.setMaxListeners(100)
    this.world = world
    this.version = world.version
    this.data = world.data
    this.registry = world.data
    this.Block = prismarineBlock(this.version)
    const cache = new Map<number, Block>()
    this.physWorld = {
      getBlock: (pos: Vec3) => {
        const s = world.stateAt(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
        if (s < 0) return null
        let proto = cache.get(s)
        if (!proto) {
          proto = this.Block.fromStateId(s, 0)
          cache.set(s, proto)
        }
        const b = Object.create(proto) as Block
        b.position = new Vec3(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z))
        return b
      },
    }
    this.physics = Physics(this.data, this.physWorld)
    this.entity = {
      id: 1,
      type: 'player',
      name: 'player',
      username: 'Chimera',
      position: new Vec3(spawn.x, spawn.y, spawn.z),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
      height: 1.8,
      width: 0.6,
      isInWater: false,
      isInLava: false,
      isInWeb: false,
      isCollidedHorizontally: false,
      isCollidedVertically: false,
      elytraFlying: false,
      effects: {},
      isValid: true,
    }
    const slots: Array<SimItem | null> = new Array(46).fill(null)
    this.inventory = { slots, items: () => slots.filter((s): s is SimItem => !!s) }
  }

  /* ------------------------------ setup ------------------------------ */

  /** Put items in the inventory as the game does: topping up stacks of them first, then empty slots, 64 (or the item's stack size) a slot. */
  give(name: string, count: number): SimItem {
    const last = this.take(name, count)
    if (!last.into) throw new Error(`no room for ${name}`)
    return last.into
  }

  /** As many of `count` as fit; returns how many went in and the last stack they went to. */
  private take(name: string, count: number): { taken: number; into: SimItem | null } {
    const item = this.data.itemsByName[name]
    if (!item) throw new Error(`unknown item ${name}`)
    const max = item.stackSize ?? 64
    let left = count
    let into: SimItem | null = null
    for (let i = 9; i <= 44 && left > 0; i++) {
      const s = this.inventory.slots[i]
      if (!s || s.name !== name || s.count >= max) continue
      const n = Math.min(max - s.count, left)
      s.count += n
      left -= n
      into = s
    }
    for (let i = 9; i <= 44 && left > 0; i++) {
      if (this.inventory.slots[i]) continue
      const n = Math.min(max, left)
      into = { name, type: item.id, count: n, slot: i }
      this.inventory.slots[i] = into
      left -= n
    }
    return { taken: count - left, into }
  }

  spawnMob(name: string, x: number, y: number, z: number, health = ANIMALS[name]?.health ?? 20): SimMob {
    const id = this.nextId++
    const mob: SimMob = { id, name, type: 'hostile', position: new Vec3(x, y, z), velocity: new Vec3(0, 0, 0), height: 1.95, width: 0.6, health, isValid: true, hurtTicks: 0, attackCooldown: 20 }
    this.entities[id] = mob
    return mob
  }

  /** Players in sight, by name (what mineflayer and the mod body keep). */
  players: Record<string, { username: string; entity?: SimMob }> = {}

  /** Another player: one that walks up and fights (aggressive), or one that just stands about. */
  spawnPlayer(username: string, x: number, y: number, z: number, opts: { aggressive?: boolean; damage?: number } = {}): SimMob {
    const m = this.spawnMob('player', x, y, z, 20)
    Object.assign(m, { type: 'player', username, aggressive: opts.aggressive ?? false, damage: opts.damage ?? 4, height: 1.8 })
    this.players[username] = { username, entity: m }
    return m
  }

  spawnArrow(pos: { x: number; y: number; z: number }, vel: { x: number; y: number; z: number }): SimMob {
    const id = this.nextId++
    const a: SimMob = { id, name: 'arrow', type: 'projectile', position: new Vec3(pos.x, pos.y, pos.z), velocity: new Vec3(vel.x, vel.y, vel.z), height: 0.5, width: 0.5, health: 1, isValid: true, hurtTicks: 0, attackCooldown: 0 }
    this.entities[id] = a
    return a
  }

  /* ------------------------------ ticking ------------------------------ */

  /** One 50 ms server/client tick: physics, then `physicsTick` (as mineflayer), then the world model. */
  step(): void {
    this.tickCount++
    const wasOnGround = this.entity.onGround
    const y0 = this.entity.position.y
    this.physics.simulatePlayer(new PlayerState(this as never, this.controlState), this.physWorld).apply(this as never)
    const dy = this.entity.position.y - y0
    if (this.entity.onGround) this.fallDistance = 0
    else if (dy < 0) this.fallDistance -= dy
    void wasOnGround
    this.serverAttackTicker++
    if (this.regen && this.food >= 18 && this.health > 0 && this.health < 20 && this.tickCount % 40 === 0) this.health = Math.min(20, this.health + 1)
    this.emit('physicsTick')
    this.tickMobs()
  }

  run(ticks: number, until?: () => boolean): number {
    for (let i = 0; i < ticks; i++) {
      this.step()
      if (until?.()) return i + 1
    }
    return ticks
  }

  /**
   * Like run(), but yields to the event loop after every tick, as a live
   * connection does, so async actions started inside a tick (equip, dig,
   * place) settle before the next one instead of after the whole run.
   */
  async runAsync(ticks: number, until?: () => boolean): Promise<number> {
    for (let i = 0; i < ticks; i++) {
      this.step()
      await new Promise<void>((resolve) => setImmediate(resolve))
      if (until?.()) return i + 1
    }
    return ticks
  }

  private tickMobs(): void {
    if (this.health <= 0) return // a dead body is left alone
    const me = this.entity.position
    for (const m of Object.values(this.entities) as SimMob[]) {
      if (!m.isValid) continue
      if (m.name === 'arrow') {
        this.tickArrow(m)
        continue
      }
      if (m.name === 'item') {
        this.tickItem(m)
        continue
      }
      if (ANIMALS[m.name]) {
        this.tickAnimal(m)
        continue
      }
      if (m.hurtTicks > 0) m.hurtTicks--
      if (m.attackCooldown > 0) m.attackCooldown--
      const dx = me.x - m.position.x
      const dz = me.z - m.position.z
      const d = Math.hypot(dx, dz)
      // zombies chase at walking speed; skeletons hold their range; players walk up if they mean to fight; plus decaying knockback
      let speed = d > 0.9 ? 0.115 : 0
      if (m.name === 'player') speed = m.aggressive && d > 2.4 ? 0.2 : 0
      if (m.name === 'creeper') speed = d > 1.2 ? CREEPER.speed : 0
      if (m.name === 'skeleton') speed = d < SKELETON.near ? -SKELETON.speed : d > SKELETON.far ? SKELETON.speed : 0
      let nx = m.position.x + (d > 0 ? (dx / d) * speed : 0) + m.velocity.x
      let nz = m.position.z + (d > 0 ? (dz / d) * speed : 0) + m.velocity.z
      m.velocity.x *= 0.6
      m.velocity.z *= 0.6
      const ny = this.surfaceAt(nx, nz, m.position.y)
      if (ny === null || ny - m.position.y > 1.01) {
        nx = m.position.x
        nz = m.position.z
      } else m.position.y = ny
      m.position.x = nx
      m.position.z = nz
      if (m.name === 'creeper') {
        this.tickCreeper(m, Math.hypot(me.x - m.position.x, me.y - m.position.y, me.z - m.position.z))
        continue
      }
      if (m.name === 'skeleton') {
        this.tickSkeleton(m)
        continue
      }
      const player = m.name === 'player'
      if (player && !m.aggressive) continue
      if (d < (player ? 2.8 : 1.6) && Math.abs(me.y - m.position.y) < 1.5 && m.attackCooldown === 0) {
        const dmg = player ? (m.damage ?? 4) : 3
        this.health -= dmg
        this.damageTaken += dmg
        m.attackCooldown = player ? 12 : 20
        this.emit('hurtBy', m)
        if (this.health <= 0) this.emit('death')
      }
    }
  }

  private tickCreeper(m: SimMob, d: number): void {
    if (d < CREEPER.startRange) m.swellDir = 1
    else if (d > CREEPER.stopRange) m.swellDir = -1
    m.swell = Math.max(0, Math.min(CREEPER.fuseTicks, (m.swell ?? 0) + (m.swellDir ?? -1)))
    m.fuse = m.swell / CREEPER.fuseTicks
    if (m.swell < CREEPER.fuseTicks) return
    // vanilla explosion damage (normal difficulty, full exposure)
    const impact = 1 - d / (2 * CREEPER.power)
    if (impact > 0) {
      const dmg = ((impact * impact + impact) / 2) * 7 * (2 * CREEPER.power) + 1
      this.health -= dmg
      this.damageTaken += dmg
      this.explosions.push({ tick: this.tickCount, distance: d, damage: dmg })
      if (this.health <= 0) this.emit('death')
    } else this.explosions.push({ tick: this.tickCount, distance: d, damage: 0 })
    this.remove(m, false)
  }

  /**
   * Vanilla AbstractSkeleton.performRangedAttack: the arrow leaves at eye
   * height - 0.1 and is aimed at a third of the target's height, lifted by
   * 0.2 x horizontal distance to cancel the drop; plus a little deterministic spread.
   */
  private tickSkeleton(m: SimMob): void {
    m.reload = (m.reload ?? 20) - 1
    if (m.reload > 0) return
    m.reload = SKELETON.reloadTicks
    const me = this.entity.position
    const from = m.position.offset(0, 1.74 - 0.1, 0)
    const dx = me.x - from.x
    const dz = me.z - from.z
    const dy = me.y + 1.8 / 3 - from.y + Math.hypot(dx, dz) * 0.2
    const len = Math.hypot(dx, dy, dz) || 1
    const spread = 0.0075 * 6 * Math.sin(this.tickCount * 12.9898 + m.id) // inaccuracy 6 (normal)
    this.spawnArrow(from, { x: (dx / len + spread) * SKELETON.arrowSpeed, y: (dy / len) * SKELETON.arrowSpeed, z: (dz / len - spread) * SKELETON.arrowSpeed })
  }

  private tickArrow(a: SimMob): void {
    if (a.stuck) return
    const p0 = a.position.clone()
    const p1 = p0.plus(a.velocity)
    const me = this.entity.position
    const box = { minX: me.x - 0.3, maxX: me.x + 0.3, minY: me.y, maxY: me.y + 1.8, minZ: me.z - 0.3, maxZ: me.z + 0.3 }
    for (let s = 0; s <= 8; s++) {
      const t = s / 8
      const x = p0.x + (p1.x - p0.x) * t
      const y = p0.y + (p1.y - p0.y) * t
      const z = p0.z + (p1.z - p0.z) * t
      if (x > box.minX - 0.25 && x < box.maxX + 0.25 && y > box.minY - 0.25 && y < box.maxY + 0.25 && z > box.minZ - 0.25 && z < box.maxZ + 0.25) {
        this.health -= 4
        this.damageTaken += 4
        this.remove(a, false)
        return
      }
      const st = this.world.stateAt(Math.floor(x), Math.floor(y), Math.floor(z))
      if (st > 0 && this.Block.fromStateId(st, 0).boundingBox === 'block') {
        a.stuck = true
        a.velocity.set(0, 0, 0)
        return
      }
    }
    a.position = p1
    a.velocity.x *= 0.99
    a.velocity.y = a.velocity.y * 0.99 - 0.05
    a.velocity.z *= 0.99
    if (a.position.y < -64) this.remove(a, false)
  }

  private surfaceAt(x: number, z: number, nearY: number): number | null {
    const fx = Math.floor(x)
    const fz = Math.floor(z)
    for (let y = Math.floor(nearY) + 1; y >= Math.floor(nearY) - 3; y--) {
      const below = this.world.stateAt(fx, y - 1, fz)
      const here = this.world.stateAt(fx, y, fz)
      if (below > 0 && this.Block.fromStateId(below, 0).boundingBox === 'block' && (here <= 0 || this.Block.fromStateId(here, 0).boundingBox === 'empty')) return y
    }
    return null
  }

  private tickAnimal(m: SimMob): void {
    if (m.hurtTicks > 0) m.hurtTicks--
    const me = this.entity.position
    let dx = 0
    let dz = 0
    if ((m.panic ?? 0) > 0) {
      m.panic!--
      // away from the player, veering a little so it is not a straight line
      const ax = m.position.x - me.x
      const az = m.position.z - me.z
      const d = Math.hypot(ax, az) || 1
      const veer = Math.sin((this.tickCount + m.id * 7) / 9) * 0.6
      dx = ((ax / d) * Math.cos(veer) - (az / d) * Math.sin(veer)) * ANIMAL.panicSpeed
      dz = ((ax / d) * Math.sin(veer) + (az / d) * Math.cos(veer)) * ANIMAL.panicSpeed
    } else {
      const heading = Math.floor((this.tickCount + m.id * 37) / 80) * 2.39996 + m.id
      dx = Math.cos(heading) * ANIMAL.wander
      dz = Math.sin(heading) * ANIMAL.wander
    }
    const nx = m.position.x + dx + m.velocity.x
    const nz = m.position.z + dz + m.velocity.z
    m.velocity.x *= 0.6
    m.velocity.z *= 0.6
    const ny = this.surfaceAt(nx, nz, m.position.y)
    // animals do not walk off ledges, into walls or through fences
    if (ny === null || Math.abs(ny - m.position.y) > 1.01 || this.isFence(nx, ny, nz)) return
    m.position.set(nx, ny, nz)
  }

  private isFence(x: number, y: number, z: number): boolean {
    const s = this.world.stateAt(Math.floor(x), Math.floor(y), Math.floor(z))
    return s > 0 && /(_fence|_wall)$/.test(this.Block.fromStateId(s, 0).name)
  }

  /** Vanilla pickup: the player's box grown by 1 sideways and 0.5 up and down, once the pickup delay has passed. */
  private tickItem(m: SimMob): void {
    // items fall until they rest on something solid (a felled trunk's logs drop down its column)
    const x = Math.floor(m.position.x)
    const z = Math.floor(m.position.z)
    let rest = Math.floor(m.position.y + 1e-3)
    while (rest > this.world.minY && !this.collides(x, rest - 1, z)) rest--
    if (m.position.y > rest + 1e-3) m.position.y = Math.max(rest, m.position.y - 0.5)
    if ((m.pickupDelay ?? 0) > 0) {
      m.pickupDelay!--
      return
    }
    const me = this.entity.position
    const dy = m.position.y - me.y
    if (Math.abs(m.position.x - me.x) < 1.3 && Math.abs(m.position.z - me.z) < 1.3 && dy > -0.5 && dy < 2.3) {
      // as much as fits; the rest stays on the ground
      const { taken } = this.take(m.item!.name, m.item!.count)
      if (taken === 0) return
      this.pickups.push({ tick: this.tickCount, name: m.item!.name, count: taken })
      if (taken < m.item!.count) m.item!.count -= taken
      else this.remove(m, false)
    }
  }

  private collides(x: number, y: number, z: number): boolean {
    const st = this.world.stateAt(x, y, z)
    return st > 0 && this.Block.fromStateId(st, 0).boundingBox === 'block'
  }

  spawnItem(name: string, count: number, at: Vec3): SimMob {
    const id = this.nextId++
    const it: SimMob = { id, name: 'item', type: 'object', position: at.clone(), velocity: new Vec3(0, 0, 0), height: 0.25, width: 0.25, health: 1, isValid: true, hurtTicks: 0, attackCooldown: 0, item: { name, count }, pickupDelay: 10 }
    this.entities[id] = it
    return it
  }

  private remove(m: SimMob, died: boolean): void {
    m.isValid = false
    delete this.entities[m.id]
    if (m.username) delete this.players[m.username]
    if (died) this.emit('entityDead', m)
    this.emit('entityGone', m)
  }

  /* --------------------------- BotBody API --------------------------- */

  setControlState(control: ControlState, state: boolean): void {
    if (this.controlState[control] === state) return
    this.controlState[control] = state
    if (control === 'jump' && state) this.jumpQueued = true
  }
  getControlState(control: ControlState): boolean {
    return this.controlState[control]
  }
  clearControlStates(): void {
    for (const k of Object.keys(this.controlState) as ControlState[]) this.controlState[k] = false
  }

  async look(yaw: number, pitch: number): Promise<void> {
    this.entity.yaw = yaw
    this.entity.pitch = pitch
  }
  async lookAt(p: Vec3): Promise<void> {
    const d = p.minus(this.entity.position.offset(0, 1.62, 0))
    this.entity.yaw = Math.atan2(-d.x, -d.z)
    this.entity.pitch = Math.atan2(d.y, Math.hypot(d.x, d.z))
  }

  attack(target: SimMob): void {
    const eye = this.entity.position.offset(0, 1.62, 0)
    const hw = target.width / 2
    const cx = Math.max(target.position.x - hw, Math.min(eye.x, target.position.x + hw))
    const cy = Math.max(target.position.y, Math.min(eye.y, target.position.y + target.height))
    const cz = Math.max(target.position.z - hw, Math.min(eye.z, target.position.z + hw))
    if (Math.hypot(eye.x - cx, eye.y - cy, eye.z - cz) > 3.0 + 1e-6) {
      this.outOfReachAttacks++
      this.serverAttackTicker = 0
      return
    }
    const speed = attackSpeedOf(this.heldItem?.name)
    const strength = attackStrength(this.serverAttackTicker, speed)
    this.serverAttackTicker = 0
    const sprinting = this.controlState.sprint && this.controlState.forward
    const crit = strength > 0.9 && this.fallDistance > 0 && !this.entity.onGround && !this.entity.isInWater && !sprinting
    const base = WEAPON_DAMAGE[this.heldItem?.name ?? ''] ?? 1
    const damage = base * (0.2 + strength * strength * 0.8) * (crit ? 1.5 : 1)
    const ignored = target.hurtTicks > 0
    this.hits.push({ tick: this.tickCount, strength, crit, damage, ignored })
    if (ignored) return
    target.health -= damage
    target.hurtTicks = 10
    const dx = target.position.x - this.entity.position.x
    const dz = target.position.z - this.entity.position.z
    const d = Math.hypot(dx, dz) || 1
    const kb = 0.4 + (sprinting ? 0.5 : 0)
    target.velocity.x += (dx / d) * kb
    target.velocity.z += (dz / d) * kb
    if (ANIMALS[target.name]) target.panic = ANIMAL.panicTicks
    if (target.health <= 0) {
      if (!target.baby) for (const [name, n] of ANIMALS[target.name]?.drops ?? []) this.spawnItem(name, n, target.position)
      this.remove(target, true)
    }
  }

  blockAt(pos: Vec3): Block | null {
    return this.physWorld.getBlock(pos)
  }

  async dig(block: Block): Promise<void> {
    const ms = block.digTime(this.heldItem?.type ?? null, false, false, false, [], {} as never)
    if (!Number.isFinite(ms)) throw new Error(`cannot dig ${block.name}`)
    const ticks = Math.max(1, Math.ceil(ms / 50))
    this.targetDigBlock = block
    await new Promise<void>((resolve, reject) => {
      let left = ticks
      const onTick = () => {
        if (--left <= 0) {
          this.off('physicsTick', onTick)
          this.digging = null
          resolve()
        }
      }
      this.digging = {
        reject: (e) => {
          this.off('physicsTick', onTick)
          reject(e)
        },
      }
      this.on('physicsTick', onTick)
    })
    this.targetDigBlock = null
    this.setBlock(block.position, 'air')
    if (!this.dropsOnDig) return
    const harvest = block.harvestTools as Record<string, boolean> | undefined
    if (harvest && !harvest[this.heldItem?.type ?? -1]) return // wrong tool: nothing drops
    for (const d of (block as unknown as { drops?: Array<number | { drop: number }> }).drops ?? []) {
      const name = this.data.items[typeof d === 'number' ? d : d.drop]?.name
      if (name) this.spawnItem(name, 1, block.position.offset(0.5, 0.2, 0.5))
    }
  }

  /** Throw a stack where it looks: it lands about two and a half blocks off and cannot be picked up for 2 seconds (vanilla). */
  async tossStack(item: SimItem): Promise<void> {
    await this.nextTick()
    if (this.inventory.slots[item.slot] !== item) throw new Error(`no ${item.name} in slot ${item.slot}`)
    this.inventory.slots[item.slot] = null
    if (this.heldItem === item) this.heldItem = null
    const yaw = this.entity.yaw
    const at = this.entity.position.offset(-Math.sin(yaw) * 2.5, 0.2, -Math.cos(yaw) * 2.5)
    this.spawnItem(item.name, item.count, at).pickupDelay = 40
    this.tossed.push({ tick: this.tickCount, name: item.name, count: item.count, at })
  }

  stopDigging(): void {
    this.digging?.reject(new Error('digging aborted'))
    this.digging = null
    this.targetDigBlock = null
  }

  async placeBlock(reference: Block, face: Vec3): Promise<void> {
    const item = this.heldItem
    if (!item || !this.data.blocksByName[item.name]) throw new Error(`holding ${item?.name ?? 'nothing'} (not a block)`)
    const dest = reference.position.plus(face)
    const p = this.entity.position
    const overlaps = dest.x + 1 > p.x - 0.3 && dest.x < p.x + 0.3 && dest.z + 1 > p.z - 0.3 && dest.z < p.z + 0.3 && dest.y + 1 > p.y && dest.y < p.y + 1.8
    if (overlaps) throw new Error('placement would intersect the player')
    const eye = p.offset(0, 1.62, 0)
    if (eye.distanceTo(dest.offset(0.5, 0.5, 0.5)) > 5.5) throw new Error('placement out of reach')
    await this.nextTick()
    this.setBlock(dest, item.name)
    item.count--
    if (item.count <= 0) {
      this.inventory.slots[item.slot] = null
      this.heldItem = null
    }
  }

  /** Health comes back with a full food bar (off by default: most scenarios count damage). */
  regen = false

  /** Ticks an item change takes. The mod body needs a few to swap one in from the main inventory. */
  equipTicks = 1

  async equip(item: SimItem): Promise<void> {
    const ticks = this.heldItem?.name === item.name ? 1 : this.equipTicks
    for (let i = 0; i < ticks; i++) await this.nextTick()
    this.heldItem = item
  }

  setBlock(pos: Vec3, name: string): void {
    const old = this.blockAt(pos)
    this.world.set(pos.x, pos.y, pos.z, name)
    this.emit('blockUpdate', old, this.blockAt(pos))
  }

  private nextTick(): Promise<void> {
    return new Promise((resolve) => this.once('physicsTick', resolve))
  }

  // not simulated: crafting, smelting, block search
  /** Eating takes 32 ticks; then the food points land and one item is used up. */
  async consume(): Promise<void> {
    const item = this.heldItem
    const food = item ? (this.data.foodsByName as Record<string, { foodPoints: number }>)[item.name] : undefined
    if (!item || !food) throw new Error(`holding ${item?.name ?? 'nothing'}, which is not food`)
    for (let i = 0; i < 32; i++) await this.nextTick()
    this.food = Math.min(20, this.food + food.foodPoints)
    this.meals.push({ tick: this.tickCount, name: item.name, food: this.food })
    item.count--
    if (item.count <= 0) {
      this.inventory.slots[item.slot] = null
      this.heldItem = null
    }
  }
  async craft(): Promise<void> {
    throw new Error('craft not simulated')
  }
  recipesFor(): never[] {
    return []
  }
  /** Block search (findBlock / findBlocks). Off by default: most scenarios hand the agent its target. */
  blockSearch = false
  private readonly typeOfState = new Map<number, number>()

  findBlocks(opts: { matching: number | number[]; maxDistance?: number; count?: number; point?: Vec3 }): Vec3[] {
    if (!this.blockSearch) return []
    const at = opts.point ?? this.entity.position
    const max = opts.maxDistance ?? 16
    const ids = new Set([opts.matching].flat())
    const found: Array<{ p: Vec3; d: number }> = []
    for (const v of this.world.voxelsNear(Math.floor(at.x), Math.floor(at.z), max)) {
      let type = this.typeOfState.get(v.state)
      if (type === undefined) this.typeOfState.set(v.state, (type = this.Block.fromStateId(v.state, 0).type))
      if (!ids.has(type)) continue
      const p = new Vec3(v.x, v.y, v.z)
      const d = p.offset(0.5, 0.5, 0.5).distanceTo(at)
      if (d <= max) found.push({ p, d })
    }
    return found.sort((a, b) => a.d - b.d).slice(0, opts.count ?? 1).map((f) => f.p)
  }

  findBlock(opts: { matching: number | number[]; maxDistance?: number; point?: Vec3 }): Block | null {
    const p = this.findBlocks({ ...opts, count: 1 })[0]
    return p ? this.blockAt(p) : null
  }

  /** Typed view for the agent. */
  asBody(): BotBody {
    return this as unknown as BotBody
  }
}
