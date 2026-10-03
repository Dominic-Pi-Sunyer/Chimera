// Minimal Source-RCON client for test setup: `tsx scripts/rcon.ts "time set day" "gamerule doDaylightCycle false"`.
import { Socket } from 'node:net'
import { pathToFileURL } from 'node:url'

try { process.loadEnvFile('.env') } catch {}

export async function rcon(commands: string[], host = '127.0.0.1', port = Number(process.env.RCON_PORT ?? 25575), password = process.env.RCON_PASSWORD ?? ''): Promise<string[]> {
  const sock = new Socket()
  await new Promise<void>((res, rej) => sock.connect(port, host, res).once('error', rej))
  let buf = Buffer.alloc(0)
  const waiters: Array<(p: { id: number; body: string }) => void> = []
  sock.on('data', (d: Buffer) => {
    buf = Buffer.concat([buf, d])
    while (buf.length >= 4 && buf.length >= buf.readInt32LE(0) + 4) {
      const len = buf.readInt32LE(0)
      const id = buf.readInt32LE(4)
      const body = buf.subarray(12, 4 + len - 2).toString('utf8')
      buf = buf.subarray(4 + len)
      waiters.shift()?.({ id, body })
    }
  })
  const send = (id: number, type: number, body: string) => new Promise<{ id: number; body: string }>((res) => {
    waiters.push(res)
    const b = Buffer.from(body, 'utf8')
    const p = Buffer.alloc(14 + b.length)
    p.writeInt32LE(10 + b.length, 0); p.writeInt32LE(id, 4); p.writeInt32LE(type, 8); b.copy(p, 12)
    sock.write(p)
  })
  const auth = await send(1, 3, password)
  if (auth.id === -1) throw new Error('RCON auth failed')
  const out: string[] = []
  for (const [i, c] of commands.entries()) out.push((await send(i + 2, 2, c)).body)
  sock.end()
  return out
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const line of await rcon(process.argv.slice(2))) console.log(line)
}
