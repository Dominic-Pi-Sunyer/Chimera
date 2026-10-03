import { ItemKnowledge } from '../src/brain/ItemKnowledge.ts'
import { Resolver } from '../src/brain/Resolver.ts'
const k = ItemKnowledge.for('1.21.4')
const inv: Record<string, number> = {}
const add = (n: string, c: number) => (inv[n] = (inv[n] ?? 0) + c)
const take = (key: string, c: number) => { for (const n of Object.keys(inv)) { if (c <= 0) break; const ok = n === key || (key === 'planks' && n.endsWith('_planks')) || (key === 'log' && n.endsWith('_log')) || (key === 'stone_material' && n === 'cobblestone') || (key === 'coal_like' && n === 'coal'); if (!ok) continue; const t = Math.min(inv[n], c); inv[n] -= t; c -= t } }
const goals: Array<[string, number]> = [['diamond', 15], ['diamond_chestplate', 1], ['diamond_helmet', 1]]
const out: string[] = []
for (const [g, n] of goals) for (let i = 0; i < 300; i++) {
  const s = new Resolver(k, { inventory: () => Object.entries(inv).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })), nearby: () => false }).next(g, n)
  if (s.kind === 'have') { out.push(`== ${g} x${n} done`); break }
  if (s.kind === 'blocked') { out.push(`BLOCKED ${s.reason}`); break }
  if (s.kind === 'gather') { add({ log: 'oak_log', stone_material: 'cobblestone', coal_like: 'coal' }[s.key] ?? s.key, 1); out.push(`gather ${s.key}`) }
  if (s.kind === 'smelt') { take(s.input, s.count); take(inv.coal ? 'coal' : 'log', 1); add(s.output, s.count); out.push(`smelt ${s.count} ${s.input}`) }
  if (s.kind === 'craft') { const r = k.recipes(s.item)[0]; for (const [ing, q] of r.ingredients) take(ing, q * s.count); add(s.item, r.yield * s.count); out.push(`craft ${s.count}x ${s.item}${s.table ? ' (table)' : ''}`) }
}
// collapse repeats
const c: string[] = []; for (const l of out) { const m = c.at(-1)?.match(/^(.*) \(x(\d+)\)$/); if (c.at(-1) === l) c[c.length - 1] = `${l} (x2)`; else if (m && m[1] === l) c[c.length - 1] = `${l} (x${+m[2] + 1})`; else c.push(l) }
console.log(c.join('\n')); console.log('final', JSON.stringify(Object.fromEntries(Object.entries(inv).filter(([, v]) => v > 0))))
