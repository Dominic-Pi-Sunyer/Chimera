import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Agent } from '../Agent.ts'
import type { Directive } from '../brain/Orchestrator.ts'

interface RpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

/**
 * Tool descriptions in provider-neutral JSON Schema, so an LLM loop (Claude
 * tool use, OpenAI function calling, a local Llama with a grammar) can
 * register them directly: fetch `agent.describe`, expose each entry as a
 * tool, and forward tool calls to POST /rpc.
 */
export const RPC_METHODS = [
  { name: 'agent.getState', description: 'Snapshot of the agent: position, health, food, mode, threats, inventory, objective, recent log, tick timing.', params: { type: 'object', properties: {} } },
  { name: 'agent.instruct', description: 'Free-text instruction, exactly as a player would type in chat ("mine me 15 diamonds and make a chestplate and helmet"). Returns the reply.', params: { type: 'object', properties: { text: { type: 'string' }, from: { type: 'string' } }, required: ['text'] } },
  { name: 'agent.listGoals', description: 'Current ordered goals with have/need counts and failure counts.', params: { type: 'object', properties: {} } },
  {
    name: 'agent.setGoals',
    description: 'Replace the goal list directly with Minecraft item ids and counts (the resolver works out the tech chain).',
    params: { type: 'object', properties: { goals: { type: 'array', items: { type: 'object', properties: { item: { type: 'string' }, count: { type: 'integer' } }, required: ['item', 'count'] } } }, required: ['goals'] },
  },
  { name: 'agent.setAutonomy', description: 'When on, ORC_AI works through a default tool/diamond goal list whenever it has no player goals.', params: { type: 'object', properties: { enabled: { type: 'boolean' } }, required: ['enabled'] } },
  {
    name: 'agent.directive',
    description: 'One-shot instruction executed before autonomous objectives. Combat reflexes still preempt it.',
    params: {
      type: 'object',
      properties: {
        type: { enum: ['goto', 'mine', 'harvest_tree', 'explore', 'idle'] },
        x: { type: 'number' }, y: { type: 'number' }, z: { type: 'number' },
        arriveRadius: { type: 'number' },
      },
      required: ['type'],
    },
  },
] as const

/**
 * Orchestration bridge: JSON-RPC 2.0 over HTTP POST /rpc, plus a
 * Server-Sent Events stream on GET /events carrying TASK_COMPLETE,
 * MODE_CHANGED, PATH_INVALIDATED and LOG. Binds to loopback only; there is no
 * auth, so do not expose it beyond the machine.
 */
export class RpcBridge {
  private server: Server | null = null
  private readonly clients = new Set<ServerResponse>()

  constructor(
    private readonly agent: Agent,
    readonly port = 7777,
    readonly host = '127.0.0.1',
  ) {
    const bus = agent.bb.bus
    bus.on('TASK_COMPLETE', (e) => this.broadcast('TASK_COMPLETE', e))
    bus.on('MODE_CHANGED', (e) => this.broadcast('MODE_CHANGED', e))
    bus.on('PATH_INVALIDATED', (e) => this.broadcast('PATH_INVALIDATED', e))
    bus.on('LOG', (e) => this.broadcast('LOG', e))
  }

  listen(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res))
    return new Promise((resolve) => this.server!.listen(this.port, this.host, resolve))
  }

  close(): void {
    for (const c of this.clients) c.end()
    this.server?.close()
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true, tick: this.agent.bb.tick, mode: this.agent.bb.mode })
    if (req.method === 'GET' && req.url === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
      res.write(': connected\n\n')
      this.clients.add(res)
      req.on('close', () => this.clients.delete(res))
      return
    }
    if (req.method !== 'POST' || req.url !== '/rpc') return send(res, 404, { error: 'POST /rpc, GET /events, GET /health' })
    let body: unknown
    try {
      body = JSON.parse(await readBody(req))
    } catch {
      return send(res, 200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } })
    }
    const reqs = (Array.isArray(body) ? body : [body]) as RpcRequest[]
    const out = (await Promise.all(reqs.map((r) => this.call(r)))).filter((r) => r !== null)
    send(res, 200, Array.isArray(body) ? out : out[0] ?? {})
  }

  /** Extra methods a body adds (the mod body: `body.screenshot`). */
  readonly extra: Record<string, (params: Record<string, unknown>) => Promise<unknown>> = {}

  async call(r: RpcRequest): Promise<Record<string, unknown> | null> {
    const reply = (result: unknown) => (r.id === undefined ? null : { jsonrpc: '2.0', id: r.id, result })
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: r.id ?? null, error: { code, message } })
    const p = r.params ?? {}
    const orc = this.agent.orc
    try {
      switch (r.method) {
        case 'agent.describe':
          return reply(RPC_METHODS)
        case 'agent.getState':
          return reply(this.agent.bb.snapshot())
        case 'agent.instruct':
          if (!orc) return fail(-32001, 'orchestrator disabled')
          return reply({ reply: await orc.instruct(String(p.text ?? ''), String(p.from ?? 'rpc')), goals: orc.goalStatus() })
        case 'agent.listGoals':
          return reply(orc?.goalStatus() ?? [])
        case 'agent.setGoals':
          if (!orc) return fail(-32001, 'orchestrator disabled')
          orc.setGoals((p.goals as Array<{ item: string; count: number }>).map((g) => ({ item: orc.knowledge.normalizeItemName(g.item) ?? g.item, count: g.count })))
          return reply(orc.goalStatus())
        case 'agent.setAutonomy':
          if (!orc) return fail(-32001, 'orchestrator disabled')
          orc.autonomous = !!p.enabled
          return reply({ autonomous: orc.autonomous })
        case 'agent.directive':
          if (!orc) return fail(-32001, 'orchestrator disabled')
          if (!['goto', 'mine', 'harvest_tree', 'explore', 'idle'].includes(p.type as string)) return fail(-32602, 'unknown directive type')
          orc.setDirective(p as unknown as Directive)
          return reply({ accepted: true })
        default:
          if (this.extra[r.method]) return reply(await this.extra[r.method](p))
          return fail(-32601, `method not found: ${r.method}`)
      }
    } catch (err) {
      return fail(-32000, (err as Error).message)
    }
  }

  private broadcast(event: string, data: unknown): void {
    if (this.clients.size === 0) return
    const line = `event: ${event}\ndata: ${JSON.stringify(data, bigintSafe)}\n\n`
    for (const c of this.clients) c.write(line)
  }
}

function bigintSafe(_k: string, v: unknown): unknown {
  return typeof v === 'bigint' ? v.toString(16) : v
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body, bigintSafe))
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => {
      data += c
      if (data.length > 1_000_000) reject(new Error('body too large'))
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}
