import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { arena, spawn } from '../scripts/combat-sim.ts'
import { buildOverlay } from '../src/body/OverlayData.ts'
import { Mode } from '../src/brain/Blackboard.ts'

describe('overlay data', () => {
  beforeAll(() => {
    vi.spyOn(Math, 'random').mockImplementation(() => 0.3)
  })
  afterAll(() => {
    vi.restoreAllMocks()
  })

  it('shows the walking path and where it leads', async () => {
    const a = arena()
    a.agent.designator.request({ mode: Mode.WAYFINDING, payload: { x: 14.5, z: 8.5, label: 'tree' }, cause: 'walk', taskId: 'w' })
    await a.sim.runAsync(2)
    const o = buildOverlay(a.agent)
    expect(o.path.length).toBeGreaterThan(3)
    expect(o.path.at(-1)!.slice(0, 3)).toEqual([14.5, 64, 8.5])
    expect(o.dest).toEqual([14, 63, 8, 'tree'])
    expect(o.status[0]).toMatch(/wayfinding/)
  })

  it('shows the dig plan: tunnel, blocks to break, and the next one', async () => {
    const a = arena()
    a.agent.designator.request({ mode: Mode.EXCAVATION, payload: { x: 8, y: 60, z: 14, label: 'iron_ore' }, cause: 'dig', taskId: 'd' })
    await a.sim.runAsync(1)
    const o = buildOverlay(a.agent)
    expect(o.dig?.path.length).toBeGreaterThan(2)
    expect(o.dig?.next).not.toBeNull()
    expect(o.dig?.blocks.length).toBeGreaterThan(0)
    expect(o.dest).toEqual([8, 60, 14, 'iron_ore'])
  })

  it('marks the combat target separately from other threats', async () => {
    const a = arena({ weapon: 'iron_sword' })
    const near = spawn(a, 'zombie', 13.5, 8.5)
    const far = spawn(a, 'zombie', 8.5, 20.5)
    await a.sim.runAsync(3)
    const o = buildOverlay(a.agent)
    expect(o.target).toBe(near.id)
    expect(o.threats).toContain(far.id)
    expect(o.threats).not.toContain(near.id)
  })
})
