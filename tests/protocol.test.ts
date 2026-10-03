import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('brain ↔ mod protocol', () => {
  it('gives every op the brain sends exactly one handler in the mod', () => {
    const brain = readdirSync('src/body').filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join('src/body', f), 'utf8')).join('\n')
    const ops = new Set([...brain.matchAll(/\b(?:request|send)\('([A-Za-z_]+)'/g)].map((m) => m[1]))
    const mod = readFileSync('mod/src/main/java/dev/chimera/body/Body.java', 'utf8')
    const handlers = [...mod.matchAll(/case "([A-Za-z_]+)" ->/g)].map((m) => m[1])
    expect(ops.size).toBeGreaterThan(15)
    for (const op of ops) expect(handlers.filter((h) => h === op), `case "${op}" in Body.java`).toHaveLength(1)
  })
})
