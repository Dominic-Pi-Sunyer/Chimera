import type { Lease } from '../actuators/ActionDispatcher.ts'
import { junkToToss } from '../actuators/Inventory.ts'
import type { AgentContext } from '../AgentContext.ts'

/**
 * Make room in the inventory by dropping junk (see Inventory.JUNK): surplus
 * cobblestone, gravel, dirt and the like, never what is reserved. It faces
 * away from `away` (the drop it wants to pick up, say) before throwing, so
 * the junk lands behind it and it does not walk straight back over it.
 * Returns what it dropped, e.g. ["128 cobblestone", "30 gravel"].
 */
export async function makeRoom(ctx: AgentContext, lease: Lease, opts: { stacks?: number; away?: { x: number; z: number } } = {}): Promise<string[]> {
  const { bot, dispatcher } = ctx
  const junk = junkToToss(bot, ctx.reserved(), opts.stacks ?? Infinity)
  if (junk.length === 0) return []
  const pos = bot.entity.position
  const yaw = opts.away ? Math.atan2(-(pos.x - opts.away.x), -(pos.z - opts.away.z)) : bot.entity.yaw + Math.PI
  dispatcher.setControls(lease, { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false })
  dispatcher.look(lease, yaw, 0.35) // a little up: the stack lands a few blocks off
  await sleepTicks(ctx, 5)
  const dropped = new Map<string, number>()
  for (const it of junk) {
    lease.throwIfRevoked()
    await dispatcher.toss(lease, it)
    dropped.set(it.name, (dropped.get(it.name) ?? 0) + it.count)
    await sleepTicks(ctx, 2)
  }
  const out = [...dropped].map(([name, n]) => `${n} ${name.replace(/_/g, ' ')}`)
  ctx.bb.info(`made room: dropped ${out.join(', ')}`)
  return out
}

export function sleepTicks(ctx: Pick<AgentContext, 'bot'>, n: number): Promise<void> {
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
