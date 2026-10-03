import { BlockClassifier } from '../src/perception/BlockClassifier.ts'
import { SyntheticLidar, type SurfaceMap } from '../src/perception/SyntheticLidar.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

export const VERSION = '1.21.4'
export const classifier = BlockClassifier.for(VERSION)

/** Ground level used by the heightmap helpers: solid top at 63, bot feet at 64. */
export const GROUND = 63

/** 16x16 heightmap filled with `h`; edit cells afterwards with hm[z][x] = ... */
export function flat(h = GROUND): Array<Array<number | null>> {
  return Array.from({ length: 16 }, () => Array.from({ length: 16 }, () => h))
}

/** Scan with the bot standing on cell (8, 8), which puts the window origin at (0, 0). */
export function scan(world: GridWorld, feetY = GROUND + 1): SurfaceMap {
  const lidar = new SyntheticLidar(world, classifier)
  return lidar.scan(8.5, feetY, 8.5)
}

export function worldFrom(hm: Array<Array<number | null>>): GridWorld {
  return GridWorld.fromHeightmap(hm, { floorY: 50 })
}

/**
 * Wall-clock micros per call of fn after a warm-up: the best of five batch
 * averages over n calls in total, so other work on a busy machine (or test
 * files running in parallel) does not fail a speed check.
 */
export function bench(fn: () => void, n = 2000): number {
  for (let i = 0; i < 200; i++) fn()
  const per = Math.max(1, Math.round(n / 5))
  let best = Infinity
  for (let b = 0; b < 5; b++) {
    const t0 = performance.now()
    for (let i = 0; i < per; i++) fn()
    best = Math.min(best, ((performance.now() - t0) * 1000) / per)
  }
  return best
}
