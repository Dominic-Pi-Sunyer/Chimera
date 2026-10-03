import type { ItemKnowledge } from '../ItemKnowledge.ts'
import type { GoalSpec, InstructionContext, InstructionPlan, InstructionPlanner } from './InstructionPlanner.ts'

const MATERIALS = ['netherite', 'diamond', 'iron', 'golden', 'stone', 'wooden', 'leather', 'chainmail']
const MATERIAL_WORDS: Record<string, string> = {
  diamond: 'diamond', diamonds: 'diamond', iron: 'iron', gold: 'golden', golden: 'golden', stone: 'stone',
  wood: 'wooden', wooden: 'wooden', netherite: 'netherite', leather: 'leather', chainmail: 'chainmail',
}
const PIECES = ['chestplate', 'helmet', 'leggings', 'boots', 'pickaxe', 'sword', 'axe', 'shovel', 'hoe']
const FILLER = new Set(['go', 'mine', 'me', 'get', 'make', 'craft', 'a', 'an', 'some', 'the', 'please', 'gather', 'collect', 'obtain', 'build', 'and', 'then', 'also', 'for', 'of', 'with', 'them', 'it', 'us', 'find', 'chop', 'smelt', 'can', 'you', 'could', 'i', 'want', 'need', 'bring', 'to', 'up', 'out'])
const NUMBER_WORDS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12, fifteen: 15, twenty: 20, a: 1, an: 1 }

/**
 * Offline instruction parser, used when no LLM is configured (or it fails).
 * Handles "mine me 15 diamonds and make a chestplate and helmet": clauses
 * split on and/then/commas, numbers and number words, plural and typo
 * tolerance ("cheatplate" -> chestplate), and armour/tool pieces inheriting
 * the material mentioned earlier in the sentence.
 */
export class RulePlanner implements InstructionPlanner {
  readonly name = 'rules'

  constructor(private readonly k: ItemKnowledge) {}

  async interpret(text: string, ctx: InstructionContext): Promise<InstructionPlan> {
    const t = text.toLowerCase().replace(new RegExp(`\\b${ctx.botName.toLowerCase()}\\b[,:]?`, 'g'), ' ').trim()
    if (/^(stop|cancel|halt|abort|nevermind|never mind)\b/.test(t)) return { action: 'stop', goals: [], reply: 'Stopping.' }
    if (/\b(status|what are you doing|progress|how('?s| is) it going)\b/.test(t)) return { action: 'status', goals: [], reply: '' }
    if (/\b(come( here| to me)?|follow me)\b/.test(t)) return { action: 'come', goals: [], reply: `Coming to you, ${ctx.from}.` }
    const goto = t.match(/\bgo ?to\s+(-?\d+)[ ,]+(?:-?\d+[ ,]+)?(-?\d+)\b/)
    if (goto) return { action: 'goto', goals: [], x: Number(goto[1]), z: Number(goto[2]), reply: `Heading to ${goto[1]}, ${goto[2]}.` }
    if (/\bexplore\b/.test(t)) return { action: 'explore', goals: [], reply: 'Exploring.' }

    const goals: GoalSpec[] = []
    const unknown: string[] = []
    let material: string | null = null
    for (const clause of t.split(/,|\band then\b|\bthen\b|\band\b|\bplus\b/)) {
      const words = clause.replace(/[^a-z0-9_ ]/g, ' ').split(/\s+/).filter(Boolean)
      let count: number | null = null
      const rest: string[] = []
      for (const w of words) {
        if (/^\d+$/.test(w)) count = Number(w)
        else if (NUMBER_WORDS[w] !== undefined && count === null && w !== 'a' && w !== 'an') count = NUMBER_WORDS[w]
        else if (!FILLER.has(w)) rest.push(w)
      }
      if (rest.length === 0) continue
      const fixed = rest.map((w) => this.fixWord(w))
      const mat = fixed.map((w) => MATERIAL_WORDS[w]).find(Boolean)
      const piece = fixed.find((w) => PIECES.includes(w))
      let item: string | null = null
      if (piece) {
        const m = mat ?? material ?? 'iron'
        item = this.k.normalizeItemName(`${m}_${piece}`)
      } else {
        item = this.k.normalizeItemName(fixed.join('_')) ?? this.k.normalizeItemName(fixed.at(-1)!)
      }
      if (mat) material = mat
      if (!item) {
        unknown.push(rest.join(' '))
        continue
      }
      goals.push({ item, count: Math.max(1, Math.min(2304, count ?? 1)) })
    }
    if (goals.length === 0) {
      return { action: 'none', goals: [], reply: unknown.length ? `I don't know how to get: ${unknown.join(', ')}` : "Sorry, I didn't understand that." }
    }
    const summary = goals.map((g) => `${g.count} ${g.item}`).join(', then ')
    return { action: 'set_goals', goals, reply: `On it: ${summary}.${unknown.length ? ` (skipping unknown: ${unknown.join(', ')})` : ''}` }
  }

  /** Snap near-miss words to known item vocabulary ("cheatplate" -> "chestplate"). */
  private fixWord(w: string): string {
    if (MATERIAL_WORDS[w] || PIECES.includes(w) || this.k.normalizeItemName(w)) return w
    const vocab = [...PIECES, ...Object.keys(MATERIAL_WORDS), 'pickaxe', 'cobblestone', 'planks', 'sticks', 'torch', 'torches', 'furnace', 'coal', 'logs']
    let best = w
    let bestD = w.length >= 6 ? 3 : w.length >= 4 ? 2 : 0
    for (const v of vocab) {
      const d = levenshtein(w, v)
      if (d < bestD) {
        bestD = d
        best = v
      }
    }
    return best
  }
}

export function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]
    dp[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return dp[b.length]
}

export { MATERIALS }
