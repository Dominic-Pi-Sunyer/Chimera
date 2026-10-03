import type { Agent } from '../Agent.ts'
import { Mode } from '../brain/Blackboard.ts'
import { CellStatus } from '../build/Site.ts'

/**
 * What the mod's overlay draws (see Overlay.java). Positions are world
 * coordinates; entities are referred to by id so the mod can box them where
 * they are this frame.
 */
export interface OverlayData {
  /** Remaining walking path: feet positions and MoveKind. */
  path: Array<[number, number, number, number]>
  /** The block it is heading for, with a label. */
  dest: [number, number, number, string] | null
  /** The tunnel ahead, the blocks still to break, and the one being broken. */
  dig: { path: Array<[number, number, number]>; blocks: Array<[number, number, number]>; next: [number, number, number] | null } | null
  /** What it is fighting, what else is hostile nearby, what it is hunting, and animals it is sparing. */
  target: number | null
  threats: number[]
  prey: number | null
  spared: number[]
  /** Incoming projectiles: position and velocity (the mod extends them along their arc). */
  arrows: Array<[number, number, number, number, number, number]>
  /** Building: the blocks being placed now and the spot it works from (the mod draws the ghost itself). */
  build: { next: Array<[number, number, number]>; stand: [number, number, number] | null } | null
  /** The status panel, first line is the title. */
  status: string[]
}

/** Don't outline more blocks than this (a long staircase down has hundreds). */
const MAX_DIG_BLOCKS = 24
const THREAT_RANGE = 16
/** Blocks about to be placed that get outlined. */
const MAX_NEXT = 8

export function buildOverlay(a: Agent): OverlayData {
  const mode = a.designator.mode
  const out: OverlayData = { path: [], dest: null, dig: null, target: null, threats: [], prey: null, spared: [], arrows: [], build: null, status: statusLines(a) }

  if (mode === Mode.WAYFINDING || mode === Mode.CONSTRUCTION) out.path = a.movement.remaining.map((s) => [s.x + 0.5, s.feetY, s.z + 0.5, s.kind])
  if (mode === Mode.WAYFINDING) {
    const steps = a.movement.remaining
    const d = a.wayfinding.destination
    const last = steps.at(-1)
    if (last) {
      // the plan ends at the destination, or on the edge of the planning window on the way there
      const away = Math.round(Math.hypot(d.x - (last.x + 0.5), d.z - (last.z + 0.5)))
      out.dest = [last.x, last.feetY - 1, last.z, away > 2 ? `${d.label ?? 'walk'} (${away} more)` : (d.label ?? '')]
    }
  }

  if (mode === Mode.EXCAVATION) {
    const v = a.excavation.view()
    if (v) {
      const steps = v.steps.slice(v.si)
      // everything still to break, in order; a move into open air has nothing, so "next" may be a later step's
      const todo = steps.flatMap((s, i) => (i === 0 ? s.breaks.slice(v.bi) : s.breaks))
      const next = todo[0]
      out.dig = {
        path: steps.map((s) => [s.x + 0.5, s.y, s.z + 0.5]),
        blocks: todo.slice(1, MAX_DIG_BLOCKS + 1).map((b) => [b.x, b.y, b.z]),
        next: next ? [next.x, next.y, next.z] : null,
      }
      out.dest = [v.target.x, v.target.y, v.target.z, v.target.label ?? 'dig']
    }
  }

  if (mode === Mode.COMBAT) out.target = a.combat.currentTarget
  out.threats = a.bb.threats.hostiles.filter((h) => h.distance <= THREAT_RANGE && h.id !== out.target).map((h) => h.id)
  out.arrows = a.bb.threats.projectiles.map((p) => [round(p.position.x), round(p.position.y), round(p.position.z), round(p.velocity.x), round(p.velocity.y), round(p.velocity.z)])
  const site = a.orc?.building?.site
  if (site) {
    const stand = a.construction.stand
    out.build = {
      next: a.construction.next.slice(0, MAX_NEXT).map((c) => {
        const p = site.pos(c)
        return [p.x, p.y, p.z]
      }),
      stand: stand ? [stand.x, stand.y, stand.z] : null,
    }
  }
  out.prey = a.orc?.currentPrey ?? null
  out.spared = (a.orc?.sparedAnimals ?? []).filter((id) => a.bot.entities[id])
  return out
}

function statusLines(a: Agent): string[] {
  const lines = [`Chimera · ${a.designator.mode.toLowerCase()}${a.orc?.paused ? ' (paused)' : ''}`]
  const job = a.orc?.building
  const site = job?.site
  if (site?.clearing) {
    lines.push(`Clearing: ${site.counts()[CellStatus.CLEAR]} left`)
    if (job!.note) lines.push(job!.note.length > 60 ? `${job!.note.slice(0, 57)}...` : job!.note)
  } else if (site) {
    const { done, total } = site.progress()
    lines.push(`Build: ${site.file} ${done}/${total}`)
    if (job!.note) lines.push(job!.note.length > 60 ? `${job!.note.slice(0, 57)}...` : job!.note)
  }
  const goal = a.orc?.goalStatus().find((g) => !g.done)
  if (goal) lines.push(`Goal: ${goal.count} ${goal.item.replace(/_/g, ' ')} (have ${goal.have})`)
  if (a.bb.objectiveDetail && a.designator.mode !== Mode.IDLE) lines.push(`Now: ${a.bb.objectiveDetail}`)
  lines.push(`Health ${Math.round(a.bot.health)} · Food ${a.bot.food}`)
  return lines
}

function round(v: number): number {
  return Math.round(v * 100) / 100
}
