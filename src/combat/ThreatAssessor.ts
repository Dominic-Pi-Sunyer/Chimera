export interface V3 {
  x: number
  y: number
  z: number
}

/** The subset of a prismarine-entity Entity the threat model reads. */
export interface EntityLike {
  id: number
  name?: string
  type?: string
  position: V3
  velocity: V3
  height?: number
  width?: number
  isValid?: boolean
}

export interface MobProfile {
  /** Do not melee: run (warden, or anything we cannot win against). */
  flee?: boolean
  /** Override the APF reach band. */
  rMin?: number
  rMax?: number
  /** Back off for this many ticks after each hit. */
  retreatAfterHit?: number
  /** Explodes: hit from just outside its fuse range, and run once it starts to swell (creepers). */
  explodes?: boolean
  /** A passive animal hunted on purpose: chase it down; it never fights back. */
  prey?: boolean
  /** Attacks from range: close the distance at a sprint. */
  ranged?: boolean
  /** Another player: only ever fought when named (a duel) or after it hit us; backs off to eat when low. */
  player?: boolean
}

/**
 * Mobs that attack on sight. Endermen, piglins and zombified piglins are
 * deliberately absent: they are neutral until provoked and attacking them
 * starts a fight the bot did not need.
 */
export const HOSTILE_PROFILES: Readonly<Record<string, MobProfile>> = {
  zombie: {}, husk: {}, drowned: {}, zombie_villager: {},
  skeleton: { ranged: true }, stray: { ranged: true }, bogged: { ranged: true },
  spider: {}, cave_spider: {},
  creeper: { rMin: 3.1, rMax: 3.3, explodes: true },
  witch: { ranged: true },
  slime: {}, magma_cube: {},
  phantom: {},
  pillager: { ranged: true }, vindicator: {}, evoker: {}, vex: {},
  blaze: { ranged: true }, ghast: { ranged: true, flee: true },
  hoglin: {}, zoglin: {}, piglin_brute: {},
  wither_skeleton: {},
  silverfish: {}, endermite: {},
  guardian: { ranged: true }, elder_guardian: { flee: true },
  shulker: { ranged: true },
  breeze: { ranged: true },
  ravager: { flee: true },
  warden: { flee: true },
  creaking: { flee: true },
}

/** Per-tick kinematics for projectiles: vanilla moves first, then applies drag, then gravity. */
const PROJECTILE_PHYSICS: Readonly<Record<string, { drag: number; gravity: number; halfSize: number }>> = {
  arrow: { drag: 0.99, gravity: 0.05, halfSize: 0.25 },
  spectral_arrow: { drag: 0.99, gravity: 0.05, halfSize: 0.25 },
  trident: { drag: 0.99, gravity: 0.05, halfSize: 0.25 },
  llama_spit: { drag: 0.99, gravity: 0.06, halfSize: 0.125 },
  small_fireball: { drag: 1, gravity: 0, halfSize: 0.16 },
  fireball: { drag: 1, gravity: 0, halfSize: 0.5 },
  dragon_fireball: { drag: 1, gravity: 0, halfSize: 0.5 },
  wither_skull: { drag: 1, gravity: 0, halfSize: 0.16 },
  shulker_bullet: { drag: 1, gravity: 0, halfSize: 0.16 },
  wind_charge: { drag: 1, gravity: 0, halfSize: 0.16 },
  breeze_wind_charge: { drag: 1, gravity: 0, halfSize: 0.16 },
}

export interface Aabb {
  minX: number
  minY: number
  minZ: number
  maxX: number
  maxY: number
  maxZ: number
}

export function playerBox(feet: V3, inflate = 0): Aabb {
  return {
    minX: feet.x - 0.3 - inflate,
    minY: feet.y - inflate,
    minZ: feet.z - 0.3 - inflate,
    maxX: feet.x + 0.3 + inflate,
    maxY: feet.y + 1.8 + inflate,
    maxZ: feet.z + 0.3 + inflate,
  }
}

/** Slab test: does the segment p0 -> p1 intersect the box? */
export function segmentHitsBox(p0: V3, p1: V3, b: Aabb): boolean {
  let t0 = 0
  let t1 = 1
  const d = [p1.x - p0.x, p1.y - p0.y, p1.z - p0.z]
  const o = [p0.x, p0.y, p0.z]
  const lo = [b.minX, b.minY, b.minZ]
  const hi = [b.maxX, b.maxY, b.maxZ]
  for (let a = 0; a < 3; a++) {
    if (Math.abs(d[a]) < 1e-12) {
      if (o[a] < lo[a] || o[a] > hi[a]) return false
      continue
    }
    let ta = (lo[a] - o[a]) / d[a]
    let tb = (hi[a] - o[a]) / d[a]
    if (ta > tb) [ta, tb] = [tb, ta]
    t0 = Math.max(t0, ta)
    t1 = Math.min(t1, tb)
    if (t0 > t1) return false
  }
  return true
}

/**
 * Forward-simulate a projectile for up to maxTicks and return the first tick
 * whose motion segment crosses the (inflated) player box, or -1.
 */
export function predictImpact(pos: V3, vel: V3, kind: string, feet: V3, maxTicks = 10, margin = 0.2): number {
  const phys = PROJECTILE_PHYSICS[kind]
  if (!phys) return -1
  const box = playerBox(feet, phys.halfSize + margin)
  let p = { ...pos }
  let vx = vel.x
  let vy = vel.y
  let vz = vel.z
  for (let t = 1; t <= maxTicks; t++) {
    const next = { x: p.x + vx, y: p.y + vy, z: p.z + vz }
    if (segmentHitsBox(p, next, box)) return t
    p = next
    vx *= phys.drag
    vy = vy * phys.drag - phys.gravity
    vz *= phys.drag
  }
  return -1
}

export interface HostileThreat {
  id: number
  name: string
  distance: number
  position: V3
  los: boolean
  profile: MobProfile
}

export interface ProjectileThreat {
  id: number
  name: string
  impactTick: number
  position: V3
  velocity: V3
}

export interface ThreatPicture {
  hostiles: HostileThreat[] // sorted by distance
  projectiles: ProjectileThreat[] // only those predicted to hit within the horizon
}

interface Track {
  seen: V3
  pos: V3
  vel: V3
  /** Ticks since the server last moved this entity. */
  age: number
}

/** Arrows are re-synced at least every 20 ticks while moving; older estimates are presumed stuck. */
const MAX_DEAD_RECKON_TICKS = 20
/** Below this speed (blocks/tick) a projectile is lying in the ground, not flying. */
const MIN_FLIGHT_SPEED = 0.1

/**
 * Builds the threat picture each tick. Mineflayer does not simulate
 * non-player entities between server updates, and arrows are only re-synced
 * occasionally, so projectiles are dead-reckoned here exactly like the
 * vanilla client does: snap to the server position when it changes, otherwise
 * integrate one tick of drag + gravity.
 */
export class ThreatAssessor {
  private readonly tracks = new Map<number, Track>()

  constructor(
    readonly scanRadius = 24,
    readonly projectileHorizon = 10,
  ) {}

  assess(self: V3, entities: Iterable<EntityLike>, selfId: number, los?: (to: V3, height: number) => boolean): ThreatPicture {
    const hostiles: HostileThreat[] = []
    const projectiles: ProjectileThreat[] = []
    const alive = new Set<number>()
    for (const e of entities) {
      if (e.id === selfId || e.isValid === false || !e.name) continue
      const dx = e.position.x - self.x
      const dy = e.position.y - self.y
      const dz = e.position.z - self.z
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz)
      if (dist > this.scanRadius) continue

      const profile = HOSTILE_PROFILES[e.name]
      if (profile) {
        hostiles.push({ id: e.id, name: e.name, distance: dist, position: e.position, los: los ? los(e.position, e.height ?? 1.8) : true, profile })
        continue
      }
      if (PROJECTILE_PHYSICS[e.name]) {
        alive.add(e.id)
        const t = this.deadReckon(e)
        const speed = Math.hypot(t.vel.x, t.vel.y, t.vel.z)
        if (t.age > MAX_DEAD_RECKON_TICKS || speed < MIN_FLIGHT_SPEED) continue
        const impact = predictImpact(t.pos, t.vel, e.name, self, this.projectileHorizon)
        if (impact > 0) projectiles.push({ id: e.id, name: e.name, impactTick: impact, position: { ...t.pos }, velocity: { ...t.vel } })
      }
    }
    for (const id of this.tracks.keys()) if (!alive.has(id)) this.tracks.delete(id)
    hostiles.sort((a, b) => a.distance - b.distance)
    projectiles.sort((a, b) => a.impactTick - b.impactTick)
    return { hostiles, projectiles }
  }

  private deadReckon(e: EntityLike): Track {
    let t = this.tracks.get(e.id)
    const moved = !t || t.seen.x !== e.position.x || t.seen.y !== e.position.y || t.seen.z !== e.position.z
    if (!t || moved) {
      t = { seen: { ...e.position }, pos: { ...e.position }, vel: { ...e.velocity }, age: 0 }
      this.tracks.set(e.id, t)
      return t
    }
    t.age++
    const phys = PROJECTILE_PHYSICS[e.name!]
    t.pos.x += t.vel.x
    t.pos.y += t.vel.y
    t.pos.z += t.vel.z
    t.vel.x *= phys.drag
    t.vel.y = t.vel.y * phys.drag - phys.gravity
    t.vel.z *= phys.drag
    return t
  }
}
