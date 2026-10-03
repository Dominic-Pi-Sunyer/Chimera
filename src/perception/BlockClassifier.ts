import minecraftData from 'minecraft-data'

/** Sentinel state ids returned by a VoxelSource. */
export const UNLOADED = -1
/** Below the world's minimum Y: falling here is death. */
export const VOID = -2

/** Per-state classification bits. A state can carry several (e.g. SOLID | DAMAGING for magma). */
export const enum BlockClass {
  SOLID = 1 << 0, // full collision; can be stood on
  PASSABLE = 1 << 1, // no collision; a body can occupy it (air, grass, flowers, torches)
  WATER = 1 << 2,
  LAVA = 1 << 3,
  FIRE = 1 << 4,
  DAMAGING = 1 << 5, // magma, cactus, berry bushes, powder snow, wither rose
  TALL = 1 << 6, // fences/walls: collision box 1.5 high, cannot be stepped onto
  FALLING = 1 << 7, // gravity blocks (sand, gravel, concrete powder)
  UNBREAKABLE = 1 << 8, // bedrock, barrier, portal frames
  CLIMBABLE = 1 << 9,
  /**
   * Never dug on the way to something: someone's things (chests, furnaces,
   * beds, doors, signs, a hedge: leaves a player placed) and blocks that are
   * traps to break (ice turns into water, infested stone lets out a silverfish).
   */
  PROTECTED = 1 << 10,
}

/** Anything a body may occupy without collision (water included: the bot can swim). */
export const BODY_OK = BlockClass.PASSABLE | BlockClass.WATER
/** Anything that kills or burns on contact. */
export const LETHAL = BlockClass.LAVA | BlockClass.FIRE

const WATER_NAMES = new Set(['water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass'])
const FIRE_NAMES = new Set(['fire', 'soul_fire'])
const DAMAGING_NAMES = new Set([
  'magma_block', 'cactus', 'sweet_berry_bush', 'wither_rose', 'powder_snow',
  'campfire', 'soul_campfire', 'pointed_dripstone',
])
const FALLING_NAMES = new Set(['sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel', 'anvil', 'chipped_anvil', 'damaged_anvil'])
const CLIMBABLE_NAMES = new Set(['ladder', 'vine', 'scaffolding', 'twisting_vines', 'weeping_vines', 'cave_vines'])
const PROTECTED_NAMES = new Set([
  'chest', 'trapped_chest', 'ender_chest', 'barrel', 'hopper', 'dropper', 'dispenser', 'crafter',
  'furnace', 'blast_furnace', 'smoker', 'brewing_stand', 'crafting_table', 'enchanting_table',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'grindstone', 'smithing_table', 'stonecutter', 'loom',
  'cartography_table', 'fletching_table', 'lectern', 'bell', 'beacon', 'conduit', 'respawn_anchor',
  'lodestone', 'jukebox', 'spawner', 'ice', 'frosted_ice',
])
const PROTECTED_PATTERN = /(_bed|_door|_trapdoor|_fence_gate|_sign|shulker_box)$|^infested_/

/**
 * Flat stateId -> class lookup, built once per protocol version. Perception
 * reads raw state ids from chunk storage and classifies with one array load,
 * which keeps a full 16x16x17 LiDAR sweep well under a millisecond.
 */
export class BlockClassifier {
  readonly classes: Uint16Array
  readonly blockIdOfState: Uint16Array
  readonly names: string[]
  readonly airState: number

  private constructor(readonly version: string) {
    const data = minecraftData(version)
    const maxState = data.blocksArray.reduce((m, b) => Math.max(m, b.maxStateId ?? b.id), 0)
    this.classes = new Uint16Array(maxState + 1)
    this.blockIdOfState = new Uint16Array(maxState + 1)
    this.names = []
    for (const b of data.blocksArray) {
      this.names[b.id] = b.name
      const cls = classify(b.name, b.boundingBox, b.hardness)
      // leaves a player placed keep the "persistent" flag (natural ones decay)
      const persistent = b.name.endsWith('_leaves') ? property(b, 'persistent') : null
      const min = b.minStateId ?? b.id
      for (let s = min; s <= (b.maxStateId ?? b.id); s++) {
        this.classes[s] = persistent && Math.floor((s - min) / persistent.stride) % persistent.values === 0 ? cls | BlockClass.PROTECTED : cls
        this.blockIdOfState[s] = b.id
      }
    }
    this.airState = data.blocksByName.air.defaultState ?? 0
  }

  private static cache = new Map<string, BlockClassifier>()
  static for(version: string): BlockClassifier {
    let c = BlockClassifier.cache.get(version)
    if (!c) {
      c = new BlockClassifier(version)
      BlockClassifier.cache.set(version, c)
    }
    return c
  }

  /** Class bits for a state id, including the UNLOADED/VOID sentinels. */
  of(state: number): number {
    if (state === VOID) return BlockClass.LAVA // treated as lethal: you do not come back
    if (state < 0) return 0 // unloaded: neither solid nor passable
    return this.classes[state] ?? 0
  }

  nameOf(state: number): string {
    if (state === VOID) return 'void'
    if (state < 0) return 'unloaded'
    return this.names[this.blockIdOfState[state]] ?? 'unknown'
  }
}

/**
 * Where a property sits in a block's state ids: minecraft-data packs them in
 * declaration order, the last one fastest, and booleans list true first.
 */
function property(b: { states?: Array<{ name: string; num_values: number }> }, name: string): { stride: number; values: number } | null {
  const states = b.states ?? []
  let stride = 1
  for (let i = states.length - 1; i >= 0; i--) {
    if (states[i].name === name) return { stride, values: states[i].num_values }
    stride *= states[i].num_values
  }
  return null
}

function classify(name: string, bbox: string, hardness: number | null): number {
  let cls = 0
  if (name === 'lava') cls |= BlockClass.LAVA
  else if (FIRE_NAMES.has(name)) cls |= BlockClass.FIRE
  else if (WATER_NAMES.has(name)) cls |= BlockClass.WATER
  else if (bbox === 'block') cls |= BlockClass.SOLID
  else cls |= BlockClass.PASSABLE

  if (DAMAGING_NAMES.has(name)) cls |= BlockClass.DAMAGING
  // powder snow, berry bushes and cobwebs have no collision box but must not be walked into
  if (name === 'powder_snow' || name === 'sweet_berry_bush' || name === 'wither_rose' || name === 'cobweb') cls &= ~BlockClass.PASSABLE
  if (/(_fence|_wall|_fence_gate)$/.test(name) && !name.endsWith('_wall_sign') && !name.endsWith('_wall_banner') && !name.endsWith('_wall_torch') && !name.endsWith('_wall_head') && !name.endsWith('_wall_skull') && !name.endsWith('_wall_fan') && !name.endsWith('_wall_hanging_sign')) {
    cls |= BlockClass.TALL
  }
  if (FALLING_NAMES.has(name) || name.endsWith('_concrete_powder')) cls |= BlockClass.FALLING
  if (hardness === null || hardness < 0) cls |= BlockClass.UNBREAKABLE
  if (CLIMBABLE_NAMES.has(name)) cls |= BlockClass.CLIMBABLE
  if (PROTECTED_NAMES.has(name) || PROTECTED_PATTERN.test(name)) cls |= BlockClass.PROTECTED
  return cls
}
