import { Agent } from '../src/Agent.ts'
import { SimBot } from '../src/sim/SimBot.ts'
import { GridWorld } from '../src/world/GridWorld.ts'

// rolling terrain: a step, a 3-high wall with a gap, a drop
const w = new GridWorld()
for (let x = -20; x <= 80; x++)
  for (let z = -20; z <= 30; z++) {
    let h = 63
    if (x >= 15 && x < 22) h = 64
    if (x >= 22 && x < 30) h = 61 // drop of 3
    if (x >= 30) h = 62 // step back up by 1
    w.fill(x, 55, z, x, h, z, 'stone')
  }
for (let z = -20; z <= 30; z++) if (z !== 14) w.fill(35, 63, z, 35, 65, z, 'stone') // wall with one opening at z=14

const sim = new SimBot(w, { x: 8.5, y: 64, z: 8.5 })
const agent = new Agent(sim.asBody(), { voxels: w, autonomous: false })
agent.bb.bus.on('LOG', (e) => { if (!e.msg.startsWith('ORC')) console.log(`[t${e.tick}] ${e.level} ${e.msg}`) })
agent.bb.bus.on('TASK_COMPLETE', (e) => console.log(`[t${agent.bb.tick}] TASK_COMPLETE ${e.mode} ${e.reason} ${JSON.stringify(e.detail ?? {})}`))
agent.start()
agent.orc!.setDirective({ type: 'goto', x: 60.5, z: 8.5 })
let done = false
agent.bb.bus.on('TASK_COMPLETE', (e) => { if (e.reason === 'ARRIVED' || e.reason === 'UNREACHABLE') done = true })
const n = sim.run(2000, () => done)
const p = sim.entity.position
console.log(`ticks=${n} pos=(${p.x.toFixed(2)}, ${p.y.toFixed(2)}, ${p.z.toFixed(2)}) p99=${agent.bb.tickStats.p99Micros.toFixed(0)}us max=${agent.bb.tickStats.maxMicros.toFixed(0)}us rejected=${agent.dispatcher.rejected}`)
