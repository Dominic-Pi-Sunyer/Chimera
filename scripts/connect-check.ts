import mineflayer from 'mineflayer'
import { Agent } from '../src/Agent.ts'
import { CellFlag } from '../src/perception/SyntheticLidar.ts'

const bot = mineflayer.createBot({ host: '127.0.0.1', port: 25565, username: 'ChimeraCheck', version: '1.21.4', auth: 'offline' })
bot.once('spawn', async () => {
  await bot.waitForChunksToLoad()
  const agent = new Agent(bot, { orchestrator: false })
  const p = bot.entity.position
  const { map } = agent.perceive()
  let surf = 0, gap = 0, unl = 0, water = 0
  for (let i = 0; i < map.cells; i++) { if (map.hasSurface(i)) surf++; if (map.flags[i] & CellFlag.GAP) gap++; if (map.flags[i] & CellFlag.UNLOADED) unl++; if (map.flags[i] & CellFlag.WATER) water++ }
  console.log(`spawn ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)} on ${bot.blockAt(p.offset(0, -1, 0))?.name}; lidar ${agent.lidar.lastScanMicros.toFixed(0)}us surf=${surf} gap=${gap} unloaded=${unl} water=${water} digest=${agent.hasher.currentDigest?.toString(16)}`)
  const rows: string[] = []
  for (let z = 0; z < 16; z++) { let r = ''; for (let x = 0; x < 16; x++) { const i = map.idx(x, z); r += x === 8 && z === 8 ? ' @' : map.hasSurface(i) ? String(map.surfaceY[i] - map.surfaceY[map.idx(8, 8)]).padStart(2) : ' .' } rows.push(r) }
  console.log(rows.join('\n'))
  const logs = bot.findBlocks({ matching: (b) => b.name.endsWith('_log'), maxDistance: 48, count: 5 })
  const dia = bot.findBlocks({ matching: (b) => b.name.includes('diamond_ore'), maxDistance: 128, count: 50 })
  console.log(`logs within 48: ${logs.length} (nearest ${logs[0]}); diamond ores within 128: ${dia.length}${dia[0] ? ` e.g. ${dia[0]}` : ''}`)
  bot.quit()
})
bot.on('kicked', (r) => { console.log('kicked', r); process.exit(1) })
bot.on('error', (e) => { console.log('error', e.message); process.exit(1) })
bot.on('end', () => process.exit(0))
