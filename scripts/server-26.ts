// Local 26.3 test server, run straight from the client jar the official
// launcher installed (it contains the dedicated server), so nothing is
// downloaded. Bound to 127.0.0.1 only: offline mode is safe solely because
// nothing off this machine can reach it. Join it from your 26.3 Fabric
// profile at 127.0.0.1:25566.
//
//   pnpm server26:up | pnpm server26:down | pnpm server26 logs | pnpm server26 reset
import { spawn } from 'node:child_process'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { argfile, classpath, EXE, jdkBin } from '../mod/lib.mjs'
import { rcon } from './rcon.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
try {
  process.loadEnvFile(join(root, '.env'))
} catch {
  /* no .env: checked below */
}
const env = process.env
const dir = join(root, 'server-26')
const pidFile = join(dir, 'server.pid')
const logFile = join(dir, 'server.log')
const port = Number(env.MC26_PORT ?? 25566)
const rconPort = Number(env.MC26_RCON_PORT ?? 25576)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** The server's pid while it is running. */
function running(): number | null {
  if (!existsSync(pidFile)) return null
  const pid = Number(readFileSync(pidFile, 'utf8').trim())
  return pid > 0 && alive(pid) ? pid : null
}

function up(): void {
  if (running()) return console.log(`already running on 127.0.0.1:${port}`)
  if (!env.RCON_PASSWORD) fail('set RCON_PASSWORD in .env (see .env.example)')
  if (env.MC_EULA !== 'TRUE') fail('set MC_EULA=TRUE in .env once you accept https://aka.ms/MinecraftEULA')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'eula.txt'), 'eula=true\n')
  const props = join(dir, 'server.properties')
  writeFileSync(props, [
    'server-ip=127.0.0.1',
    `server-port=${port}`,
    'online-mode=false',
    'white-list=false',
    'enforce-secure-profile=false',
    `difficulty=${env.MC_DIFFICULTY ?? 'peaceful'}`,
    'gamemode=survival',
    `level-seed=${env.MC_SEED ?? 'chimera'}`,
    'spawn-protection=0',
    'view-distance=8',
    'simulation-distance=6',
    'enable-rcon=true',
    `rcon.port=${rconPort}`,
    `rcon.password=${env.RCON_PASSWORD}`,
    'enable-query=false',
    'motd=Chimera 26.3 test server (localhost only)',
    '',
  ].join('\n'))
  chmodSync(props, 0o600) // it holds the RCON password
  const cp = argfile(join(dir, 'java.args'), ['-cp', classpath({ run: true }).join(delimiter)])
  const log = openSync(logFile, 'w')
  const child = spawn(join(jdkBin(), `java${EXE}`), ['-Xmx2G', '-Djava.awt.headless=true', cp, 'net.minecraft.server.Main', '--nogui'], {
    cwd: dir,
    detached: true, // outlives this script
    stdio: ['ignore', log, log],
    windowsHide: true,
  })
  child.unref()
  closeSync(log)
  writeFileSync(pidFile, `${child.pid}\n`)
  console.log(`starting on 127.0.0.1:${port} (log: server-26/server.log, RCON 127.0.0.1:${rconPort})`)
}

/** Stop through RCON, so the world is saved; only a server that answered is ever killed. */
async function down(): Promise<void> {
  const pid = running()
  if (!pid) {
    rmSync(pidFile, { force: true })
    return console.log('not running')
  }
  try {
    await Promise.race([rcon(['stop'], '127.0.0.1', rconPort, env.RCON_PASSWORD ?? ''), sleep(10_000).then(() => Promise.reject(new Error('no reply')))])
  } catch (e) {
    fail(`The server (pid ${pid}) is not answering on RCON (${(e as Error).message}). If it is still starting, try again in a few seconds.`)
  }
  for (let i = 0; i < 60 && alive(pid); i++) await sleep(500)
  if (alive(pid)) process.kill(pid)
  rmSync(pidFile, { force: true })
  console.log('stopped')
}

/** Print the log as it grows (Ctrl+C to stop). */
async function logs(): Promise<void> {
  let pos = existsSync(logFile) ? Math.max(0, statSync(logFile).size - 4096) : 0
  for (;;) {
    const size = existsSync(logFile) ? statSync(logFile).size : 0
    if (size < pos) pos = 0
    if (size > pos) {
      const fd = openSync(logFile, 'r')
      const buf = Buffer.alloc(size - pos)
      readSync(fd, buf, 0, buf.length, pos)
      closeSync(fd)
      process.stdout.write(buf)
      pos = size
    }
    await sleep(500)
  }
}

try {
  switch (process.argv[2] ?? 'up') {
    case 'up':
      up()
      break
    case 'down':
      await down()
      break
    case 'logs':
      await logs()
      break
    case 'reset':
      await down()
      rmSync(dir, { recursive: true, force: true })
      break
    default:
      fail('usage: tsx scripts/server-26.ts up|down|logs|reset')
  }
} catch (e) {
  fail((e as Error).message)
}
process.exit(0)
