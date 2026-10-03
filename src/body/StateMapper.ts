import minecraftData from 'minecraft-data'

/** Flags the mod sends with each block state (see Body.stateFlags in the mod). */
export const enum StateFlag {
  COLLIDES = 1,
  FULL_CUBE = 2,
  WATER = 4,
  LAVA = 8,
  AIR = 16,
}

type BlockData = ReturnType<typeof minecraftData>['blocksArray'][number]
interface StateDef {
  name: string
  type: string
  num_values: number
  values?: string[]
}

/**
 * Translates the client's block state ids (whatever version the player runs,
 * e.g. 26.3) into state ids of the minecraft-data version the brain plans
 * with (26.1). The mod sends every state as "minecraft:name[prop=value,...]"
 * plus physical flags; known blocks map exactly (properties included),
 * properties the older data lacks fall back to that block's default, and
 * blocks it has never heard of become stone / water / lava / air by their
 * collision and fluid flags, so new blocks are still walkable or avoided
 * correctly.
 */
export class StateMapper {
  private readonly data: ReturnType<typeof minecraftData>
  readonly unknownBlocks = new Set<string>()
  private readonly fallback: { solid: number; air: number; water: number; lava: number }

  constructor(readonly version: string) {
    this.data = minecraftData(version)
    const b = this.data.blocksByName
    this.fallback = { solid: b.stone.defaultState, air: b.air.defaultState, water: b.water.defaultState, lava: b.lava.defaultState }
  }

  /** Remap table indexed by the client's state id. */
  build(states: string[], flags: number[]): Uint16Array {
    const out = new Uint16Array(states.length)
    for (let i = 0; i < states.length; i++) out[i] = this.map(states[i], flags[i] ?? 0)
    return out
  }

  map(state: string, flags: number): number {
    const { name, props } = parseState(state)
    const block = name.startsWith('minecraft:') ? this.data.blocksByName[name.slice(10)] : undefined
    if (!block) {
      this.unknownBlocks.add(name)
      if (flags & StateFlag.LAVA) return this.fallback.lava
      if (flags & StateFlag.WATER) return this.fallback.water
      if (flags & StateFlag.COLLIDES) return this.fallback.solid
      return this.fallback.air
    }
    return stateIdOf(block, props)
  }
}

export function parseState(s: string): { name: string; props: Record<string, string> } {
  const open = s.indexOf('[')
  if (open < 0) return { name: s, props: {} }
  const props: Record<string, string> = {}
  for (const kv of s.slice(open + 1, s.lastIndexOf(']')).split(',')) {
    const eq = kv.indexOf('=')
    if (eq > 0) props[kv.slice(0, eq)] = kv.slice(eq + 1)
  }
  return { name: s.slice(0, open), props }
}

/**
 * minecraft-data packs properties in declaration order, last one fastest:
 * id = minStateId + sum(index_i * prod(num_values_j, j > i)), with booleans
 * ordered [true, false]. Unknown or missing values keep the default's index.
 */
export function stateIdOf(block: BlockData, props: Record<string, string>): number {
  const states = (block.states ?? []) as StateDef[]
  const min = block.minStateId ?? block.id
  if (states.length === 0) return block.defaultState ?? min
  // decode the default state's indices
  const idx = new Array<number>(states.length)
  let rem = (block.defaultState ?? min) - min
  for (let i = states.length - 1; i >= 0; i--) {
    idx[i] = rem % states[i].num_values
    rem = Math.floor(rem / states[i].num_values)
  }
  for (let i = 0; i < states.length; i++) {
    const v = props[states[i].name]
    if (v === undefined) continue
    let k = -1
    if (states[i].type === 'bool') k = v === 'true' ? 0 : v === 'false' ? 1 : -1
    else if (states[i].values) k = states[i].values!.indexOf(v)
    if (k >= 0 && k < states[i].num_values) idx[i] = k
  }
  let id = 0
  for (let i = 0; i < states.length; i++) id = id * states[i].num_values + idx[i]
  return min + id
}
