export interface Vec2 {
  x: number
  z: number
}

export interface ApfParams {
  /** Optimal reach band around the target (metres, centre to centre). */
  rMin: number
  rMax: number
  kAttract: number
  /** How hard to back off once inside rMin, per block of intrusion (capped at full speed). */
  kInside: number
  /** Strafe speed. Constant magnitude: it must not vanish inside the reach band. */
  kTangent: number
  /** Repulsion gain for non-target hostiles: F = k / d^2. */
  kRepel: number
  repelRadius: number
  /** Repulsion gain for hazard cells (lava, fire, drops). */
  kHazard: number
  hazardRadius: number
  /** Lateral push away from a projectile's predicted line. */
  kDodge: number
  /** Below this resultant magnitude, release all movement keys. */
  deadzone: number
}

export const DEFAULT_APF: ApfParams = {
  rMin: 2.4,
  rMax: 2.8,
  kAttract: 1.0,
  kInside: 1.0,
  kTangent: 0.6,
  kRepel: 4.0,
  repelRadius: 8,
  kHazard: 2.5,
  hazardRadius: 3,
  kDodge: 3.0,
  deadzone: 0.15,
}

export interface FieldInputs {
  self: Vec2
  target: Vec2 | null
  /** Other hostiles (the primary target excluded). */
  others: Vec2[]
  /** Centres of dangerous cells near the bot. */
  hazards: Vec2[]
  /** Incoming projectiles: current position and horizontal velocity. */
  projectiles?: Array<{ pos: Vec2; vel: Vec2 }>
  /** +1 circles counter-clockwise (seen from above), -1 clockwise. */
  strafeSign: 1 | -1
  /** Run away from the target instead of holding the reach band. */
  flee?: boolean
  /** Keep strafing while fleeing (an archer is harder to escape in a straight line). */
  fleeStrafe?: boolean
}

export interface FieldOutput {
  x: number
  z: number
  attract: Vec2
  tangent: Vec2
  repel: Vec2
  hazard: Vec2
  dodge: Vec2
  distance: number
}

/**
 * Artificial potential field for melee spacing:
 *   V = V_target + V_tangential + sum(k / d_i^2 * r_hat_i) + hazard + dodge
 *
 * V_target is a radial spring with a dead band at [rMin, rMax], pulling in
 * when far and pushing out when too close. The strafe vector is
 * u_hat x k_hat, the unit bearing crossed with up, rather than V_target x k_hat:
 * inside the band V_target is zero, so crossing it would stop the circling at
 * exactly the range where circling matters.
 */
export function computeField(inp: FieldInputs, p: ApfParams = DEFAULT_APF): FieldOutput {
  const attract = { x: 0, z: 0 }
  const tangent = { x: 0, z: 0 }
  const repel = { x: 0, z: 0 }
  const hazard = { x: 0, z: 0 }
  const dodge = { x: 0, z: 0 }
  let distance = Infinity

  if (inp.target) {
    const dx = inp.target.x - inp.self.x
    const dz = inp.target.z - inp.self.z
    distance = Math.hypot(dx, dz)
    if (distance > 1e-6) {
      const ux = dx / distance
      const uz = dz / distance
      if (inp.flee) {
        attract.x = -ux * p.kAttract * 2
        attract.z = -uz * p.kAttract * 2
        if (inp.fleeStrafe) {
          tangent.x = -uz * p.kTangent * inp.strafeSign
          tangent.z = ux * p.kTangent * inp.strafeSign
        }
      } else {
        let radial = 0
        if (distance > p.rMax) radial = Math.min(1, distance - p.rMax)
        else if (distance < p.rMin) radial = -Math.min(1, (p.rMin - distance) * p.kInside)
        attract.x = ux * radial * p.kAttract
        attract.z = uz * radial * p.kAttract
        // u x k_hat with k_hat = +Y, in the XZ plane: (ux, 0, uz) x (0, 1, 0) = (-uz, 0, ux)
        tangent.x = -uz * p.kTangent * inp.strafeSign
        tangent.z = ux * p.kTangent * inp.strafeSign
      }
    }
  }

  const push = (from: Vec2, k: number, radius: number, acc: Vec2) => {
    const rx = inp.self.x - from.x
    const rz = inp.self.z - from.z
    const d = Math.hypot(rx, rz)
    if (d > radius || d < 1e-6) return
    const dd = Math.max(d, 0.5)
    const mag = k / (dd * dd)
    acc.x += (rx / d) * mag
    acc.z += (rz / d) * mag
  }
  for (const o of inp.others) push(o, p.kRepel, p.repelRadius, repel)
  for (const h of inp.hazards) push(h, p.kHazard, p.hazardRadius, hazard)

  for (const pr of inp.projectiles ?? []) {
    const speed = Math.hypot(pr.vel.x, pr.vel.z)
    if (speed < 1e-6) continue
    const vx = pr.vel.x / speed
    const vz = pr.vel.z / speed
    // perpendicular offset of the bot from the projectile's line; dodge further along it
    const rx = inp.self.x - pr.pos.x
    const rz = inp.self.z - pr.pos.z
    const along = rx * vx + rz * vz
    let px = rx - along * vx
    let pz = rz - along * vz
    let pd = Math.hypot(px, pz)
    if (pd < 1e-3) {
      // dead centre: pick the perpendicular side
      px = -vz
      pz = vx
      pd = 1
    }
    dodge.x += (px / pd) * p.kDodge
    dodge.z += (pz / pd) * p.kDodge
  }

  return {
    x: attract.x + tangent.x + repel.x + hazard.x + dodge.x,
    z: attract.z + tangent.z + repel.z + hazard.z + dodge.z,
    attract,
    tangent,
    repel,
    hazard,
    dodge,
    distance,
  }
}

export interface MoveControls {
  forward: boolean
  back: boolean
  left: boolean
  right: boolean
}

/**
 * Map a world-frame horizontal vector onto WASD for a body facing `yaw`
 * (mineflayer convention: forward = (-sin yaw, -cos yaw), right =
 * (cos yaw, -sin yaw), matching prismarine-physics' applyHeading). The
 * direction is quantised into eight 45-degree sectors.
 */
export function vectorToControls(vx: number, vz: number, yaw: number, deadzone = DEFAULT_APF.deadzone): MoveControls {
  const sin = Math.sin(yaw)
  const cos = Math.cos(yaw)
  const f = vx * -sin + vz * -cos
  const s = vx * cos + vz * -sin
  const out = { forward: false, back: false, left: false, right: false }
  if (Math.hypot(f, s) < deadzone) return out
  const sector = Math.round(Math.atan2(s, f) / (Math.PI / 4)) // -4..4
  out.forward = sector >= -1 && sector <= 1
  out.back = Math.abs(sector) >= 3
  out.right = sector >= 1 && sector <= 3
  out.left = sector <= -1 && sector >= -3
  return out
}
