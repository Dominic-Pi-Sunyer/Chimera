// Ask the configured LLM backend to interpret one instruction (no Minecraft needed).
import { ItemKnowledge } from '../src/brain/ItemKnowledge.ts'
import { AgyBackend } from '../src/brain/planners/AgyBackend.ts'
import { LlmPlanner } from '../src/brain/planners/LlmPlanner.ts'
import { RulePlanner } from '../src/brain/planners/RulePlanner.ts'

const text = process.argv.slice(2).join(' ') || 'Go mine me 15 diamonds and make a cheatplate and helmet'
const k = ItemKnowledge.for('1.21.4')
const ctx = { botName: 'Chimera', from: 'player', position: { x: 0, y: 64, z: 0 }, health: 20, food: 20, inventory: {}, goals: [], mode: 'IDLE', recentLog: [] }
console.log('rules :', JSON.stringify(await new RulePlanner(k).interpret(text, ctx)))
const t0 = Date.now()
console.log('agy   :', JSON.stringify(await new LlmPlanner(k, new AgyBackend()).interpret(text, ctx)), `(${((Date.now() - t0) / 1000).toFixed(1)}s)`)
