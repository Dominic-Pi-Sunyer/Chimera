import { execFile } from 'node:child_process'
import { existsSync, mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import type { JsonSchema, LlmBackend } from './LlmPlanner.ts'

export const AGY_PATH = process.env.AGY_PATH ?? defaultAgyPath()
export const DEFAULT_AGY_MODEL = 'gemini-3.8-flash-low'

export function agyAvailable(path = AGY_PATH): boolean {
  return existsSync(path)
}

/**
 * Where the installer puts agy; on Windows, an agy.exe on the PATH. (A .cmd
 * shim is never used: it needs a shell, and the prompt carries chat text.)
 */
function defaultAgyPath(): string {
  if (process.platform !== 'win32') return join(homedir(), '.local', 'bin', 'agy')
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'agy.exe'))) return join(dir, 'agy.exe')
  }
  return join(homedir(), '.local', 'bin', 'agy.exe')
}

/**
 * Runs prompts through the Antigravity CLI (`agy -p`), reusing the signed-in
 * Antigravity account: no API key in this project. agy is an agentic CLI with
 * workspace access, so it always runs from a fresh empty directory, in
 * --sandbox, with slash commands disabled and no permission bypass.
 * Structured output is enforced with --json-schema and read from the
 * `structured_output` field of --output-format json.
 *
 * A call costs ~15-20 s wall time (CLI start-up dominates), which is fine for
 * ORC_AI: it is consulted once per player instruction or when a goal is stuck,
 * never from the 20 Hz loop.
 */
export class AgyBackend implements LlmBackend {
  readonly name: string
  private readonly cwd: string

  constructor(
    private readonly model = process.env.AGY_MODEL ?? DEFAULT_AGY_MODEL,
    private readonly path = AGY_PATH,
    private readonly timeoutSec = 90,
  ) {
    this.name = `agy:${model}`
    this.cwd = mkdtempSync(join(tmpdir(), 'chimera-agy-'))
  }

  complete(system: string, user: string, schema: JsonSchema): Promise<unknown> {
    const args = [
      '-p', `${system}\n\n---\n\n${user}`,
      '--output-format', 'json',
      '--json-schema', JSON.stringify(schema),
      '--model', this.model,
      '--disable-slash-commands',
      '--sandbox',
      '--print-timeout', `${this.timeoutSec}s`,
    ]
    return new Promise((resolve, reject) => {
      execFile(this.path, args, { cwd: this.cwd, timeout: (this.timeoutSec + 15) * 1000, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`agy failed: ${(stderr || err.message).trim().split('\n').at(-1)}`))
        try {
          const env = JSON.parse(stdout.slice(stdout.indexOf('{'))) as { status?: string; structured_output?: unknown; response?: string; error?: string }
          if (env.status && env.status !== 'SUCCESS') return reject(new Error(`agy status ${env.status}${env.error ? `: ${env.error}` : ''}`))
          if (env.structured_output !== undefined) return resolve(env.structured_output)
          if (env.response) return resolve(JSON.parse(env.response))
          reject(new Error('agy returned no structured output'))
        } catch (e) {
          reject(new Error(`agy output not JSON: ${(e as Error).message}`))
        }
      })
    })
  }
}
