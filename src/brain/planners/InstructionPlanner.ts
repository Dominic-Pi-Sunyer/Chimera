export interface GoalSpec {
  /** Minecraft item id (e.g. "diamond_chestplate") or a group ("log", "planks"). */
  item: string
  /** How many must be in the inventory when this goal is checked. */
  count: number
}

export type PlanAction = 'set_goals' | 'append_goals' | 'stop' | 'status' | 'come' | 'goto' | 'explore' | 'none'

export interface InstructionPlan {
  action: PlanAction
  /** Ordered goals. Each is "have N of X in inventory", checked in order and kept once met. */
  goals: GoalSpec[]
  /** Short message for the player (sent to in-game chat). */
  reply: string
  x?: number
  z?: number
}

export interface InstructionContext {
  botName: string
  from: string
  position: { x: number; y: number; z: number }
  health: number
  food: number
  inventory: Record<string, number>
  goals: Array<GoalSpec & { done: boolean }>
  mode: string
  recentLog: string[]
}

export type AdviceAction = 'explore' | 'skip_goal' | 'abort_all' | 'retry' | 'goto'

export interface Advice {
  action: AdviceAction
  reply: string
  x?: number
  z?: number
}

/**
 * Turns free text from the player into goals for ORC_AI. Implementations:
 * GeminiPlanner (LLM) and RulePlanner (offline fallback). Planners only
 * translate intent: the deterministic Resolver works out the tech chain, so
 * "make a diamond chestplate" never needs the model to know about furnaces.
 */
export interface InstructionPlanner {
  readonly name: string
  interpret(text: string, ctx: InstructionContext): Promise<InstructionPlan>
  /** Optional: suggest what to do when a goal keeps failing. */
  advise?(goal: GoalSpec, blocker: string, ctx: InstructionContext): Promise<Advice>
}
