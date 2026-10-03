import type { Entity } from 'prismarine-entity'
import { type ActionDispatcher, type BotBody, EYE_HEIGHT, type Lease, LeaseRevokedError, physicsFlags } from '../actuators/ActionDispatcher.ts'
import type { Blackboard, CompletionReason } from '../brain/Blackboard.ts'
import type { CombatPayload, ThreatPolicy } from '../brain/ModeDesignator.ts'
import { UNSAFE_FOOD } from '../brain/ItemKnowledge.ts'
import type { HostileThreat, MobProfile, V3 } from './ThreatAssessor.ts'
import { type ApfParams, computeField, DEFAULT_APF, vectorToControls, type Vec2 } from './PotentialFields.ts'
import { MELEE_REACH, type TimingManager } from './TimingManager.ts'
import { bestWeapon, HURT_TICKS } from './Weapons.ts'

export interface CombatDeps {
  bot: BotBody
  dispatcher: ActionDispatcher
  timing: TimingManager
  bb: Blackboard
  policy: ThreatPolicy
  /** Centres of lethal / ledge cells within a few blocks (from the current SurfaceMap). */
  hazards: () => Vec2[]
  /** Is there headroom for a jump right now? */
  canJump: () => boolean
  apf?: Partial<ApfParams>
  /** Run instead of fighting at or below this health (half-hearts). */
  fleeHealth?: number
  /** Can the eyes see this point (an entity's feet, and its height)? No hitting a player through a wall. */
  los?: (to: V3, height: number) => boolean
}

export type CombatResult = { done: false } | { done: true; reason: CompletionReason; detail?: Record<string, unknown> }

/** Give up dodging a shooter we cannot see after this many ticks. */
const EVADE_TICKS = 30
/** Ranged attackers further than the clear radius are still chased if visible within this. */
const RANGED_CHASE_RADIUS = 16
/** Keep this far from a swelling creeper: it calms down once its target is more than 7 blocks away. */
const BLAST_SAFE = 7.5
/** An arrow this close to impact outranks closing in: dodge first. */
const DODGE_FIRST_TICKS = 6
/** Extra strafe while closing on a distant archer: it aims where we are, not where we will be. */
const RANGED_APPROACH_STRAFE = 1.8
/** Inside this, stop weaving and sprint straight at an archer: it backs off, and dodging point-blank shots is hopeless. */
const RANGED_CHARGE = 6
/** A hunted animal that gets this far away has escaped. */
const PREY_CHASE_RADIUS = 24
/** Hunted animals bolt when hit: stay close enough to keep them in reach. */
const PREY: MobProfile = { prey: true, rMin: 1.2, rMax: 2.2 }
/** Another player: just inside the 3-block reach, strafing, with crits. */
const PLAYER: MobProfile = { player: true, rMin: 2.3, rMax: 2.8 }
/** How far it follows a player: one it was told to duel, and one that only hit it. */
const DUEL_CHASE_RADIUS = 32
const DEFEND_CHASE_RADIUS = 16
/** Fighting a player: back off to eat at this health (half-hearts), go back in at this one. */
const RECOVER_AT = 8
const RESUME_AT = 16
/** Back in after this long even if not fully healed, as long as it is above RECOVER_AT. */
const RECOVER_TICKS = 600
/** Out of food at this health: give up the fight. */
const GIVE_UP_AT = 4
/** Backing off to eat, this far away is far enough: running on would only lose the other player. */
const RECOVER_KEEP_AWAY = 10
/** Caught while backing off, it fights until the other player is this far off (each hit knocks them back). */
const CAUGHT_RELEASE = 5

type Item = NonNullable<BotBody['heldItem']>

/**
 * Micro-combat controller, ticked at 20 Hz by CombatMode.
 *
 * Every tick: pick/keep a target, aim at its hitbox centre, compute the APF
 * resultant and map it onto WASD in the frame of the yaw being set this
 * tick, then let TimingManager decide attack / jump-for-crit / wait. Sprint
 * is used only to close distance and is dropped before a crit, because
 * sprinting cancels critical hits.
 *
 * Per-mob tactics come from the threat profile: archers are approached at a
 * slant (they aim at where we stand), creepers are hit from just outside
 * their 3-block fuse range and abandoned for a few seconds whenever one
 * starts to swell, and no hit is wasted inside a mob's 10-tick hurt window
 * (which matters with fast weapons and bare hands). The best carried weapon
 * is drawn at the start of each engagement.
 */
export class CombatEngine {
  private targetId: number | null = null
  private primaryId: number | null = null
  private primaryDead = false
  private kills = 0
  private cause: CombatPayload['cause'] = 'hostile'
  private strafeSign: 1 | -1 = 1
  private flipCooldown = 0
  private retreat = 0
  private evade = 0
  private fled = false
  /** Running from a swelling creeper until its fuse resets (not the same as fleeing the fight). */
  private blastRetreat = false
  private ticks = 0
  private lastHit = { id: -1, tick: -Infinity }
  /** Where the target was last seen: drops land there. */
  private lastTargetAt: { x: number; y: number; z: number } | null = null
  private armed = false
  private equipping = false
  /** Fighting a player: ticks spent backing off to eat (0: fighting). */
  private recovering = 0
  private eating = false
  /** Backing off, but the other player caught up: fighting them off. */
  private caught = false
  private engagement = 0
  /** Measured descent for crit timing (see BodyState.fallTicks). */
  private lastY = Number.NaN
  private fallTicks = 0
  private readonly apf: ApfParams
  private readonly fleeHealth: number

  constructor(private readonly d: CombatDeps) {
    this.apf = { ...DEFAULT_APF, ...d.apf }
    this.fleeHealth = d.fleeHealth ?? 6
  }

  start(payload: CombatPayload): void {
    this.targetId = payload.targetId ?? null
    this.primaryId = this.targetId
    this.primaryDead = false
    this.kills = 0
    this.cause = payload.cause
    this.retreat = 0
    this.evade = 0
    this.fled = false
    this.lastY = Number.NaN
    this.fallTicks = 0
    this.blastRetreat = false
    this.lastHit = { id: -1, tick: -Infinity }
    this.armed = false
    this.equipping = false
    this.recovering = 0
    this.eating = false
    this.caught = false
    this.lastTargetAt = null
    this.engagement++
    this.strafeSign = Math.random() < 0.5 ? 1 : -1
  }

  /** Called by the agent on mineflayer's `entityDead` / `entityGone`. */
  noteEntityGone(id: number, died: boolean): void {
    if (id === this.primaryId && died) this.primaryDead = true
    if (id === this.targetId) {
      if (died) this.kills++
      this.targetId = null
    }
  }

  tick(lease: Lease): CombatResult {
    const { bot, bb, dispatcher, timing } = this.d
    const self = bot.entity
    this.ticks++
    this.fallTicks = !self.onGround && self.position.y < this.lastY - 1e-4 ? this.fallTicks + 1 : 0
    this.lastY = self.position.y
    if (!this.armed) this.drawWeapon(lease)
    const visible = bb.threats.hostiles.filter((h) => h.los)
    const near = visible.filter((h) => h.distance <= this.d.policy.clearRadius)
    const incoming = bb.threats.projectiles

    // hunting, or a fight with a player: the ordered target stays the target while it lives, unless a hostile comes close
    const prey = this.orderedTarget(visible)
    let target = prey?.target ?? (this.targetId !== null ? this.entity(this.targetId) : null)
    const tThreat = prey?.threat ?? (this.targetId !== null ? visible.find((h) => h.id === this.targetId) : undefined)
    if (target && !prey && (!tThreat || tThreat.distance > RANGED_CHASE_RADIUS)) target = null
    if (!target) {
      const next = near[0] ?? (incoming.length > 0 ? visible.find((h) => h.profile.ranged && h.distance <= RANGED_CHASE_RADIUS) : undefined)
      this.targetId = next?.id ?? null
      target = next ? this.entity(next.id) : null
      if (this.primaryId === null && next) this.primaryId = next.id
    }

    if (!target && near.length === 0) {
      if (incoming.length > 0 && this.evade++ < EVADE_TICKS) {
        this.dodgeOnly(lease)
        return { done: false }
      }
      dispatcher.setControls(lease, { forward: false, back: false, left: false, right: false, sprint: false, jump: false })
      const detail = { kills: this.kills, primaryId: this.primaryId, at: this.lastTargetAt }
      if (this.primaryDead || this.kills > 0) return { done: true, reason: 'TARGET_NEUTRALIZED', detail }
      if (this.fled) return { done: true, reason: 'FLED', detail }
      if (this.cause === 'projectile') return { done: true, reason: 'THREAT_EVADED', detail }
      return { done: true, reason: 'TARGET_LOST', detail }
    }
    if (!target) return { done: false }
    const threat = prey && target === prey.target ? prey.threat : visible.find((h) => h.id === target!.id)!
    this.lastTargetAt = { x: target.position.x, y: target.position.y, z: target.position.z }

    // creepers: back off while one is swelling nearby, come back once its fuse has reset
    if (threat.profile.explodes) {
      const swelling = this.fuseOf(target) > 0
      if (swelling && threat.distance < BLAST_SAFE) this.blastRetreat = true
      else if (!swelling) this.blastRetreat = false
    } else this.blastRetreat = false
    // a cow is no reason to run, whatever our health; against a player it backs off to eat instead
    const lowHealth = bot.health <= this.fleeHealth && !threat.profile.prey && !threat.profile.player
    if (threat.profile.player) {
      const gaveUp = this.recover(lease)
      if (gaveUp) return gaveUp
    }
    const fleeing = lowHealth || !!threat.profile.flee || this.retreat > 0 || this.blastRetreat
    // backing off to eat, but caught (cornered, or just outrun): turn and fight rather than take hits in the back
    if (this.recovering === 0) this.caught = false
    else if (!this.eating && !this.caught && this.reachDistance(target) <= MELEE_REACH) {
      this.caught = true
      this.armed = false // the food is in hand: the weapon first
    } else if (this.reachDistance(target) > CAUGHT_RELEASE) this.caught = false
    const flee = fleeing || (this.recovering > 0 && !this.caught)
    if (this.retreat > 0) this.retreat--
    if (fleeing && !this.retreat && !this.blastRetreat) this.fled = true

    // aim
    const tp = target.position
    const aimY = tp.y + (target.height ?? 1.8) * 0.5
    const dx = tp.x - self.position.x
    const dz = tp.z - self.position.z
    const yaw = flee ? Math.atan2(dx, dz) : Math.atan2(-dx, -dz) // flee: face away so forward = away
    const pitch = flee ? 0 : Math.atan2(aimY - (self.position.y + EYE_HEIGHT), Math.hypot(dx, dz))
    dispatcher.look(lease, yaw, pitch)

    // movement field
    const rMin = threat.profile.rMin ?? this.apf.rMin
    const rMax = threat.profile.rMax ?? this.apf.rMax
    const hazards = this.d.hazards()
    const ranged = !!threat.profile.ranged
    const urgent = incoming.some((p) => p.impactTick <= DODGE_FIRST_TICKS)
    const dist = Math.hypot(dx, dz)
    // a bolting animal is run down the same way as an archer, at any range
    const charging = !flee && dist > rMax && ((ranged && dist <= RANGED_CHARGE) || !!threat.profile.prey)
    const approaching = ranged && !flee && dist > RANGED_CHARGE
    const field = computeField(
      {
        self: { x: self.position.x, z: self.position.z },
        target: { x: tp.x, z: tp.z },
        others: near.filter((h) => h.id !== target!.id).map((h) => ({ x: h.position.x, z: h.position.z })),
        hazards,
        projectiles: incoming.map((p) => ({ pos: { x: p.position.x, z: p.position.z }, vel: { x: p.velocity.x, z: p.velocity.z } })),
        strafeSign: this.strafeSign,
        flee,
        fleeStrafe: flee && ranged,
      },
      {
        ...this.apf,
        rMin,
        rMax,
        kAttract: charging ? this.apf.kAttract * 2 : urgent && !flee ? 0 : this.apf.kAttract,
        // never let a creeper creep inside its fuse range
        kInside: threat.profile.explodes ? 8 : this.apf.kInside,
        kTangent: approaching ? this.apf.kTangent * RANGED_APPROACH_STRAFE : charging ? 0 : this.apf.kTangent,
      },
    )
    this.maybeFlipStrafe(field.tangent, field.hazard)
    const keys = vectorToControls(field.x, field.z, yaw, this.apf.deadzone)

    const reach = this.reachDistance(target)
    const closing = !flee && keys.forward && (charging || field.distance > rMax + 1.5)
    // backing off to eat: out of reach is enough, so stand and heal there
    const resting = this.recovering > 0 && field.distance > RECOVER_KEEP_AWAY
    const body = {
      onGround: self.onGround,
      fallTicks: this.fallTicks,
      inWater: !!physicsFlags(bot).isInWater,
      onClimbable: false,
      // a real client reports whether it is actually sprinting (releasing the key does not stop a sprint)
      sprinting: (self as { isSprinting?: boolean }).isSprinting ?? dispatcher.appliedControls().sprint,
      canJump: this.d.canJump(),
    }
    // no jump-crits on creepers (the jump's delay lets one inside its fuse range), archers or prey (it slows the chase)
    const decision = flee || this.equipping || this.eating ? 'wait' : timing.decide(body, reach, { crits: !threat.profile.explodes && !ranged && !threat.profile.prey })
    const move = resting ? { forward: false, back: false, left: false, right: false } : keys
    dispatcher.setControls(lease, { ...move, sprint: !resting && (flee || closing), jump: !resting && flee && !!physicsFlags(bot).isCollidedHorizontally && self.onGround })

    const hurt = target.id === this.lastHit.id && this.ticks - this.lastHit.tick < HURT_TICKS
    // a player is hit only in plain view (the server does not check, so it would be a cheat)
    const inView = !threat.profile.player || (this.d.los?.(target.position, target.height ?? 1.8) ?? true)
    if (decision === 'attack' && reach <= MELEE_REACH && !hurt && inView) {
      dispatcher.attack(lease, target)
      timing.onAttack()
      this.lastHit = { id: target.id, tick: this.ticks }
      if (threat.profile.retreatAfterHit) this.retreat = threat.profile.retreatAfterHit
    } else if (decision === 'jump') {
      dispatcher.jumpPulse(lease)
    }
    return { done: false }
  }

  stop(): void {
    this.targetId = null
  }

  /**
   * The animal this engagement was ordered to hunt, or the player it duels or
   * fights back against, as a pseudo-threat, while it lives and is in range.
   * A hostile within the engage radius takes priority: the hunt or fight
   * resumes once it is dealt with.
   */
  private orderedTarget(visible: HostileThreat[]): { target: Entity; threat: HostileThreat } | null {
    const profile = this.cause === 'ordered' ? PREY : this.cause === 'duel' || this.cause === 'defend' ? PLAYER : null
    if (!profile || this.primaryId === null || this.primaryDead) return null
    if (visible.some((h) => h.distance <= this.d.policy.engageRadius)) return null
    const e = this.entity(this.primaryId)
    if (!e) return null
    const s = this.d.bot.entity.position
    const distance = Math.hypot(e.position.x - s.x, e.position.y - s.y, e.position.z - s.z)
    const chase = profile === PREY ? PREY_CHASE_RADIUS : this.cause === 'duel' ? DUEL_CHASE_RADIUS : DEFEND_CHASE_RADIUS
    if (distance > chase) return null
    this.targetId = e.id
    const name = (e as { username?: string }).username ?? e.name ?? 'animal'
    return { target: e, threat: { id: e.id, name, distance, position: e.position, los: true, profile } }
  }

  /**
   * Low on health against a player: back off and eat, and go back in once
   * healed (or after a while, if no longer low). Out of food it gives up the
   * fight (what it returns then).
   */
  private recover(lease: Lease): CombatResult | null {
    const { bot, bb } = this.d
    const food = this.bestFood()
    if (this.recovering === 0) {
      if (bot.health > RECOVER_AT) return null
      if (!food) return this.giveUp(lease)
      bb.info(`low on health (${bot.health}): backing off to eat`)
    }
    this.recovering++
    if (bot.health >= RESUME_AT || (this.recovering > RECOVER_TICKS && bot.health > RECOVER_AT)) {
      bb.info(`healed to ${bot.health}: back in`)
      this.recovering = 0
      this.armed = false // the food is in hand: draw the weapon again
      return null
    }
    if (!food && !this.eating && bot.health <= GIVE_UP_AT) return this.giveUp(lease)
    // golden apples can be eaten on a full stomach; anything else needs room
    if (food && !this.eating && (bot.food < 20 || /golden_apple$/.test(food.name))) this.eat(lease, food)
    return null
  }

  private giveUp(lease: Lease): CombatResult {
    this.d.dispatcher.setControls(lease, { forward: false, back: false, left: false, right: false, sprint: false, jump: false })
    return { done: true, reason: 'FLED', detail: { kills: this.kills, primaryId: this.primaryId, at: this.lastTargetAt, outOfFood: true } }
  }

  /** The best thing to eat mid-fight: golden apples first, then whatever fills most. */
  private bestFood(): Item | null {
    const foods = this.d.bot.registry.foodsByName ?? {}
    const score = (n: string) => (n === 'enchanted_golden_apple' ? 100 : n === 'golden_apple' ? 50 : (foods[n]?.foodPoints ?? 0))
    const edible = this.d.bot.inventory.items().filter((i) => foods[i.name] && !UNSAFE_FOOD.has(i.name))
    return edible.sort((a, b) => score(b.name) - score(a.name))[0] ?? null
  }

  /** Eat while backing off (movement carries on; eating only slows it). */
  private eat(lease: Lease, food: Item): void {
    const { bot, bb, dispatcher } = this.d
    const engagement = this.engagement
    this.eating = true
    ;(async () => {
      await dispatcher.equip(lease, food)
      lease.throwIfRevoked()
      await bot.consume()
    })()
      .catch((err: unknown) => {
        if (!(err instanceof LeaseRevokedError)) bb.warn(`could not eat ${food.name}: ${(err as Error).message}`)
      })
      .finally(() => {
        if (engagement === this.engagement) this.eating = false
      })
  }

  /** Switch to the best melee weapon carried, once per engagement; no swings until it is in hand. */
  private drawWeapon(lease: Lease): void {
    this.armed = true
    const { bot, dispatcher, bb } = this.d
    const best = bestWeapon(bot.inventory.items())
    if (!best || best.name === bot.heldItem?.name) return
    const engagement = this.engagement
    this.equipping = true
    dispatcher
      .equip(lease, best)
      .catch((err: unknown) => {
        if (!(err instanceof LeaseRevokedError)) bb.warn(`could not draw ${best.name}: ${(err as Error).message}`)
      })
      .finally(() => {
        if (engagement === this.engagement) this.equipping = false
      })
  }

  /**
   * Creeper fuse: bodies that know it report `fuse` (0..1, the sim and the
   * mod); for mineflayer, the swell direction in the entity metadata says
   * whether it is counting down.
   */
  private fuseOf(e: Entity): number {
    const f = (e as { fuse?: number }).fuse
    if (typeof f === 'number') return f
    const keys = (this.d.bot.registry.entitiesByName?.creeper as { metadataKeys?: string[] } | undefined)?.metadataKeys
    const i = keys?.indexOf('swell_dir') ?? -1
    return i >= 0 && (e as { metadata?: unknown[] }).metadata?.[i] === 1 ? 1 : 0
  }

  private dodgeOnly(lease: Lease): void {
    const { bot, bb, dispatcher } = this.d
    const self = bot.entity
    const field = computeField({
      self: { x: self.position.x, z: self.position.z },
      target: null,
      others: [],
      hazards: this.d.hazards(),
      projectiles: bb.threats.projectiles.map((p) => ({ pos: { x: p.position.x, z: p.position.z }, vel: { x: p.velocity.x, z: p.velocity.z } })),
      strafeSign: this.strafeSign,
    }, this.apf)
    dispatcher.setControls(lease, { ...vectorToControls(field.x, field.z, self.yaw, this.apf.deadzone), sprint: false, jump: false })
  }

  /** Flip the strafe direction when blocked, when it leads into a hazard, or occasionally to stay unpredictable. */
  private maybeFlipStrafe(tangent: Vec2, hazard: Vec2): void {
    if (this.flipCooldown > 0) {
      this.flipCooldown--
      return
    }
    const intoHazard = tangent.x * hazard.x + tangent.z * hazard.z < -0.5
    const blocked = !!physicsFlags(this.d.bot).isCollidedHorizontally
    if (intoHazard || blocked || Math.random() < 1 / 80) {
      this.strafeSign = this.strafeSign === 1 ? -1 : 1
      this.flipCooldown = 20
    }
  }

  /** Eye position to the nearest point of the target's hitbox: what the server checks against reach. */
  private reachDistance(target: Entity): number {
    const s = this.d.bot.entity.position
    const ex = s.x
    const ey = s.y + EYE_HEIGHT
    const ez = s.z
    const hw = (target.width ?? 0.6) / 2
    const p = target.position
    const cx = Math.max(p.x - hw, Math.min(ex, p.x + hw))
    const cy = Math.max(p.y, Math.min(ey, p.y + (target.height ?? 1.8)))
    const cz = Math.max(p.z - hw, Math.min(ez, p.z + hw))
    return Math.hypot(ex - cx, ey - cy, ez - cz)
  }

  private entity(id: number): Entity | null {
    const e = this.d.bot.entities[id]
    return e && e.isValid !== false ? e : null
  }

  get currentTarget(): number | null {
    return this.targetId
  }
}

