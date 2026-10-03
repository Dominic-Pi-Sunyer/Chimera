import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { minecraftDir } from '../platform.ts'

/** Anything the mod sends that is not a reply: tick, hello, chunk, blocks, inventory, menu, entities, order, control... */
export interface ModEvent {
  ev: string
  [k: string]: unknown
}

export interface ModReply {
  ok: boolean
  error?: string
  [k: string]: unknown
}

export class ModRequestError extends Error {
  constructor(
    readonly op: string,
    message: string,
  ) {
    super(`${op}: ${message}`)
  }
}

interface Pending {
  op: string
  resolve: (r: ModReply) => void
  reject: (e: Error) => void
  timer: NodeJS.Timeout
}

/** Where the mod keeps its shared secret (inside the game directory's config folder). */
export function defaultTokenFile(): string {
  return process.env.CHIMERA_TOKEN_FILE ?? join(minecraftDir(), 'config', 'chimera_body', 'token')
}

/**
 * JSON-lines connection to the Chimera Body mod on 127.0.0.1. Requests carry
 * an id and resolve with the mod's reply; everything else is emitted by its
 * `ev` name. Replies are sent after the world/inventory updates of the same
 * tick, so by the time a request resolves the mirrors already reflect it.
 */
export class ModLink extends EventEmitter {
  private sock: Socket | null = null
  private buf = ''
  private seq = 0
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly port = 25599,
    private readonly host = '127.0.0.1',
  ) {
    super()
    this.setMaxListeners(100)
  }

  connect(token = readFileSync(defaultTokenFile(), 'utf8').trim()): Promise<void> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ host: this.host, port: this.port })
      sock.setNoDelay(true)
      sock.setEncoding('utf8')
      sock.once('error', reject)
      sock.once('connect', () => {
        sock.off('error', reject)
        sock.on('error', (err) => this.emit('error', err))
        this.sock = sock
        sock.write(`${JSON.stringify({ op: 'hello', token })}\n`)
        resolve()
      })
      sock.on('data', (chunk: string) => this.onData(chunk))
      sock.on('close', () => {
        this.sock = null
        for (const p of this.pending.values()) {
          clearTimeout(p.timer)
          p.reject(new ModRequestError(p.op, 'connection closed'))
        }
        this.pending.clear()
        this.emit('close')
      })
    })
  }

  get connected(): boolean {
    return this.sock !== null
  }

  /** Fire-and-forget command. */
  send(op: string, args: Record<string, unknown> = {}): void {
    this.sock?.write(`${JSON.stringify({ op, ...args })}\n`)
  }

  /** Command with a reply; rejects with the mod's error message or on timeout. */
  request(op: string, args: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<ModReply> {
    if (!this.sock) return Promise.reject(new ModRequestError(op, 'not connected'))
    const id = `r${++this.seq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ModRequestError(op, `no reply in ${timeoutMs} ms`))
      }, timeoutMs)
      this.pending.set(id, { op, resolve, reject, timer })
      this.send(op, { id, ...args })
    })
  }

  close(): void {
    this.sock?.end()
  }

  private onData(chunk: string): void {
    this.buf += chunk
    let nl: number
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl)
      this.buf = this.buf.slice(nl + 1)
      if (!line) continue
      let msg: ModEvent
      try {
        msg = JSON.parse(line) as ModEvent
      } catch {
        continue
      }
      if (msg.ev === 'reply') {
        const p = this.pending.get(msg.id as string)
        if (!p) continue
        this.pending.delete(msg.id as string)
        clearTimeout(p.timer)
        if (msg.ok) p.resolve(msg as unknown as ModReply)
        else p.reject(new ModRequestError(p.op, String(msg.error ?? 'failed')))
      } else this.emit(msg.ev, msg)
    }
  }
}
