import type { JsonSchema, LlmBackend } from './LlmPlanner.ts'

export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash'
const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models'

/** Gemini's responseSchema uses OpenAPI-style upper-case type names. */
function toGeminiSchema(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(toGeminiSchema)
  if (!s || typeof s !== 'object') return s
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(s)) out[k] = k === 'type' && typeof v === 'string' ? v.toUpperCase() : toGeminiSchema(v)
  return out
}

/**
 * Gemini REST backend (generateContent with a response schema). Use this
 * instead of agy when running somewhere without Antigravity, with
 * GEMINI_API_KEY set. Retries 429/5xx with exponential backoff.
 */
export class GeminiApiBackend implements LlmBackend {
  readonly name: string

  constructor(
    private readonly apiKey: string,
    private readonly model = process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.name = `gemini-api:${model}`
  }

  async complete(system: string, user: string, schema: JsonSchema): Promise<unknown> {
    let lastErr: Error | null = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await this.fetchImpl(`${ENDPOINT}/${encodeURIComponent(this.model)}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: 'user', parts: [{ text: user }] }],
            generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: toGeminiSchema(schema) },
          }),
          signal: AbortSignal.timeout(20_000),
        })
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`HTTP ${res.status}`)
          await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt))
          continue
        }
        const body = (await res.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>
          error?: { message?: string }
        }
        if (!res.ok) throw new Error(body.error?.message ?? `HTTP ${res.status}`)
        const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? '').join('') ?? ''
        if (!text) throw new Error(`empty response (${body.candidates?.[0]?.finishReason ?? 'no candidates'})`)
        return JSON.parse(text)
      } catch (err) {
        lastErr = err as Error
        if (lastErr.name === 'SyntaxError') break
      }
    }
    throw lastErr ?? new Error('Gemini request failed')
  }
}
