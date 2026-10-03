import type { BuildHands } from './BuildHands.ts'
import { cardinal, CellStatus, inFront, moved, type Placement, type Site, turned } from './Site.ts'

export interface BuildCommandContext {
  hands: BuildHands
  /** Where the player stands and which way they look (mineflayer yaw). */
  me(): { position: { x: number; y: number; z: number }; yaw: number }
  /** How many of an item the inventory holds. */
  have(item: string): number
  /** Can the agent get this item itself (chop, mine, smelt, craft or hunt)? */
  canGet(item: string, count: number): boolean
  say(line: string): void
  /** Start or resume building the site the ghost shows; returns what to tell the player. */
  start?(site: Site): string
  /** Stop working on the build (the site and ghost stay). */
  stop?(): void
  /** Start digging out a cleared area's site (`all`: player-made blocks too); returns what to tell the player. */
  clear?(site: Site, all: boolean): string
}

const USAGE = [
  'Put .litematic, .schem, .schematic or .nbt files in your schematics folder, then:',
  '/chimera build <name> shows it in front of you, with what it takes.',
  '/chimera build rotate [left] | flip | move <x> <y> <z> | up | down | left | right | forward | back [n] | here',
  '/chimera build go starts building.  Also: status, list, cancel.',
]
/** Material lines list this many kinds before "and N more". */
const LIST_KINDS = 12

/**
 * `/chimera build ...`: picking a schematic, placing its ghost, turning and
 * moving it, and what it takes. Handled here directly (no LLM), so it answers
 * at once and takes file names literally.
 */
export class BuildCommands {
  constructor(private readonly ctx: BuildCommandContext) {}

  static matches(text: string): boolean {
    return /^\s*(build|clear|pos1|pos2|deselect|selection)(\s|$)/i.test(text) || DIG_OUT.test(text)
  }

  get site(): Site | null {
    return this.ctx.hands.site
  }

  /** Run one command; every line of the answer is also said in chat. */
  async handle(text: string): Promise<string> {
    let lines: string[]
    try {
      const t = text.trim()
      lines = /^build\b/i.test(t) ? await this.run(t.replace(/^build\s*/i, '').trim()) : await this.area(t)
    } catch (err) {
      lines = [String((err as Error).message ?? err)]
    }
    for (const l of lines) this.ctx.say(l)
    return lines.join('\n')
  }

  private async run(args: string): Promise<string[]> {
    const words = args.split(/\s+/).filter(Boolean)
    const word = (words[0] ?? '').toLowerCase()
    const num = (i: number, d: number) => {
      const v = Number(words[i])
      return Number.isFinite(v) ? Math.trunc(v) : d
    }
    switch (word) {
      case '':
      case 'help':
        return USAGE
      case 'list':
        return this.list()
      case 'cancel':
      case 'clear':
      case 'remove':
        return this.cancel()
      case 'status':
      case 'materials':
        return this.status()
      case 'go':
      case 'start':
      case 'resume':
        return this.go()
      case 'rotate':
      case 'turn':
        return this.adjust((p, s) => turned(p, s, /^(left|ccw|counterclockwise|anticlockwise)$/i.test(words[1] ?? '') ? -1 : 1))
      case 'flip':
      case 'mirror':
        return this.adjust((p) => ({ ...p, mirror: !p.mirror }))
      case 'move':
        if (words.length < 4) return ['Move it by x y z blocks, e.g. /chimera build move 0 -1 3 (or use up, down, left, right, forward, back).']
        return this.adjust((p) => moved(p, num(1, 0), num(2, 0), num(3, 0)))
      case 'up':
        return this.adjust((p) => moved(p, 0, num(1, 1), 0))
      case 'down':
        return this.adjust((p) => moved(p, 0, -num(1, 1), 0))
      case 'forward':
      case 'back':
      case 'left':
      case 'right':
        return this.adjust((p) => this.relative(p, word, num(1, 1)))
      case 'here':
        return this.adjust((p, s) => {
          const me = this.ctx.me()
          return inFront(p.file, s, me.position, me.yaw, p.rotation, p.mirror)
        })
      default:
        return this.show(args)
    }
  }

  /* ------------------------------ clearing an area ------------------------------ */

  /** clear [all | cancel], pos1, pos2, deselect, selection. */
  private async area(t: string): Promise<string[]> {
    const { hands } = this.ctx
    const word = (t.split(/\s+/)[0] ?? '').toLowerCase()
    if (word === 'pos1' || word === 'pos2') {
      const p = this.ctx.me().position
      await hands.markCorner(word === 'pos1' ? 1 : 2, { x: Math.floor(p.x), y: Math.floor(p.y + 1e-3), z: Math.floor(p.z) })
      return [] // the body says where the corner went
    }
    if (word === 'deselect') {
      await hands.clearSelection()
      return ['Selection cleared.']
    }
    const { a, b } = hands.selection
    if (word === 'selection') {
      if (!a && !b) return ['Nothing selected. Hold a stick: left-click one corner, right-click the opposite one.']
      if (!a || !b) return [`One corner so far: ${fmt((a ?? b)!)}. Mark the other one.`]
      return [`Selected ${fmt(a)} to ${fmt(b)}: ${size(a, b)}.`]
    }
    if (/^clear\s+(cancel|stop)\b/i.test(t)) {
      if (!this.site?.clearing) return ['Not clearing anything.']
      this.ctx.stop?.()
      await hands.clearSite()
      return ['Stopped clearing. What is dug out stays dug out.']
    }
    if (!a || !b) return ['Mark the area first: hold a stick, left-click one corner and right-click the opposite one (or stand on each corner and say /chimera pos1, /chimera pos2).']
    const site = await hands.clearArea(a, b)
    if (!this.ctx.clear) return ['Clearing needs the brain to be running jobs.']
    return [this.ctx.clear(site, /\ball\b/i.test(t))]
  }

  /* ------------------------------ commands ------------------------------ */

  private async list(): Promise<string[]> {
    const { dir, files } = await this.ctx.hands.listSchematics()
    if (files.length === 0) return [`Your schematics folder is empty. Put .litematic, .schem, .schematic or .nbt files in ${dir}`]
    return [`Schematics (${files.length}): ${files.map((f) => f.name).join(', ')}`]
  }

  /** Load a schematic and show it in front of the player. */
  private async show(name: string): Promise<string[]> {
    const file = await this.resolve(name)
    const info = await this.ctx.hands.loadSchematic(file)
    const me = this.ctx.me()
    const site = await this.ctx.hands.placeSite(inFront(info.file, info.size, me.position, me.yaw))
    return [
      this.header(site),
      ...this.materials(site),
      'The ghost shows where it goes. Adjust with /chimera build rotate | flip | move <x> <y> <z> | up | down | here, then /chimera build go.',
    ]
  }

  private async adjust(f: (p: Placement, schemSize: [number, number, number]) => Placement): Promise<string[]> {
    const site = this.site
    if (!site) return ['No build shown yet. /chimera build <name> shows one (/chimera build list).']
    const next = await this.ctx.hands.placeSite(f(site.placement, site.schemSize))
    return [`${next.file} is now at ${next.ox} ${next.oy} ${next.oz}${next.rotation ? `, turned ${next.rotation * 90}°` : ''}${next.mirror ? ', mirrored' : ''}.${this.inTheWay(next)}`]
  }

  private relative(p: Placement, dir: string, n: number): Placement {
    const [fx, fz] = cardinal(this.ctx.me().yaw)
    const [dx, dz] = dir === 'forward' ? [fx, fz] : dir === 'back' ? [-fx, -fz] : dir === 'right' ? [-fz, fx] : [fz, -fx]
    return moved(p, dx * n, 0, dz * n)
  }

  private go(): string[] {
    const site = this.site
    if (!site) return ['No build shown yet. /chimera build <name> shows one first.']
    if (site.clearing && this.ctx.clear) return [this.ctx.clear(site, false)]
    if (!this.ctx.start) return ['Placing the blocks comes in the next update. For now this shows the ghost and what it takes.']
    return [this.ctx.start(site)]
  }

  private async cancel(): Promise<string[]> {
    if (!this.site) return ['There is no build to cancel.']
    this.ctx.stop?.()
    await this.ctx.hands.clearSite()
    return ['Build cancelled and the ghost removed. Nothing was torn down.']
  }

  private status(): string[] {
    const site = this.site
    if (!site) return ['No build. /chimera build list shows your schematics.']
    return [this.header(site), ...this.materials(site)]
  }

  /* ------------------------------ answers ------------------------------ */

  private header(site: Site): string {
    const { done, total } = site.progress()
    const where = `at ${site.ox} ${site.oy} ${site.oz}`
    const progress = done === 0 ? `${total} blocks` : done >= total ? `all ${total} blocks in place` : `${done} of ${total} blocks in place`
    return `${site.file} (${site.format}): ${site.sx} × ${site.sy} × ${site.sz}, ${progress}, ${where}.`
  }

  /** What it takes, what is still missing from the inventory, and what is skipped. */
  private materials(site: Site): string[] {
    const need = site.needed()
    const lines: string[] = []
    if (need.size === 0) {
      lines.push('Every block is already in place.')
    } else {
      lines.push(`It takes ${amounts([...need])}.`)
      // it builds with what is in the inventory (fetching missing blocks itself comes later)
      const missing: Array<[string, number]> = []
      for (const [item, count] of need) {
        const short = count - this.ctx.have(item)
        if (short > 0) missing.push([item, short])
      }
      if (missing.length === 0) lines.push('You have all of it.')
      else lines.push(`Still to get: ${amounts(missing)}. I build with what's in the inventory, so bring those (and some dirt or cobblestone for scaffolding).`)
    }
    const skipped = [...site.skipped()]
    if (skipped.length) lines.push(`Skipping ${skipped.map(([why, n]) => `${n} (${why})`).join(', ')}.`)
    const way = this.inTheWay(site)
    if (way) lines.push(way.trim())
    return lines
  }

  private inTheWay(site: Site): string {
    const c = site.counts()
    const n = c[CellStatus.WRONG] + c[CellStatus.CLEAR]
    if (n === 0) return ''
    return ` ${n} block${n === 1 ? ' is' : 's are'} in the way (outlined in red). I only clear natural ground and plants.`
  }

  /** A file name from what the player typed: exact, without the extension, or a unique start of one. */
  private async resolve(name: string): Promise<string> {
    const { dir, files } = await this.ctx.hands.listSchematics()
    if (files.length === 0) throw new Error(`Your schematics folder is empty. Put .litematic, .schem, .schematic or .nbt files in ${dir}`)
    const want = name.toLowerCase()
    const names = files.map((f) => f.name)
    const bare = (f: string) => f.toLowerCase().replace(/\.(litematic|schem|schematic|nbt)$/, '')
    const pick =
      names.find((f) => f.toLowerCase() === want) ??
      names.find((f) => bare(f) === want) ??
      only(names.filter((f) => bare(f).startsWith(want))) ??
      only(names.filter((f) => bare(f).includes(want)))
    if (pick) return pick
    const close = names.filter((f) => bare(f).includes(want) || want.includes(bare(f)))
    if (close.length > 1) throw new Error(`Which one? ${close.join(', ')}`)
    throw new Error(`There's no schematic called ${name}. You have: ${names.join(', ')}`)
  }
}

/** "dig it out", "dig this all out": the same as clear. */
const DIG_OUT = /^\s*dig (it|this|that|the area|everything)( all)? out\b/i

function fmt(p: { x: number; y: number; z: number }): string {
  return `${p.x} ${p.y} ${p.z}`
}

function size(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): string {
  const [sx, sy, sz] = [Math.abs(a.x - b.x) + 1, Math.abs(a.y - b.y) + 1, Math.abs(a.z - b.z) + 1]
  return `${sx} × ${sy} × ${sz} (${sx * sy * sz} blocks)`
}

function only<T>(xs: T[]): T | undefined {
  return xs.length === 1 ? xs[0] : undefined
}

export function amounts(items: Array<[string, number]>): string {
  const shown = items.slice(0, LIST_KINDS).map(([item, n]) => `${n} ${plural(item.replace(/_/g, ' '), n)}`)
  if (items.length > LIST_KINDS) shown.push(`${items.length - LIST_KINDS} more kinds`)
  return shown.join(', ')
}

/** Materials read as stuff ("25 cobblestone", "8 white wool"); things get an s ("15 oak logs", "2 torches"). */
const MASS = /(stone|glass|dirt|sand|gravel|clay|snow|wool|terracotta|concrete|concrete powder|ice|rack|deepslate|granite|diorite|andesite|tuff|calcite|basalt|obsidian|moss block|mud|soil|bricks|planks|stairs|leaves|glowstone|redstone|bamboo|kelp|wheat|hay bale|scaffolding|moss carpet|copper)$/

export function plural(name: string, n: number): string {
  if (n === 1 || MASS.test(name) || name.endsWith('s')) return name
  return /(ch|sh|x)$/.test(name) ? `${name}es` : `${name}s`
}
