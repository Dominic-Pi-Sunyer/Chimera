import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SCENARIOS } from '../scripts/combat-sim.ts'
import { computeField, vectorToControls } from '../src/combat/PotentialFields.ts'
import { attackStrength, cooldownTicks, CRIT_FALL_TICKS, jumpArc, TimingManager } from '../src/combat/TimingManager.ts'
import { bestWeapon, meleeScore } from '../src/combat/Weapons.ts'

/** mulberry32: the engine's strafe choices use Math.random, seeded here so the scenarios are reproducible. */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const body = (o: Partial<Parameters<TimingManager['decide']>[0]> = {}) => ({ onGround: true, fallTicks: 0, inWater: false, onClimbable: false, sprinting: false, canJump: true, ...o })

describe('TimingManager', () => {
  it('matches 1.9+ cooldowns and charge', () => {
    expect(cooldownTicks(1.6)).toBe(12.5) // swords
    expect(cooldownTicks(0.9)).toBeCloseTo(22.2, 1) // iron axe
    expect(attackStrength(12, 1.6)).toBe(1)
    expect(attackStrength(0, 1.6)).toBeCloseTo(0.04)
  })

  it('opens the crit window only after measured descent', () => {
    const arc = jumpArc()
    // vy turns negative at the apex (tick 6); the body moves down on ticks 7 and 8, so crits start at 8
    expect(arc.fallStartTick).toBe(8)
    expect(arc.landTick).toBeGreaterThan(arc.fallStartTick)
    const t = new TimingManager()
    t.onHeldItem('iron_sword')
    t.ticksSinceReset = 20
    expect(t.canCrit(body({ onGround: false, fallTicks: CRIT_FALL_TICKS - 1 }))).toBe(false)
    expect(t.canCrit(body({ onGround: false, fallTicks: CRIT_FALL_TICKS }))).toBe(true)
    expect(t.canCrit(body({ onGround: false, fallTicks: 3, sprinting: true }))).toBe(false)
  })

  it('jumps on the ground, waits on the way up, strikes on the way down', () => {
    const t = new TimingManager()
    t.onHeldItem('iron_sword')
    t.ticksSinceReset = 20
    expect(t.decide(body(), 2.5)).toBe('jump')
    expect(t.decide(body({ onGround: false, fallTicks: 0 }), 2.5)).toBe('wait')
    expect(t.decide(body({ onGround: false, fallTicks: 2 }), 2.5)).toBe('attack')
    expect(t.decide(body(), 2.5, { crits: false })).toBe('attack')
    expect(t.decide(body(), 3.5)).toBe('wait') // out of reach
  })
})

describe('weapons', () => {
  it('ranks by sustained damage', () => {
    expect(meleeScore('iron_sword')).toBeGreaterThan(meleeScore('iron_axe'))
    expect(meleeScore('diamond_axe')).toBeGreaterThan(meleeScore('iron_pickaxe'))
    expect(bestWeapon([{ name: 'dirt' }, { name: 'iron_pickaxe' }, { name: 'stone_sword' }])?.name).toBe('stone_sword')
    expect(bestWeapon([{ name: 'dirt' }, { name: 'bread' }])).toBeNull()
  })
})

describe('potential field', () => {
  const at = (x: number) => computeField({ self: { x: 0, z: 0 }, target: { x, z: 0 }, others: [], hazards: [], strafeSign: 1 })
  it('pulls in when far, pushes out when close, only strafes inside the band', () => {
    expect(at(6).attract.x).toBeGreaterThan(0)
    expect(at(1.5).attract.x).toBeLessThan(0)
    expect(at(2.6).attract.x).toBe(0)
    expect(Math.abs(at(2.6).tangent.z)).toBeGreaterThan(0)
  })

  it('maps world vectors onto WASD in mineflayer yaw convention', () => {
    // yaw 0 faces -Z: moving toward -Z is forward, toward +X is right
    expect(vectorToControls(0, -1, 0)).toEqual({ forward: true, back: false, left: false, right: false })
    expect(vectorToControls(1, 0, 0)).toEqual({ forward: false, back: false, left: false, right: true })
    expect(vectorToControls(0, 0.01, 0)).toEqual({ forward: false, back: false, left: false, right: false })
  })
})

describe('combat scenarios (physics sim)', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(seeded(7))
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })
  const clean = (a: Awaited<ReturnType<(typeof SCENARIOS)['zombie']>>) => {
    expect(a.sim.hits.filter((h) => h.strength < 0.95)).toHaveLength(0)
    expect(a.sim.hits.filter((h) => h.ignored)).toHaveLength(0)
    expect(a.sim.outOfReachAttacks).toBe(0)
  }

  it('kills a zombie with timed crits and takes no damage', async () => {
    const a = await SCENARIOS.zombie()
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    clean(a)
    expect(a.sim.hits.filter((h) => h.crit).length).toBeGreaterThanOrEqual(2)
    expect(a.sim.damageTaken).toBe(0)
    expect(a.completions.at(-1)?.reason).toBe('TARGET_NEUTRALIZED')
  })

  it('handles three zombies at once', async () => {
    const a = await SCENARIOS.horde()
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    clean(a)
    expect(a.sim.damageTaken).toBeLessThanOrEqual(6)
  })

  it('kills a creeper without letting it explode', async () => {
    const a = await SCENARIOS.creeper()
    expect(a.sim.explosions).toHaveLength(0)
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    expect(a.sim.damageTaken).toBe(0)
  })

  it('closes on a skeleton and kills it', async () => {
    const a = await SCENARIOS.skeleton()
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    expect(a.sim.damageTaken).toBeLessThanOrEqual(12)
  })

  it('runs instead of fighting at low health', async () => {
    const a = await SCENARIOS.lowHealth()
    expect(a.completions.at(-1)?.reason).toBe('FLED')
    expect(a.sim.hits).toHaveLength(0)
    expect(a.sim.damageTaken).toBe(0)
  })

  it('never backs into lava', async () => {
    const a = await SCENARIOS.lava()
    expect(a.lavaTicks).toBe(0)
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
  })

  it('interrupts a walk, wins, then resumes the walk', async () => {
    const a = await SCENARIOS.interrupt()
    const order = a.completions.map((c) => `${c.mode}:${c.reason}`)
    expect(order[0]).toBe('COMBAT:TARGET_NEUTRALIZED')
    expect(['WAYFINDING:ARRIVED', 'WAYFINDING:CHUNK_EDGE_REACHED']).toContain(order[1])
  })

  it('does not waste fast punches inside the hurt window', async () => {
    const a = await SCENARIOS.bareHands()
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
    clean(a)
  })

  it('leaves the controls to the player while idle, but defends a running task', async () => {
    const a = await SCENARIOS.sharedBody()
    const firstFight = a.completions.find((c) => c.mode === 'COMBAT')
    expect(firstFight?.reason).toBe('TARGET_NEUTRALIZED')
    expect(firstFight!.tick).toBeGreaterThan(40) // nothing happened before the task started
    expect(a.sim.hits[0].tick).toBeGreaterThan(40)
  })

  it('draws the sword from the bag instead of fighting with a pickaxe', async () => {
    const a = await SCENARIOS.drawSword()
    expect(a.sim.heldItem?.name).toBe('iron_sword')
    expect(a.mobs.every((m) => !m.isValid)).toBe(true)
  })
})
