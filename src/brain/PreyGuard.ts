import type { BlockClassifier } from '../perception/BlockClassifier.ts'
import type { VoxelSource } from '../world/VoxelSource.ts'

/** What the guard reads from an entity. `named` / `leashed` / `baby` come from bodies that report them (the mod, the sim). */
export interface PreyLike {
  id: number
  name?: string
  position: { x: number; y: number; z: number }
  named?: boolean
  leashed?: boolean
  baby?: boolean
  /** mineflayer: raw entity metadata, decoded by key through minecraft-data. */
  metadata?: unknown[]
}

interface RegistryLike {
  entitiesByName?: Record<string, { metadataKeys?: string[] } | undefined>
}

/**
 * Blocks only players (or villagers) put down. An animal near one is
 * somebody's: inside a pen, by a farm, next to a house.
 */
const BUILD_BLOCK = /(_fence|_fence_gate|_wall|_bed|chest|barrel|_door|_trapdoor|crafting_table|furnace|smoker|torch|lantern|glass_pane|_carpet|hay_block|composter|bell|anvil|lectern|_sign|campfire|farmland)$/
/** How far around an animal to look for builds (blocks). */
const BUILD_RADIUS = 8
/** Animals wander; re-check the surroundings this often (ticks). */
const RECHECK_TICKS = 100

/**
 * Decides which animals are fair game. On a shared server the bot must not
 * eat a friend's farm or pet, so it leaves an animal alone when it:
 *  - has a name (name tags are how players mark pets),
 *  - is on a lead,
 *  - is a baby (it drops nothing anyway),
 *  - is within BUILD_RADIUS of fences, walls, beds, chests, doors, farmland
 *    or other player-made blocks, i.e. penned in or living by someone's base.
 */
export class PreyGuard {
  private readonly buildBlock: Uint8Array
  private readonly near = new Map<number, { tick: number; why: string | null }>()

  constructor(
    private readonly voxels: VoxelSource,
    private readonly classifier: BlockClassifier,
    private readonly registry: RegistryLike,
  ) {
    this.buildBlock = new Uint8Array(classifier.names.length)
    classifier.names.forEach((n, id) => {
      if (n && BUILD_BLOCK.test(n)) this.buildBlock[id] = 1
    })
  }

  /** Why this animal must be left alone, or null when it is fair game. */
  protection(e: PreyLike, tick: number): string | null {
    if (e.named ?? this.metaNamed(e)) return 'it has a name'
    if (e.leashed) return 'it is on a lead'
    if (e.baby ?? this.meta(e, 'baby') === true) return 'it is a baby'
    const cached = this.near.get(e.id)
    if (cached && tick - cached.tick < RECHECK_TICKS) return cached.why
    const why = this.nearBuild(e.position)
    this.near.set(e.id, { tick, why })
    if (this.near.size > 512) this.near.clear()
    return why
  }

  private nearBuild(p: { x: number; y: number; z: number }): string | null {
    const x0 = Math.floor(p.x)
    const y0 = Math.floor(p.y)
    const z0 = Math.floor(p.z)
    const blockOf = this.classifier.blockIdOfState
    for (let dy = -2; dy <= 3; dy++) {
      for (let dx = -BUILD_RADIUS; dx <= BUILD_RADIUS; dx++) {
        for (let dz = -BUILD_RADIUS; dz <= BUILD_RADIUS; dz++) {
          const s = this.voxels.stateAt(x0 + dx, y0 + dy, z0 + dz)
          if (s >= 0 && this.buildBlock[blockOf[s]]) return `it is next to a ${this.classifier.names[blockOf[s]].replace(/_/g, ' ')} (someone's build)`
        }
      }
    }
    return null
  }

  /** mineflayer keeps the custom name as entity metadata; any value there means a name tag. */
  private metaNamed(e: PreyLike): boolean {
    const v = this.meta(e, 'custom_name')
    return v !== undefined && v !== null && v !== '' && v !== false
  }

  private meta(e: PreyLike, key: string): unknown {
    if (!e.metadata || !e.name) return undefined
    const i = this.registry.entitiesByName?.[e.name]?.metadataKeys?.indexOf(key) ?? -1
    return i >= 0 ? e.metadata[i] : undefined
  }
}
