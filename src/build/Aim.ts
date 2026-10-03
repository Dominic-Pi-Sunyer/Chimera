import { EYE_HEIGHT } from '../actuators/ActionDispatcher.ts'

/**
 * Where to click to place a cell, and whether a look from some standing spot
 * would be honest and give the right block. Mirrors the mod's Placer: same
 * directions, same click points, same yaw/pitch bins, so the brain can choose
 * spots to stand from the masks the mod worked out.
 */

/** Neighbour directions in Minecraft's Direction order: down, up, north, south, west, east. */
export const DIRS: ReadonlyArray<readonly [number, number, number]> = [[0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [-1, 0, 0], [1, 0, 0]]
/** Option n 6 and 7: click the block already in the cell (a second slab), on its top or its bottom. */
export const SELF_UP = 6
export const SELF_DOWN = 7
/** How far away the mod clicks (survival block reach); stations keep a little margin under it. */
export const REACH = 4.5
const AT = [0.25, 0.5, 0.75]
const YAWS = 16
const PITCHES = 7

export interface P3 {
  x: number
  y: number
  z: number
}

/** One way to place a cell (from the mod's placeOptions). */
export interface PlaceOption {
  /** Neighbour direction (index into DIRS) whose face is clicked, or SELF_UP / SELF_DOWN. */
  n: number
  /** Click point on that face (0..2 each; see the mod's Placer.AT). */
  u: number
  v: number
  /** Per pitch band (7), a bit per yaw sector (16) in which the click gives the wanted block. */
  mask: number[]
  /** The neighbour is there now (otherwise this face would work once it is). */
  real: boolean
  /** The neighbour opens or toggles when clicked: hold sneak. */
  sneak?: boolean
}

export interface CellOptions {
  cell: number
  options: PlaceOption[]
}

/** The point the mod clicks for an option on cell `c`. */
export function hitPoint(c: P3, o: Pick<PlaceOption, 'n' | 'u' | 'v'>): P3 {
  // the top (or bottom) of a slab already in the cell
  if (o.n >= SELF_UP) return { x: c.x + 0.5, y: c.y + 0.5, z: c.z + 0.5 }
  const [dx, dy, dz] = DIRS[o.n]
  const p = { x: c.x + 0.5 + dx * 0.5, y: c.y + 0.5 + dy * 0.5, z: c.z + 0.5 + dz * 0.5 }
  if (dx !== 0) {
    p.z = c.z + AT[o.u]
    p.y = c.y + AT[o.v]
  } else if (dz !== 0) {
    p.x = c.x + AT[o.u]
    p.y = c.y + AT[o.v]
  } else {
    p.x = c.x + AT[o.u]
    p.z = c.z + AT[o.v]
  }
  return p
}

/** Outward normal of the clicked face (pointing at the eye of someone who can see it). */
export function faceNormal(n: number): readonly [number, number, number] {
  if (n === SELF_UP) return [0, 1, 0]
  if (n === SELF_DOWN) return [0, -1, 0]
  const [dx, dy, dz] = DIRS[n]
  return [-dx, -dy, -dz]
}

/** Minecraft look angles in degrees (yaw 0 = south, 90 = west; pitch positive = down), exactly as the mod computes them. */
export function mcLook(eye: P3, t: P3): { yaw: number; pitch: number } {
  const dx = t.x - eye.x
  const dy = t.y - eye.y
  const dz = t.z - eye.z
  return { yaw: (Math.atan2(dz, dx) * 180) / Math.PI - 90, pitch: -(Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI }
}

/** The mask cell a look falls in: yaw sector k (0..15) and pitch band j (0..6). */
export function lookBin(yaw: number, pitch: number): [number, number] {
  const k = ((Math.round(yaw / (360 / YAWS)) % YAWS) + YAWS) % YAWS
  const j = Math.max(0, Math.min(PITCHES - 1, Math.round((pitch + 90) / 30)))
  return [k, j]
}

function bit(mask: number[], j: number, k: number): boolean {
  if (j < 0 || j >= PITCHES) return true // beyond straight up/down: nothing to be off by
  return ((mask[j] >> (((k % YAWS) + YAWS) % YAWS)) & 1) === 1
}

/** Is the look in the mask? `robust`: its neighbouring sectors and bands are too, so being a little off still works. */
export function inMask(mask: number[], k: number, j: number, robust = false): boolean {
  if (!bit(mask, j, k)) return false
  return !robust || (bit(mask, j, k - 1) && bit(mask, j, k + 1) && bit(mask, j - 1, k) && bit(mask, j + 1, k))
}

export interface Aim {
  hit: P3
  distance: number
  /** In the mask with a margin to spare. */
  robust: boolean
}

/** Can someone with their eye at `eye` place cell `c` by clicking option `o`: in reach, the face turned toward them, the look in the mask? (Line of sight is checked separately.) */
export function aimFrom(eye: P3, c: P3, o: PlaceOption, reach = REACH - 0.2): Aim | null {
  const hit = hitPoint(c, o)
  const distance = Math.hypot(hit.x - eye.x, hit.y - eye.y, hit.z - eye.z)
  if (distance > reach) return null
  const [nx, ny, nz] = faceNormal(o.n)
  if ((eye.x - hit.x) * nx + (eye.y - hit.y) * ny + (eye.z - hit.z) * nz <= 0.05) return null
  const { yaw, pitch } = mcLook(eye, hit)
  const [k, j] = lookBin(yaw, pitch)
  if (!inMask(o.mask, k, j)) return null
  return { hit, distance, robust: inMask(o.mask, k, j, true) }
}

/** Eye position of someone standing on (feet block) `s`. */
export function eyeAt(s: P3): P3 {
  return { x: s.x + 0.5, y: s.y + EYE_HEIGHT, z: s.z + 0.5 }
}
