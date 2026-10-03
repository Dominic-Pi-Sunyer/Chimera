import type { ItemKnowledge } from '../ItemKnowledge.ts'
import type { Advice, GoalSpec, InstructionContext, InstructionPlan, InstructionPlanner } from './InstructionPlanner.ts'
import { RulePlanner } from './RulePlanner.ts'

/**
 * A model that can answer one prompt with JSON matching a JSON Schema.
 * Implementations: AgyBackend (the local Antigravity CLI, no API key) and
 * GeminiApiBackend (REST, needs GEMINI_API_KEY).
 */
export interface LlmBackend {
  readonly name: string
  complete(system: string, user: string, schema: JsonSchema): Promise<unknown>
}

export type JsonSchema = Record<string, unknown>

const SYSTEM = `You are ORC_AI, the strategic planner of an autonomous Minecraft Java Edition (1.21) survival bot.
The player gives you instructions in chat. Translate each one into an ordered list of inventory GOALS.

How execution works (you do NOT plan these steps, a deterministic resolver does):
- Each goal is "have COUNT of ITEM in the inventory". Goals are processed in order; once met, a goal stays done even if later goals consume its items.
- The resolver already knows the full tech chain: chopping trees, crafting any vanilla recipe (placing a crafting table when needed), smelting (iron/gold/copper ingots, glass, charcoal, stone), mining any ore (it can see ores through blocks), and getting the right pickaxe tier first.
- So "make a diamond chestplate" is just [{item:"diamond_chestplate",count:1}]. Never list intermediate materials unless the player explicitly asked to keep them.

Rules:
- Use exact Minecraft item ids (snake_case, no "minecraft:" prefix): diamond, iron_ingot, raw_iron, oak_log, cobblestone, diamond_chestplate, diamond_helmet, torch...
- If the player asks to mine/gather N of something AND to make things, put the gather goal first with the count they said, then the crafted items. Example: "mine me 15 diamonds and make a chestplate and helmet" -> goals [diamond x15, diamond_chestplate x1, diamond_helmet x1] (armour material follows the material in the sentence; fix obvious typos like "cheatplate").
- action: "set_goals" replaces current goals; "append_goals" adds to them (use when the player says "also"/"after that"); "stop" cancels everything; "status" asks what the bot is doing; "come" means walk to the player; "goto" with x,z; "explore" to wander and load new terrain; "none" if nothing actionable.
- reply: one short, friendly chat line (max 120 chars) confirming what you will do, or answering a status question using the provided state.
- Do not use any tools. Answer directly with the JSON object.`

const ADVISE = `You are ORC_AI, planner of an autonomous Minecraft bot. A goal keeps failing. Given the goal, the blocker and the bot state, choose ONE recovery action:
- "explore": wander to load new terrain (use when resources are not found nearby or targets are unreachable),
- "retry": try again (transient failure),
- "skip_goal": give up on this goal and continue with the next,
- "abort_all": stop everything (only if the situation is dangerous or hopeless),
- "goto": walk to x,z (only if the state clearly shows a better place).
reply: one short chat line telling the player what you decided and why.
Do not use any tools. Answer directly with the JSON object.`

export const PLAN_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['set_goals', 'append_goals', 'stop', 'status', 'come', 'goto', 'explore', 'none'] },
    goals: {
      type: 'array',
      items: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' } }, required: ['item', 'count'] },
    },
    reply: { type: 'string' },
    x: { type: 'number' },
    z: { type: 'number' },
  },
  required: ['action', 'goals', 'reply'],
}

export const ADVICE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['explore', 'retry', 'skip_goal', 'abort_all', 'goto'] },
    reply: { type: 'string' },
    x: { type: 'number' },
    z: { type: 'number' },
  },
  required: ['action', 'reply'],
}

/**
 * LLM-backed instruction planner. The model only translates intent into
 * goals (the Resolver owns the tech chain), its item ids are validated
 * against minecraft-data, and any backend failure falls back to the offline
 * RulePlanner so the bot never ignores the player.
 */
export class LlmPlanner implements InstructionPlanner {
  readonly name: string
  private readonly fallback: RulePlanner

  constructor(
    private readonly k: ItemKnowledge,
    private readonly backend: LlmBackend,
  ) {
    this.name = backend.name
    this.fallback = new RulePlanner(k)
  }

  async interpret(text: string, ctx: InstructionContext): Promise<InstructionPlan> {
    let raw: Partial<InstructionPlan>
    try {
      raw = (await this.backend.complete(SYSTEM, `Bot state:\n${JSON.stringify(ctx)}\n\nInstruction from ${ctx.from}: ${text}`, PLAN_SCHEMA)) as Partial<InstructionPlan>
    } catch (err) {
      const plan = await this.fallback.interpret(text, ctx)
      return { ...plan, reply: `${plan.reply} (${this.backend.name} unavailable: ${(err as Error).message.slice(0, 60)})` }
    }
    const dropped: string[] = []
    const goals: GoalSpec[] = []
    for (const g of raw.goals ?? []) {
      const item = this.k.normalizeItemName(String(g.item ?? ''))
      if (!item) {
        dropped.push(String(g.item))
        continue
      }
      goals.push({ item, count: Math.max(1, Math.min(2304, Math.round(Number(g.count) || 1))) })
    }
    const action = raw.action ?? (goals.length ? 'set_goals' : 'none')
    let reply = String(raw.reply ?? '').slice(0, 200)
    if (dropped.length) reply += ` (unknown items ignored: ${dropped.join(', ')})`
    return { action, goals, reply, x: raw.x, z: raw.z }
  }

  async advise(goal: GoalSpec, blocker: string, ctx: InstructionContext): Promise<Advice> {
    try {
      const a = (await this.backend.complete(ADVISE, `Goal: ${goal.count} ${goal.item}\nBlocker: ${blocker}\nBot state:\n${JSON.stringify(ctx)}`, ADVICE_SCHEMA)) as Partial<Advice>
      return { action: a.action ?? 'explore', reply: String(a.reply ?? '').slice(0, 200), x: a.x, z: a.z }
    } catch {
      return { action: 'explore', reply: `Stuck on ${goal.item} (${blocker}); exploring.` }
    }
  }
}
