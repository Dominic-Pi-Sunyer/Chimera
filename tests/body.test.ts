import { once } from 'node:events'
import { createServer, type Server, type Socket } from 'node:net'
import { deflateSync } from 'node:zlib'
import minecraftData from 'minecraft-data'
import prismarineBlock from 'prismarine-block'
import { Vec3 } from 'vec3'
import { afterEach, describe, expect, it } from 'vitest'
import { DATA_VERSION, MOD_PROTOCOL, ModBody } from '../src/body/ModBody.ts'
import { ModWorld } from '../src/body/ModWorld.ts'
import { StateFlag, StateMapper } from '../src/body/StateMapper.ts'
import { BlockClassifier, UNLOADED } from '../src/perception/BlockClassifier.ts'

const data = minecraftData(DATA_VERSION)
const Block = prismarineBlock(DATA_VERSION)

/** "minecraft:name[k=v,...]" the way the mod's BlockStateParser.serialize writes it. */
function serialize(stateId: number): string {
  const b = Block.fromStateId(stateId, 0)
  const props = Object.entries(b.getProperties())
  return `minecraft:${b.name}${props.length ? `[${props.map(([k, v]) => `${k}=${v}`).join(',')}]` : ''}`
}

describe('StateMapper', () => {
  const mapper = new StateMapper(DATA_VERSION)

  it('maps every state of property-heavy blocks back to the same id', () => {
    for (const name of ['oak_stairs', 'oak_leaves', 'furnace', 'water', 'redstone_wire', 'oak_log', 'grass_block', 'chest', 'oak_door']) {
      const b = data.blocksByName[name]
      for (let s = b.minStateId!; s <= b.maxStateId!; s++) expect(mapper.map(serialize(s), 0), `${name} ${s}`).toBe(s)
    }
  })

  it('round-trips a sample across the whole registry', () => {
    const max = data.blocksArray.reduce((m, b) => Math.max(m, b.maxStateId ?? 0), 0)
    for (let s = 0; s <= max; s += 37) expect(mapper.map(serialize(s), 0)).toBe(s)
  })

  it('falls back to the default for unknown properties and by flags for unknown blocks', () => {
    expect(mapper.map('minecraft:oak_log[axis=x,brand_new=yes]', 0)).toBe(data.blocksByName.oak_log.minStateId)
    expect(mapper.map('minecraft:oak_log[axis=sideways]', 0)).toBe(data.blocksByName.oak_log.defaultState)
    expect(mapper.map('minecraft:future_rock', StateFlag.COLLIDES | StateFlag.FULL_CUBE)).toBe(data.blocksByName.stone.defaultState)
    expect(mapper.map('minecraft:future_flower', 0)).toBe(data.blocksByName.air.defaultState)
    expect(mapper.map('minecraft:future_goo', StateFlag.LAVA)).toBe(data.blocksByName.lava.defaultState)
    expect(mapper.unknownBlocks.has('minecraft:future_rock')).toBe(true)
  })
})

const STONE = data.blocksByName.stone.defaultState
const AIR = data.blocksByName.air.defaultState
const DIAMOND = data.blocksByName.diamond_ore.defaultState

/** Identity remap for the first N ids, so test chunks can use brain state ids directly. */
function identityWorld(): ModWorld {
  const w = new ModWorld(BlockClassifier.for(DATA_VERSION))
  w.remap = Uint16Array.from({ length: 30000 }, (_, i) => i)
  return w
}

/** base64(deflate(u16le[4096])) for a section filled by f(x, y, z). */
function section(f: (x: number, y: number, z: number) => number): string {
  const buf = Buffer.alloc(8192)
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) buf.writeUInt16LE(f(x, y, z), ((y << 8) | (z << 4) | x) * 2)
  return deflateSync(buf).toString('base64')
}

/** A chunk column: stone below y=64 (with an optional mixed section at y 48..63), air above. */
function column(mixed?: string): Array<number | string> {
  const secs: Array<number | string> = []
  for (let sy = -4; sy < 20; sy++) secs.push(sy < 3 ? STONE : sy === 3 && mixed ? mixed : sy === 3 ? STONE : AIR)
  return secs
}

describe('ModWorld', () => {
  it('reads uniform and packed sections, applies changes and unloads', () => {
    const w = identityWorld()
    w.loadChunk(0, 0, -4, column(section((x, y, z) => (x === 3 && y === 5 && z === 7 ? DIAMOND : STONE))))
    expect(w.stateAt(8, 10, 8)).toBe(STONE)
    expect(w.stateAt(3, 53, 7)).toBe(DIAMOND)
    expect(w.stateAt(8, 70, 8)).toBe(AIR)
    expect(w.stateAt(20, 60, 8)).toBe(UNLOADED)
    expect(w.setBlock(8, 70, 8, STONE)).toEqual({ old: AIR, now: STONE })
    expect(w.stateAt(8, 70, 8)).toBe(STONE)
    expect(w.stateAt(9, 70, 8)).toBe(AIR)
    w.unloadChunk(0, 0)
    expect(w.stateAt(8, 10, 8)).toBe(UNLOADED)
  })

  it('finds nearest blocks first and can restrict to exposed ones', () => {
    const w = identityWorld()
    // buried diamond at (3,53,7); exposed one at (12,63,12) right under the air
    w.loadChunk(0, 0, -4, column(section((x, y, z) => ((x === 3 && y === 5 && z === 7) || (x === 12 && y === 15 && z === 12) ? DIAMOND : STONE))))
    const ids = new Set([data.blocksByName.diamond_ore.id])
    const all = w.findBlocks({ point: new Vec3(3, 60, 7), maxDistance: 32, count: 5, ids })
    expect(all.map((p) => p.toString())).toEqual([new Vec3(3, 53, 7).toString(), new Vec3(12, 63, 12).toString()])
    const seen = w.findBlocks({ point: new Vec3(3, 60, 7), maxDistance: 32, count: 5, ids, exposedOnly: true })
    expect(seen.map((p) => p.toString())).toEqual([new Vec3(12, 63, 12).toString()])
    expect(w.findBlocks({ point: new Vec3(3, 60, 7), maxDistance: 4, count: 5, ids })).toEqual([])
  })
})

/* ------------------------------ ModBody against a fake mod ------------------------------ */

interface FakeMod {
  server: Server
  port: number
  sock: Socket
  received: Array<Record<string, unknown>>
  send(msg: Record<string, unknown>): void
  next(op: string): Promise<Record<string, unknown>>
}

async function fakeMod(token: string): Promise<FakeMod> {
  const server = createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as { port: number }).port
  const fake = { server, port, received: [] as Array<Record<string, unknown>>, waiters: [] as Array<{ op: string; resolve: (m: Record<string, unknown>) => void }> } as FakeMod & {
    waiters: Array<{ op: string; resolve: (m: Record<string, unknown>) => void }>
  }
  server.on('connection', (sock) => {
    fake.sock = sock
    let buf = ''
    sock.setEncoding('utf8')
    sock.on('data', (d: string) => {
      buf += d
      let nl: number
      while ((nl = buf.indexOf('\n')) >= 0) {
        const msg = JSON.parse(buf.slice(0, nl)) as Record<string, unknown>
        buf = buf.slice(nl + 1)
        if (msg.op === 'hello') {
          if (msg.token !== token) return sock.destroy()
          const states = Array.from({ length: 30000 }, (_, i) => serialize(Math.min(i, 29000)))
          fake.send({ ev: 'hello', protocol: MOD_PROTOCOL, mc: '26.3', name: 'Steve', states, stateFlags: states.map(() => 0) })
          fake.send({ ev: 'world', dim: 'minecraft:overworld', minY: -64, height: 384, entity: 7 })
          fake.send({ ev: 'chunk', x: 0, z: 0, sy: -4, secs: column() })
          fake.send({ ev: 'tick', t: 1, x: 8.5, y: 64, z: 8.5, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, ground: true, hp: 20, food: 20, sat: 5, sel: 0, enabled: true, gm: 'survival' })
          continue
        }
        const i = fake.waiters.findIndex((w) => w.op === msg.op)
        if (i >= 0) fake.waiters.splice(i, 1)[0].resolve(msg)
        else fake.received.push(msg)
      }
    })
  })
  fake.send = (msg) => fake.sock.write(`${JSON.stringify(msg)}\n`)
  fake.next = (op) => {
    const got = fake.received.find((m) => m.op === op)
    if (got) {
      fake.received.splice(fake.received.indexOf(got), 1)
      return Promise.resolve(got)
    }
    return new Promise((resolve) => fake.waiters.push({ op, resolve }))
  }
  return fake
}

describe('ModBody over the mod protocol', () => {
  let fake: FakeMod | null = null
  let body: ModBody | null = null
  afterEach(() => {
    body?.link.close()
    fake?.server.close()
  })

  const tick = (t: number) => fake!.send({ ev: 'tick', t, x: 8.5, y: 64, z: 8.5, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, ground: true, hp: 20, food: 20, sat: 5, sel: 0, enabled: true, gm: 'survival' })

  it('connects, mirrors the world, digs and batches controls', async () => {
    fake = await fakeMod('secret')
    body = await ModBody.connect({ port: fake.port, token: 'secret', oreVision: 'full' }, () => {})
    expect(body.username).toBe('Steve')
    expect(body.entity.position.y).toBe(64)
    expect(body.blockAt(new Vec3(8, 63, 8))?.name).toBe('stone')

    // dig: the mod sends the block change, then the reply
    const dug = body.dig(body.blockAt(new Vec3(8, 63, 8))!)
    const req = await fake.next('dig')
    expect([req.x, req.y, req.z]).toEqual([8, 63, 8])
    fake.send({ ev: 'blocks', list: [8, 63, 8, AIR] })
    fake.send({ ev: 'reply', id: req.id, ok: true })
    await dug
    expect(body.blockAt(new Vec3(8, 63, 8))?.name).toBe('air')

    // a failed request rejects with the mod's reason
    const bad = body.dig(body.blockAt(new Vec3(8, 62, 8))!)
    const req2 = await fake.next('dig')
    fake.send({ ev: 'reply', id: req2.id, ok: false, error: 'out of reach' })
    await expect(bad).rejects.toThrow(/out of reach/)

    // several control changes in one tick go out as one message
    body.setControlState('forward', true)
    body.setControlState('sprint', true)
    const c = await fake.next('controls')
    expect(c).toMatchObject({ forward: true, sprint: true, jump: false })
    tick(2)
    await new Promise((r) => setTimeout(r, 30))
    expect(fake.received.filter((m) => m.op === 'controls')).toHaveLength(0)

    // looks are converted to Minecraft degrees (mineflayer yaw -pi/2 = facing +X = MC -90/270)
    void body.look(-Math.PI / 2, 0)
    const look = await fake.next('look')
    expect(((look.yaw as number) % 360 + 360) % 360).toBeCloseTo(270)
  })

  it('tracks entities from full and near reports, including deaths', async () => {
    fake = await fakeMod('secret')
    body = await ModBody.connect({ port: fake.port, token: 'secret' }, () => {})
    const events: string[] = []
    body.on('entityDead', (e: { id: number }) => events.push(`dead ${e.id}`))
    body.on('entityGone', (e: { id: number }) => events.push(`gone ${e.id}`))
    const zombie = { id: 42, type: 'zombie', x: 12, y: 64, z: 8, h: 1.95, w: 0.6, vx: 0, vy: 0, vz: 0, hp: 20 }
    const creeper = { id: 43, type: 'creeper', x: 4, y: 64, z: 8, h: 1.7, w: 0.6, vx: 0, vy: 0, vz: 0, hp: 20, fuse: 0.4 }
    const pet = { id: 44, type: 'cow', x: 6, y: 64, z: 8, h: 1.4, w: 0.9, vx: 0, vy: 0, vz: 0, hp: 10, named: true, leashed: true }
    const wait = () => new Promise((r) => setTimeout(r, 20))
    fake.send({ ev: 'entities', list: [zombie, creeper, pet] })
    await wait()
    expect(body.entities[42].position.x).toBe(12)
    expect(body.entities[43].fuse).toBe(0.4)
    expect(body.entities[44]).toMatchObject({ named: true, leashed: true, baby: false })
    // a near update moves what it lists and leaves the rest alone
    fake.send({ ev: 'near', list: [{ ...zombie, x: 11, hurt: 9, hp: 11 }] })
    await wait()
    expect(body.entities[42].position.x).toBe(11)
    expect(body.entities[42].hurtTime).toBe(9)
    expect(body.entities[43]).toBeDefined()
    fake.send({ ev: 'near', list: [{ ...zombie, hp: 0, dead: true }] })
    await wait()
    expect(body.entities[42].isValid).toBe(false)
    fake.send({ ev: 'entities', list: [creeper, pet] })
    await wait()
    expect(body.entities[42]).toBeUndefined()
    expect(events).toEqual(['dead 42', 'gone 42'])
  })

  it('crafts through slot clicks on the 2x2 grid', async () => {
    fake = await fakeMod('secret')
    body = await ModBody.connect({ port: fake.port, token: 'secret' }, () => {})
    fake.send({ ev: 'inventory', slots: [[36, 'oak_log', 3, 0, 0]], carried: null })
    tick(2)
    await new Promise((r) => setTimeout(r, 20))
    const planks = data.itemsByName.oak_planks.id
    const [recipe] = body.recipesFor(planks, null, 1, null)
    expect(recipe).toBeDefined()
    // play the server: track the clicks against a tiny inventory model
    const slots = new Map<number, [string, number]>([[36, ['oak_log', 3]]])
    let carried: [string, number] | null = null
    const push = () => fake!.send({ ev: 'inventory', slots: [...slots].map(([i, [n, c]]) => [i, n, c, 0, 0]), carried })
    void (async () => {
      for (;;) {
        const m = await fake!.next('click')
        const s = m.slot as number
        const here = slots.get(s) ?? null
        if (m.mode === 'PICKUP' && m.button === 0) {
          if (!carried && here) {
            carried = here
            slots.delete(s)
          } else if (carried && !here) {
            slots.set(s, carried)
            carried = null
          }
        } else if (m.mode === 'PICKUP' && m.button === 1 && carried) {
          slots.set(s, [carried[0], (here?.[1] ?? 0) + 1])
          carried = carried[1] > 1 ? [carried[0], carried[1] - 1] : null
        } else if (m.mode === 'QUICK_MOVE' && s === 0) {
          const n = slots.get(1)?.[1] ?? 0
          slots.delete(1)
          if (n) slots.set(9, ['oak_planks', n * 4])
        }
        push()
        fake!.send({ ev: 'reply', id: m.id, ok: true, carried })
        tick(3)
      }
    })()
    await body.craft(recipe, 2)
    expect(body.inventory.items().find((i) => i.name === 'oak_planks')?.count).toBe(8)
    expect(body.inventory.items().find((i) => i.name === 'oak_log')?.count).toBe(1)
  })

  it('lists and loads schematics, shows a site and follows its status updates', async () => {
    fake = await fakeMod('secret')
    body = await ModBody.connect({ port: fake.port, token: 'secret' }, () => {})
    const listing = body.listSchematics()
    const ls = await fake.next('schematics')
    fake.send({ ev: 'reply', id: ls.id, ok: true, dir: '/game/schematics', files: [['hut.litematic', 900]] })
    expect(await listing).toEqual({ dir: '/game/schematics', files: [{ name: 'hut.litematic', bytes: 900 }] })

    const loading = body.loadSchematic('hut')
    const ld = await fake.next('buildLoad')
    expect(ld.name).toBe('hut')
    fake.send({ ev: 'reply', id: ld.id, ok: true, file: 'hut.litematic', format: 'Litematica', size: [2, 1, 1], blocks: 2 })
    expect(await loading).toEqual({ file: 'hut.litematic', format: 'Litematica', size: [2, 1, 1], blocks: 2 })

    // a 2 x 1 x 1 site: two planks, the first already placed
    const showing = body.placeSite({ file: 'hut.litematic', origin: [10, 64, 10], rotation: 1, mirror: false })
    const st = await fake.next('buildSite')
    expect(st).toMatchObject({ name: 'hut.litematic', origin: [10, 64, 10], rotation: 1, mirror: false })
    const cells = Buffer.from([1, 0, 1, 0])
    const site = {
      file: 'hut.litematic', format: 'Litematica', gen: 7, origin: [10, 64, 10], size: [1, 1, 2], schemSize: [2, 1, 1], rotation: 1, mirror: false,
      palette: [{ state: '', count: 0, flags: 0 }, { state: 'minecraft:oak_planks', item: 'oak_planks', count: 1, flags: 2 }],
      cells: deflateSync(cells).toString('base64'), status: deflateSync(Buffer.from([1, 2])).toString('base64'),
    }
    fake.send({ ev: 'reply', id: st.id, ok: true, site })
    const shown = await showing
    expect(shown.progress()).toEqual({ done: 1, total: 2 })
    expect(shown.pos(1)).toEqual({ x: 10, y: 64, z: 11 })
    expect(body.site).toBe(shown)
    // updates for an older placement are ignored; this one's apply
    fake.send({ ev: 'buildStatus', gen: 6, list: [1, 1] })
    fake.send({ ev: 'buildStatus', gen: 7, list: [1, 1] })
    await new Promise((r) => setTimeout(r, 20))
    expect(shown.progress()).toEqual({ done: 2, total: 2 })

    const getting = body.currentSite()
    const get = await fake.next('buildSite')
    expect(get.get).toBe(true)
    fake.send({ ev: 'reply', id: get.id, ok: true, site: null })
    expect(await getting).toBeNull()
    const clearing = body.clearSite()
    const clr = await fake.next('buildSite')
    expect(clr.clear).toBe(true)
    fake.send({ ev: 'reply', id: clr.id, ok: true })
    await clearing
    expect(body.site).toBeNull()
  })
})
