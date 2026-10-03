import type { CellOptions, P3, PlaceOption } from './Aim.ts'
import type { Placement, Site } from './Site.ts'

export interface SchematicFile {
  name: string
  bytes: number
}

export interface SchematicInfo {
  file: string
  format: string
  /** Size in the file: x, y, z. */
  size: [number, number, number]
  blocks: number
}

/**
 * What building needs from the body: the schematics folder, and a build site
 * the body tracks against the real world (the mod compares every cell with
 * the actual block, upgrades old files and draws the ghost).
 */
/** The area marked with the selection stick: two corners (either may be unset). */
export interface Selection {
  a: P3 | null
  b: P3 | null
}

/** Which cells of the selected box a fill puts its block in. */
export type FillShape = 'fill' | 'walls' | 'box' | 'floor' | 'ceiling'

export interface FillSpec {
  /** Block id, e.g. "oak_planks". */
  block: string
  shape: FillShape
  /** Only where this block is now (replace). */
  replace?: string
}

export interface BuildHands {
  /** The site being shown, kept current from the body's status updates. */
  readonly site: Site | null
  /** The area the player marked with the stick. */
  readonly selection: Selection
  /** Set a corner of the selection (1 or 2). */
  markCorner(corner: 1 | 2, pos: P3): Promise<void>
  clearSelection(): Promise<void>
  /** Show a site that should be all air between two corners: clearing an area is building that. */
  clearArea(a: P3, b: P3): Promise<Site>
  /** Show a site that puts one block in part of the box between two corners: fill, walls, box, floor, ceiling, replace. */
  fillArea(a: P3, b: P3, spec: FillSpec): Promise<Site>
  listSchematics(): Promise<{ dir: string; files: SchematicFile[] }>
  loadSchematic(name: string): Promise<SchematicInfo>
  /** Show the schematic at this placement (replacing any other site). */
  placeSite(p: Placement): Promise<Site>
  /** The site the body is showing (after a brain restart, say), or null. */
  currentSite(): Promise<Site | null>
  clearSite(): Promise<void>
  /** How each cell can be placed: per neighbouring face, the look directions that give the right block. */
  placeOptions(cells: number[], gen: number): Promise<CellOptions[]>
  /** Place a cell from where the body stands, clicking `option` (rejects with the reason it could not). */
  placeCell(cell: number, gen: number, option: PlaceOption): Promise<void>
  /** Right-click a placed block (open a door, set a repeater's delay). */
  clickCell(cell: number, gen: number): Promise<void>
}
