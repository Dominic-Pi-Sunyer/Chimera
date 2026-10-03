import { BlockClass, type BlockClassifier } from './BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'

/**
 * Voxel DDA (Amanatides & Woo) between two points. Returns false as soon as
 * the segment enters a solid voxel (start and end voxels excluded, so eye and
 * target positions inside partial blocks do not count). Unloaded voxels count
 * as blocking.
 */
export function hasLineOfSight(
  source: VoxelSource,
  classifier: BlockClassifier,
  from: { x: number; y: number; z: number },
  to: { x: number; y: number; z: number },
): boolean {
  let x = Math.floor(from.x)
  let y = Math.floor(from.y)
  let z = Math.floor(from.z)
  const ex = Math.floor(to.x)
  const ey = Math.floor(to.y)
  const ez = Math.floor(to.z)
  const dx = to.x - from.x
  const dy = to.y - from.y
  const dz = to.z - from.z
  const sx = Math.sign(dx)
  const sy = Math.sign(dy)
  const sz = Math.sign(dz)
  const tdx = dx !== 0 ? Math.abs(1 / dx) : Infinity
  const tdy = dy !== 0 ? Math.abs(1 / dy) : Infinity
  const tdz = dz !== 0 ? Math.abs(1 / dz) : Infinity
  let tmx = dx !== 0 ? (sx > 0 ? x + 1 - from.x : from.x - x) * tdx : Infinity
  let tmy = dy !== 0 ? (sy > 0 ? y + 1 - from.y : from.y - y) * tdy : Infinity
  let tmz = dz !== 0 ? (sz > 0 ? z + 1 - from.z : from.z - z) * tdz : Infinity
  for (let guard = 0; guard < 256; guard++) {
    if (tmx < tmy && tmx < tmz) {
      if (tmx > 1) break
      x += sx
      tmx += tdx
    } else if (tmy < tmz) {
      if (tmy > 1) break
      y += sy
      tmy += tdy
    } else {
      if (tmz > 1) break
      z += sz
      tmz += tdz
    }
    if (x === ex && y === ey && z === ez) return true
    const state = source.stateAt(x, y, z)
    if (state === -1) return false
    if (classifier.of(state) & BlockClass.SOLID) return false
  }
  return true
}
