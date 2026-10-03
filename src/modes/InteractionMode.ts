import type { Block } from 'prismarine-block'
import { Vec3 } from 'vec3'
import { type Lease, LeaseRevokedError, physicsFlags } from '../actuators/ActionDispatcher.ts'
import type { AgentContext } from '../AgentContext.ts'
import { Mode } from '../brain/Blackboard.ts'
import { FUEL_VALUE, matches, UNSAFE_FOOD } from '../brain/ItemKnowledge.ts'
import type { ModeHandler, ModeStatus } from '../brain/ModeDesignator.ts'
import { droppedItemName, roomFor } from '../actuators/Inventory.ts'
import { makeRoom } from './tidy.ts'
import { equipBestTool } from './tools.ts'

export interface P3 {
  x: number
  y: number
  z: number
}

export type InteractionPayload =
  /** Break these blocks (if in reach), then pick up the drops. */
  | { action: 'harvest'; blocks: P3[]; collect?: boolean }
  /** Craft `count` crafts of `item`. With `table`, uses a nearby crafting table or places one from the inventory and picks it back up. */
  | { action: 'craft'; item: string; count: number; table?: boolean }
  /** Smelt `count` of `input` into `output`, with a nearby or temporarily placed furnace. */
  | { action: 'smelt'; input: string; output: string; count: number }
  /** Place an item from the inventory on the ground next to the bot. */
  | { action: 'place'; item: string }
  /** Walk over the item drops around a point (where a hunted animal fell). */
  | { action: 'collect'; x: number; y: number; z: number; radius?: number }
  | { action: 'eat' }
  /** Drop surplus junk (cobblestone, gravel...) to make room in the inventory. */
  | { action: 'tidy' }

const REACH = 4.5
/** Vanilla furnace: 200 ticks per item. */
const SMELT_TICKS = 200

/**
 * Short scripted interactions (harvest, craft, smelt, place, eat). Each runs
 * as an async script under the mode's lease; tick() reports its outcome and,
 * when the script asks to walk somewhere (collecting drops), steers the body.
 *
 * Workstations are portable: when a recipe needs a crafting table (or a
 * furnace) and none is in reach, the script places the one from the
 * inventory, uses it, then breaks it and picks it back up, so the bot can
 * craft armour at the bottom of a mine with the table it made at the surface.
 *
 * Scripts are idempotent: when a reflex preempts one, it is re-run from the
 * top on resume (already-broken blocks are skipped, crafting re-checks the
 * inventory, a temporary workstation left behind is found and reused).
 */
export class InteractionMode implements ModeHandler<InteractionPayload> {
  readonly mode = Mode.INTERACTION
  private payload: InteractionPayload = { action: 'eat' }
  private result: ModeStatus | null = null
  private walk: { x: number; z: number; radius: number; ticks: number; done: (ok: boolean) => void } | null = null

  constructor(private readonly ctx: AgentContext) {}

  enter(lease: Lease, payload: InteractionPayload): void {
    this.payload = payload
    this.result = null
    this.walk = null
    this.run(lease, payload).then(
      (detail) => {
        if (lease.valid) this.result = { status: 'complete', reason: 'INTERACTION_DONE', detail: { action: payload.action, ...detail } }
      },
      (err: unknown) => {
        if (err instanceof LeaseRevokedError || !lease.valid) return
        this.ctx.bb.warn(`${payload.action} failed: ${(err as Error)?.message ?? err}`)
        this.result = { status: 'complete', reason: 'FAILED', detail: { action: payload.action, error: (err as Error)?.message ?? String(err) } }
      },
    )
  }

  tick(lease: Lease): ModeStatus {
    if (this.result) return this.result
    const w = this.walk
    if (w) {
      const { bot, dispatcher } = this.ctx
      const p = bot.entity.position
      const dx = w.x - p.x
      const dz = w.z - p.z
      if (Math.hypot(dx, dz) <= w.radius || --w.ticks <= 0) {
        dispatcher.setControls(lease, { forward: false, jump: false })
        this.walk = null
        w.done(Math.hypot(dx, dz) <= w.radius)
      } else {
        dispatcher.look(lease, Math.atan2(-dx, -dz), 0)
        dispatcher.setControls(lease, { forward: true, jump: bot.entity.onGround && !!physicsFlags(bot).isCollidedHorizontally })
      }
    }
    return { status: 'running' }
  }

  suspend(): InteractionPayload {
    this.walk?.done(false)
    this.walk = null
    return this.payload
  }

  exit(): void {
    this.walk?.done(false)
    this.walk = null
  }

  /** Ask tick() to steer toward (x, z); resolves true on arrival, false on timeout or preemption. */
  private goNear(x: number, z: number, radius: number, maxTicks: number): Promise<boolean> {
    return new Promise((done) => {
      this.walk = { x, z, radius, ticks: maxTicks, done }
    })
  }

  private async run(lease: Lease, p: InteractionPayload): Promise<Record<string, unknown>> {
    switch (p.action) {
      case 'harvest':
        return this.harvest(lease, p.blocks, p.collect ?? true)
      case 'craft':
        return this.craft(lease, p.item, p.count, p.table ?? false)
      case 'smelt':
        return this.smelt(lease, p.input, p.output, p.count)
      case 'place': {
        const b = await this.placeFromInventory(lease, p.item)
        return { item: p.item, at: b.position }
      }
      case 'eat':
        return this.eat(lease)
      case 'collect':
        return { collected: await this.collectDrops(lease, p.radius ?? 6, p) }
      case 'tidy':
        return { dropped: await makeRoom(this.ctx, lease) }
    }
  }

  /* ------------------------------ harvest ------------------------------ */

  private async harvest(lease: Lease, blocks: P3[], collect: boolean): Promise<Record<string, unknown>> {
    const { bot, dispatcher } = this.ctx
    let broken = 0
    let skipped = 0
    for (const b of blocks) {
      lease.throwIfRevoked()
      const block = bot.blockAt(new Vec3(b.x, b.y, b.z))
      if (!block || block.boundingBox === 'empty') continue
      if (this.eyeDistance(block) > REACH) {
        skipped++
        continue
      }
      await equipBestTool(this.ctx, lease, block)
      await dispatcher.dig(lease, block)
      broken++
    }
    if (broken === 0 && skipped > 0) throw new Error(`all ${skipped} blocks out of reach`)
    const collected = collect && broken > 0 ? await this.collectDrops(lease, 8) : 0
    return { broken, skipped, collected }
  }

  /** Walk over item entities within `radius` of `around` (default: the bot); returns how many were reached. */
  private async collectDrops(lease: Lease, radius: number, around?: P3): Promise<number> {
    const { bot } = this.ctx
    await sleepTicks(this.ctx, 10) // let drops settle (and pass their 10-tick pickup delay)
    let collected = 0
    const tried = new Set<number>()
    for (let pass = 0; pass < 8; pass++) {
      lease.throwIfRevoked()
      const pos = bot.entity.position
      const c = around ?? pos
      const near = (p: P3) => Math.hypot(p.x - c.x, p.z - c.z) < radius && Math.abs(p.y - c.y) < 3
      const drop = Object.values(bot.entities)
        .filter((e) => e.name === 'item' && !tried.has(e.id) && near(e.position))
        .sort((a, b) => a.position.distanceTo(pos) - b.position.distanceTo(pos))[0]
      if (!drop) break
      tried.add(drop.id)
      // no room for it: drop some junk first (behind us, away from the drop)
      const name = droppedItemName(drop)
      if (name && !roomFor(bot, name)) await makeRoom(this.ctx, lease, { stacks: 2, away: drop.position })
      if (await this.goNear(drop.position.x, drop.position.z, 0.6, 60)) collected++
      await sleepTicks(this.ctx, 3)
    }
    return collected
  }

  /* ------------------------------ crafting ------------------------------ */

  private async craft(lease: Lease, itemName: string, count: number, needsTable: boolean): Promise<Record<string, unknown>> {
    const { bot } = this.ctx
    const item = bot.registry.itemsByName[itemName]
    if (!item) throw new Error(`unknown item ${itemName}`)
    let station: Workstation | null = null
    if (needsTable) station = await this.workstation(lease, 'crafting_table')
    try {
      const table = station?.block ?? null
      const recipes = bot.recipesFor(item.id, null, 1, table)
      if (recipes.length === 0) throw new Error(`no craftable recipe for ${itemName} with ${JSON.stringify(this.ctx.bb.inventory)}`)
      lease.throwIfRevoked()
      await bot.craft(recipes[0], count, table ?? undefined)
      lease.throwIfRevoked()
    } finally {
      if (station?.temporary && lease.valid) await this.reclaim(lease, station.block)
    }
    return { item: itemName, count, withTable: !!station, reclaimedTable: !!station?.temporary }
  }

  /* ------------------------------ smelting ------------------------------ */

  private async smelt(lease: Lease, inputKey: string, outputName: string, count: number): Promise<Record<string, unknown>> {
    const { bot } = this.ctx
    const input = bot.inventory.items().find((i) => matches(inputKey, i.name))
    if (!input) throw new Error(`no ${inputKey} to smelt`)
    const n = Math.min(count, this.countOf(input.name))
    const station = await this.workstation(lease, 'furnace')
    let produced = 0
    try {
      const furnace = await bot.openFurnace(station.block)
      try {
        if (furnace.outputItem()) produced += (await furnace.takeOutput()).count // leftovers from a previous run
        // fuel: enough for n items, best fuel first
        let needFuel = n - (furnace.fuel > 0 ? 1 : 0)
        for (const [key, per] of FUEL_VALUE) {
          if (needFuel <= 0) break
          const f = bot.inventory.items().find((i) => matches(key, i.name))
          if (!f) continue
          const k = Math.min(f.count, Math.ceil(needFuel / per))
          await furnace.putFuel(f.type, null, k)
          needFuel -= k * per
        }
        if (needFuel > 0 && !furnace.fuelItem()) throw new Error('no fuel')
        await furnace.putInput(input.type, null, n)
        // wait for the batch, collecting output as it appears
        const deadline = n * SMELT_TICKS + 200
        for (let waited = 0; produced < n && waited < deadline; waited += 20) {
          lease.throwIfRevoked()
          await sleepTicks(this.ctx, 20)
          const out = furnace.outputItem()
          if (out && (out.count >= n - produced || !furnace.inputItem())) produced += (await furnace.takeOutput()).count
          if (!furnace.inputItem() && !furnace.outputItem()) break
        }
        const out = furnace.outputItem()
        if (out) produced += (await furnace.takeOutput()).count
        // give back unused fuel so it is not lost when the furnace is reclaimed
        if (station.temporary && furnace.fuelItem()) await furnace.takeFuel()
        if (station.temporary && furnace.inputItem()) await furnace.takeInput()
      } finally {
        furnace.close()
      }
    } finally {
      if (station.temporary && lease.valid) await this.reclaim(lease, station.block)
    }
    if (produced === 0) throw new Error(`furnace produced no ${outputName}`)
    return { input: input.name, output: outputName, produced }
  }

  /* --------------------------- workstations --------------------------- */

  /** A crafting table / furnace in reach: an existing one, or one placed from the inventory. */
  private async workstation(lease: Lease, name: 'crafting_table' | 'furnace'): Promise<Workstation> {
    const { bot } = this.ctx
    const near = bot.findBlock({ matching: bot.registry.blocksByName[name].id, maxDistance: REACH })
    if (near && this.eyeDistance(near) <= REACH) return { block: near, temporary: false }
    if (!bot.inventory.items().some((i) => i.name === name)) throw new Error(`no ${name} nearby or in inventory`)
    return { block: await this.placeFromInventory(lease, name), temporary: true }
  }

  /** Break a temporary workstation and pick it back up. */
  private async reclaim(lease: Lease, block: Block): Promise<void> {
    const current = this.ctx.bot.blockAt(block.position)
    if (!current || current.name !== block.name) return
    await equipBestTool(this.ctx, lease, current)
    await this.ctx.dispatcher.dig(lease, current)
    await this.collectDrops(lease, 4)
  }

  private async placeFromInventory(lease: Lease, itemName: string): Promise<Block> {
    const { bot, dispatcher } = this.ctx
    const item = bot.inventory.items().find((i) => i.name === itemName)
    if (!item) throw new Error(`no ${itemName} in inventory`)
    const p = bot.entity.position.floored()
    // adjacent spots first, then diagonals; never the spot the bot stands in
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]]) {
      for (const dy of [0, -1, 1]) {
        const floor = bot.blockAt(p.offset(dx, dy - 1, dz))
        const spot = bot.blockAt(p.offset(dx, dy, dz))
        if (!floor || floor.boundingBox !== 'block' || !spot || spot.boundingBox !== 'empty') continue
        if (/water|lava/.test(spot.name)) continue
        await dispatcher.equip(lease, item)
        await dispatcher.place(lease, floor, new Vec3(0, 1, 0))
        const placed = bot.blockAt(spot.position)
        if (placed?.name === itemName) return placed
      }
    }
    throw new Error(`no free spot to place ${itemName}`)
  }

  /* ------------------------------ eating ------------------------------ */

  private async eat(lease: Lease): Promise<Record<string, unknown>> {
    const { bot, dispatcher } = this.ctx
    const foods = bot.registry.foodsByName ?? {}
    const best = bot.inventory
      .items()
      .filter((i) => foods[i.name] && !UNSAFE_FOOD.has(i.name))
      .sort((a, b) => (foods[b.name].foodPoints ?? 0) - (foods[a.name].foodPoints ?? 0))[0]
    if (!best) throw new Error('nothing safe to eat')
    await dispatcher.equip(lease, best)
    lease.throwIfRevoked()
    await bot.consume()
    lease.throwIfRevoked()
    return { ate: best.name }
  }

  /* ------------------------------ helpers ------------------------------ */

  private eyeDistance(block: Block): number {
    return this.ctx.bot.entity.position.offset(0, 1.62, 0).distanceTo(block.position.offset(0.5, 0.5, 0.5))
  }

  private countOf(name: string): number {
    return this.ctx.bot.inventory.items().filter((i) => i.name === name).reduce((n, i) => n + i.count, 0)
  }
}

interface Workstation {
  block: Block
  temporary: boolean
}

function sleepTicks(ctx: AgentContext, n: number): Promise<void> {
  return new Promise((resolve) => {
    let left = n
    const onTick = () => {
      if (--left <= 0) {
        ctx.bot.removeListener('physicsTick', onTick)
        resolve()
      }
    }
    ctx.bot.on('physicsTick', onTick)
  })
}
