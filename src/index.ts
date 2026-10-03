import { createInterface } from 'node:readline'
import mineflayer from 'mineflayer'
import { Vec3 } from 'vec3'
import type { BotBody } from './actuators/ActionDispatcher.ts'
import { Agent } from './Agent.ts'
import { ModBody } from './body/ModBody.ts'
import { buildOverlay } from './body/OverlayData.ts'
import type { BuildHands } from './build/BuildHands.ts'
import { CellStatus } from './build/Site.ts'
import { Mode } from './brain/Blackboard.ts'
import { ItemKnowledge } from './brain/ItemKnowledge.ts'
import { AgyBackend, agyAvailable } from './brain/planners/AgyBackend.ts'
import { GeminiApiBackend } from './brain/planners/GeminiApiBackend.ts'
import type { InstructionPlanner } from './brain/planners/InstructionPlanner.ts'
import { LlmPlanner } from './brain/planners/LlmPlanner.ts'
import { RulePlanner } from './brain/planners/RulePlanner.ts'
import { RpcBridge } from './bridge/RpcBridge.ts'
import type { VoxelSource } from './world/VoxelSource.ts'

try {
  process.loadEnvFile('.env')
} catch {
  /* no .env: fine */
}

const env = process.env
const cfg = {
  /** mineflayer: the agent joins as its own player. mod: it drives your own client through the Chimera Body mod. */
  body: env.BODY === 'mod' || process.argv.includes('--mod') ? 'mod' : 'mineflayer',
  host: env.MC_HOST ?? '127.0.0.1',
  port: Number(env.MC_PORT ?? 25565),
  username: env.MC_USERNAME ?? 'Chimera',
  version: env.MC_VERSION ?? '1.21.4',
  /** 'offline' for local test servers (online-mode=false); 'microsoft' for real accounts. */
  auth: (env.MC_AUTH ?? 'offline') as 'offline' | 'microsoft',
  modPort: Number(env.MOD_PORT ?? 25599),
  /** Mod body only. exposed: find only blocks a player could see. full: also blocks buried in stone (x-ray). */
  oreVision: (env.ORE_VISION === 'full' ? 'full' : 'exposed') as 'exposed' | 'full',
  rpcPort: Number(env.RPC_PORT ?? 7777),
  /** agy | gemini-api | rules. Default: agy when installed, else gemini-api with a key, else rules. */
  llm: env.ORC_LLM ?? (agyAvailable() ? 'agy' : env.GEMINI_API_KEY ? 'gemini-api' : 'rules'),
  /** Comma-separated player names allowed to give orders in chat (empty: anyone). */
  owners: (env.MC_OWNERS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  autonomous: env.AUTONOMOUS === '1',
  combat: env.COMBAT !== '0',
  verbose: env.VERBOSE === '1',
}

function makePlanner(k: ItemKnowledge): InstructionPlanner {
  if (cfg.llm === 'agy') return new LlmPlanner(k, new AgyBackend())
  if (cfg.llm === 'gemini-api') {
    if (!env.GEMINI_API_KEY) throw new Error('ORC_LLM=gemini-api needs GEMINI_API_KEY')
    return new LlmPlanner(k, new GeminiApiBackend(env.GEMINI_API_KEY))
  }
  return new RulePlanner(k)
}

let agent: Agent | null = null
let bridge: RpcBridge | null = null
let say: (msg: string) => void = (msg) => console.log(msg)

function instruct(text: string, from: string): void {
  if (!agent?.orc) return
  agent.orc.instruct(text, from).catch((err: Error) => say(`Sorry, that failed: ${err.message}`))
}

/** Build the agent on a body and start everything that does not depend on which body it is. */
async function startAgent(body: BotBody, opts: { voxels?: VoxelSource; sharedBody?: boolean; build?: BuildHands } = {}): Promise<Agent> {
  const planner = makePlanner(ItemKnowledge.for(body.version))
  const a = new Agent(body, { autonomous: cfg.autonomous, combat: cfg.combat, planner, say, ...opts })
  agent = a
  a.bb.bus.on('LOG', (e) => {
    if (cfg.verbose || e.level !== 'info' || /^(ORC|goal|instruction)/.test(e.msg)) console.log(`[t${e.tick}] ${e.level.toUpperCase()} ${e.msg}`)
  })
  a.bb.bus.on('TASK_COMPLETE', (e) => {
    if (cfg.verbose) console.log(`[t${a.bb.tick}] TASK_COMPLETE ${e.mode} ${e.reason}${e.taskId ? ` [${e.taskId}]` : ''}`)
  })
  a.start()
  bridge = new RpcBridge(a, cfg.rpcPort)
  await bridge.listen()
  console.log(`ORC planner: ${planner.name}; RPC on http://127.0.0.1:${cfg.rpcPort}/rpc; combat reflex ${cfg.combat ? 'on' : 'off'}`)
  if (process.stdin.isTTY || env.STDIN_ORDERS === '1') {
    createInterface({ input: process.stdin }).on('line', (line) => {
      if (line.trim()) instruct(line.trim(), 'console')
    })
  }
  setInterval(() => {
    const s = a.bb.tickStats
    if (cfg.verbose) console.log(`tick p99 ${s.p99Micros.toFixed(0)}us max ${s.maxMicros.toFixed(0)}us mode ${a.bb.mode}`)
  }, 10_000).unref()
  return a
}

/* ------------------------------ mod body: drive your own client ------------------------------ */

async function runMod(): Promise<void> {
  console.log(`Connecting to the Chimera Body mod on 127.0.0.1:${cfg.modPort}...`)
  const body = await ModBody.connect({ port: cfg.modPort, oreVision: cfg.oreVision })
  body.on('note', (m: string) => console.log(`note: ${m}`))
  say = (msg) => {
    console.log(`[chimera] ${msg}`)
    body.chat(msg)
  }
  console.log(`Driving ${body.username} in Minecraft ${body.clientVersion} (planning with ${body.version} data). Ore vision: ${body.oreVision}.`)
  // while the agent is idle you are playing: it only fights or fetches food while it is working for you
  const a = await startAgent(body.asBody(), { voxels: body.world, sharedBody: true, build: body })
  // the mod swaps the keyboard out only while a task is running; the overlay refreshes 4 times a second
  let ticks = 0
  body.on('physicsTick', () => {
    body.setDriving(a.designator.mode !== Mode.IDLE && body.enabled && !a.orc?.paused)
    if (++ticks % 5 === 0) body.setOverlay(buildOverlay(a))
  })
  bridge!.extra['body.screenshot'] = async (p) => ({ file: await body.screenshot(String(p.name ?? 'chimera')) })
  bridge!.extra['body.overlay'] = async () => JSON.parse(body.overlay || 'null')
  bridge!.extra['build.site'] = async () => {
    const s = body.site
    return s && { file: s.file, origin: [s.ox, s.oy, s.oz], size: [s.sx, s.sy, s.sz], rotation: s.rotation, mirror: s.mirror, progress: s.progress(), counts: s.counts(), needed: Object.fromEntries(s.needed()) }
  }
  bridge!.extra['build.command'] = async (p) => ({ reply: await a.orc!.instruct(`build ${String(p.args ?? '')}`, 'rpc') })
  // mark a selection corner as if clicked with the stick
  bridge!.extra['build.select'] = async (p) => {
    await body.markCorner(Number(p.corner) === 2 ? 2 : 1, { x: Number(p.x), y: Number(p.y), z: Number(p.z) })
    return body.selection
  }
  // what is actually in the cells that still need work: "world block -> wanted block" counts per status
  bridge!.extra['build.inspect'] = async () => {
    const s = body.site
    if (!s) return null
    const names = ['ignore', 'done', 'todo', 'wrong', 'clear', 'skip', 'wait', 'adjust', 'unloaded']
    const out: Record<string, Record<string, number>> = {}
    for (let i = 0; i < s.cells.length; i++) {
      if (![CellStatus.TODO, CellStatus.WRONG, CellStatus.CLEAR, CellStatus.ADJUST].includes(s.status[i])) continue
      const p = s.pos(i)
      const key = `${body.blockAt(new Vec3(p.x, p.y, p.z))?.name ?? '?'} -> ${s.entry(i).state.replace(/^minecraft:/, '').replace(/\[.*/, '')}`
      const group = (out[names[s.status[i]]] ??= {})
      group[key] = (group[key] ?? 0) + 1
    }
    return out
  }
  body.on('order', ({ from, text }: { from: string; text: string }) => instruct(text, from))
  body.on('control', ({ on, reason }: { on: boolean; reason: string }) => {
    if (a.orc) a.orc.paused = !on
    if (!on) a.designator.cancelAll(`player took over (${reason})`)
    console.log(on ? 'resumed by the player' : `paused by the player (${reason})`)
  })
  body.on('death', () => say('I died. Respawn and give me the order again.'))
  body.on('end', (reason: string) => {
    console.log('disconnected:', reason)
    a.stop()
    bridge?.close()
    process.exit(0)
  })
  process.on('SIGINT', () => {
    body.setDriving(false)
    body.link.close()
    setTimeout(() => process.exit(0), 200)
  })
  say('Ready. Give orders with /chimera <order>, e.g. /chimera mine me 15 diamonds and make a chestplate and helmet')
  // a build ghost the mod kept while the brain was away
  const site = await body.currentSite().catch(() => null)
  if (site) {
    const { done, total } = site.progress()
    say(`The ${site.file} build is still here (${done} of ${total} blocks). /chimera build status, or /chimera build cancel to remove it.`)
  }
}

/* ------------------------------ mineflayer body: its own player ------------------------------ */

function runMineflayer(): void {
  const bot = mineflayer.createBot({ host: cfg.host, port: cfg.port, username: cfg.username, version: cfg.version, auth: cfg.auth })
  say = (msg) => {
    console.log(`<${bot.username}> ${msg}`)
    for (let i = 0; i < msg.length; i += 240) bot.chat(msg.slice(i, i + 240))
  }

  bot.once('spawn', async () => {
    await bot.waitForChunksToLoad()
    await startAgent(bot)
    console.log(`${bot.username} spawned at ${bot.entity.position.floored()} on ${cfg.host}:${cfg.port} (${bot.version})`)
    console.log(`Give orders in game chat ("${bot.username}, mine me 15 diamonds and make a chestplate and helmet" or "!status"), or type them here.`)
  })

  // chat orders: "Chimera, ..." / "!..." / a whisper
  const addressed = (message: string): string | null => {
    const name = bot.username.toLowerCase()
    const m = message.trim()
    if (m.startsWith('!')) return m.slice(1).trim()
    if (m.toLowerCase().startsWith(name)) return m.slice(name.length).replace(/^[\s,:]+/, '')
    return null
  }
  bot.on('chat', (username, message) => {
    if (username === bot.username || (cfg.owners.length && !cfg.owners.includes(username))) return
    const text = addressed(message)
    if (text) instruct(text, username)
  })
  bot.on('whisper', (username, message) => {
    if (username === bot.username || (cfg.owners.length && !cfg.owners.includes(username))) return
    instruct(message, username)
  })

  bot.on('kicked', (reason) => console.error('kicked:', typeof reason === 'string' ? reason : JSON.stringify(reason)))
  bot.on('error', (err) => console.error('error:', err.message))
  bot.on('death', () => say('I died. Respawning.'))
  bot.on('end', (reason) => {
    console.log('disconnected:', reason)
    agent?.stop()
    bridge?.close()
    process.exit(0)
  })
  process.on('SIGINT', () => bot.quit('shutdown'))
}

if (cfg.body === 'mod') {
  runMod().catch((err: Error) => {
    console.error(`Could not start: ${err.message}`)
    if (/ENOENT|ECONNREFUSED/.test(err.message)) {
      console.error('Is Minecraft running with the Chimera Body mod installed? (mods/chimera-body-*.jar, Fabric loader profile)')
    }
    process.exit(1)
  })
} else runMineflayer()
