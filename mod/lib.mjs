// Shared by the mod's build and dev scripts. Plain Node with no dependencies,
// so it runs before `pnpm install`, on Windows, macOS and Linux alike: where
// the game is installed, which JDK to use, and the classpath of the installed
// Minecraft + Fabric loader (read from the official launcher's version files).
import { spawnSync } from 'node:child_process'
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, posix, relative, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

export const MOD_DIR = dirname(fileURLToPath(import.meta.url))
export const BUILD_DIR = join(MOD_DIR, 'build')
export const MC_VERSION = process.env.MC_VERSION ?? '26.3'
export const EXE = process.platform === 'win32' ? '.exe' : ''

/** The official launcher's game folder on this OS, or MC_DIR (the same rule as src/platform.ts). */
export function minecraftDir(env = process.env, platform = process.platform, home = homedir()) {
  if (env.MC_DIR) return env.MC_DIR
  switch (platform) {
    case 'win32':
      return win32.join(env.APPDATA ?? win32.join(home, 'AppData', 'Roaming'), '.minecraft')
    case 'darwin':
      return posix.join(home, 'Library', 'Application Support', 'minecraft')
    default:
      return posix.join(home, '.minecraft')
  }
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'))

/** Newest first, comparing the numbers in the names ("jdk-25.0.1" > "jdk-21.0.4", "0.19.10" > "0.19.5"). */
function byVersionDesc(a, b) {
  const na = a.match(/\d+/g)?.map(Number) ?? []
  const nb = b.match(/\d+/g)?.map(Number) ?? []
  for (let i = 0; i < Math.max(na.length, nb.length); i++) {
    const d = (nb[i] ?? -1) - (na[i] ?? -1)
    if (d) return d
  }
  return 0
}

/** The installed Fabric loader profile for MC_VERSION (the newest loader), or FABRIC_PROFILE. */
export function fabricProfile(mcDir = minecraftDir()) {
  if (process.env.FABRIC_PROFILE) return process.env.FABRIC_PROFILE
  let names = []
  try {
    names = readdirSync(join(mcDir, 'versions'))
  } catch {
    /* no versions folder: reported below */
  }
  const found = names.filter((n) => n.startsWith('fabric-loader-') && n.endsWith(`-${MC_VERSION}`)).sort(byVersionDesc)
  if (!found.length) {
    throw new Error(`No Fabric loader for Minecraft ${MC_VERSION} in ${join(mcDir, 'versions')}. Install it with the Fabric installer (https://fabricmc.net/use/installer/), or set MC_DIR to your game folder.`)
  }
  return found[0]
}

function vanillaJson(mcDir) {
  const file = join(mcDir, 'versions', MC_VERSION, `${MC_VERSION}.json`)
  if (!existsSync(file)) throw new Error(`Minecraft ${MC_VERSION} is not installed in ${mcDir}. Play ${MC_VERSION} once from the official launcher, or set MC_DIR to your game folder.`)
  return readJson(file)
}

/** The asset index the installed game uses (for launching a dev client). */
export function assetIndex() {
  return vanillaJson(minecraftDir()).assetIndex.id
}

const OS_NAME = { darwin: 'osx', linux: 'linux', win32: 'windows' }[process.platform]

/** Launcher rule semantics: with rules present, start disallowed; each matching rule sets allow/disallow. */
function allowed(lib) {
  if (!lib.rules?.length) return true
  let ok = false
  for (const r of lib.rules) {
    if (r.os?.name && r.os.name !== OS_NAME) continue
    ok = r.action === 'allow'
  }
  return ok
}

function pathOf(lib) {
  if (lib.downloads?.artifact?.path) return lib.downloads.artifact.path
  const [group, artifact, ver, classifier] = lib.name.split(':')
  return `${group.replaceAll('.', '/')}/${artifact}/${ver}/${artifact}-${ver}${classifier ? `-${classifier}` : ''}.jar`
}

/**
 * Jars of the installed game and Fabric loader, Fabric's first. `run` adds the
 * native libraries, for launching rather than compiling.
 */
export function classpath({ run = false } = {}) {
  const mcDir = minecraftDir()
  const vanilla = vanillaJson(mcDir)
  const profile = fabricProfile(mcDir)
  const fabric = readJson(join(mcDir, 'versions', profile, `${profile}.json`))
  const seen = new Set()
  const out = []
  const add = (lib) => {
    if (!allowed(lib)) return
    const isNative = lib.name.split(':').length > 3 && /natives/.test(lib.name)
    if (isNative && !run) return
    // a library already supplied by Fabric (asm) wins over vanilla's copy
    const key = lib.name.split(':').slice(0, 2).join(':') + (isNative ? `:${lib.name.split(':')[3]}` : '')
    if (seen.has(key)) return
    seen.add(key)
    const p = join(mcDir, 'libraries', pathOf(lib))
    if (!existsSync(p)) throw new Error(`Missing library ${lib.name} (${p}). Play ${MC_VERSION} once from the official launcher.`)
    out.push(p)
  }
  for (const lib of fabric.libraries) add(lib)
  for (const lib of vanilla.libraries) add(lib)
  out.push(join(mcDir, 'versions', MC_VERSION, `${MC_VERSION}.jar`))
  return out
}

/** Where JDKs usually live on this OS, newest first. */
function installedJdks() {
  const each = (dir, ...tail) => {
    try {
      return readdirSync(dir).sort(byVersionDesc).map((n) => join(dir, n, ...tail))
    } catch {
      return []
    }
  }
  switch (process.platform) {
    case 'darwin':
      return ['/opt/homebrew/opt/openjdk/bin', '/usr/local/opt/openjdk/bin', ...each('/Library/Java/JavaVirtualMachines', 'Contents', 'Home', 'bin')]
    case 'win32': {
      const bases = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')].filter(Boolean)
      const vendors = ['Java', 'Eclipse Adoptium', 'Microsoft', 'Zulu', 'BellSoft', 'Amazon Corretto', 'Semeru']
      return bases.flatMap((b) => vendors.flatMap((v) => each(join(b, v), 'bin')))
    }
    default:
      return each('/usr/lib/jvm', 'bin')
  }
}

function javaMajor(bin) {
  const r = spawnSync(join(bin, `java${EXE}`), ['-version'], { encoding: 'utf8', windowsHide: true })
  const m = /version "(\d+)/.exec(`${r.stderr ?? ''}${r.stdout ?? ''}`)
  return m ? Number(m[1]) : null
}

let jdk = null

/**
 * The bin folder of a JDK 25 or newer (java, javac and jar): JAVA_HOME first,
 * then the usual install places, then the PATH.
 */
export function jdkBin() {
  if (jdk) return jdk
  const path = (process.env.PATH ?? '').split(delimiter).filter((d) => d && !(process.platform === 'darwin' && d === '/usr/bin')) // macOS: /usr/bin/java is a stub
  const candidates = [...(process.env.JAVA_HOME ? [join(process.env.JAVA_HOME, 'bin')] : []), ...installedJdks(), ...path]
  const tooOld = []
  for (const bin of new Set(candidates)) {
    if (!existsSync(join(bin, `javac${EXE}`)) || !existsSync(join(bin, `jar${EXE}`))) continue
    const v = javaMajor(bin)
    if (v !== null && v >= 25) return (jdk = bin)
    tooOld.push(`${bin} is Java ${v ?? '?'}`)
  }
  throw new Error(`Needs a JDK 25 or newer${tooOld.length ? ` (${tooOld.join('; ')})` : ''}. Install one, e.g. Temurin 25 from https://adoptium.net, or set JAVA_HOME to it.`)
}

/**
 * Write a Java @argfile and return the argument that reads it: keeps long
 * classpaths off the command line (Windows caps its length). Paths use
 * forward slashes, which Java accepts on Windows too.
 */
export function argfile(file, args) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${args.map((a) => `"${a.replaceAll('\\', '/').replaceAll('"', '\\"')}"`).join('\n')}\n`)
  return `@${file}`
}

/** Run a tool, failing loudly. */
export function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: 'inherit', windowsHide: true, ...opts })
  if (r.error) throw r.error
  if (r.status !== 0) throw new Error(`${basename(cmd)} failed (exit ${r.status})`)
}

/**
 * Every javac warning about our own code fails the build, but not "classfile":
 * those are about other people's jars (the game and gson refer to annotation
 * types that are not on the classpath), and JDK 25 prints one for each.
 */
export const LINT = 'all,-processing,-serial,-classfile'

/**
 * Compile the mod against the installed game and pack the jar; returns its
 * path. 26.3 ships unobfuscated, so plain javac against the game jar is
 * enough (no Gradle or Loom).
 */
export function buildMod({ install = false, quiet = false } = {}) {
  const meta = readJson(join(MOD_DIR, 'src', 'main', 'resources', 'fabric.mod.json'))
  const jar = join(BUILD_DIR, `chimera-body-${meta.version}.jar`)
  const bin = jdkBin()
  const classes = join(BUILD_DIR, 'classes')
  rmSync(classes, { recursive: true, force: true })
  mkdirSync(classes, { recursive: true })
  const src = join(MOD_DIR, 'src', 'main', 'java')
  const sources = readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.java')).sort().map((f) => join(src, f))
  const options = ['--release', '25', '-proc:none', '-encoding', 'UTF-8', `-Xlint:${LINT}`, '-Werror']
  run(join(bin, `javac${EXE}`), [argfile(join(BUILD_DIR, 'javac.args'), [...options, '-cp', classpath().join(delimiter), '-d', classes, ...sources])])
  cpSync(join(MOD_DIR, 'src', 'main', 'resources'), classes, { recursive: true })
  // an older version left here would load beside the new one
  for (const f of readdirSync(BUILD_DIR)) if (/^chimera-body-.*\.jar$/.test(f)) rmSync(join(BUILD_DIR, f))
  run(join(bin, `jar${EXE}`), ['--create', '--file', jar, '-C', classes, '.'])
  if (!quiet) console.log(`built ${relative(process.cwd(), jar)}`)
  if (install) installMod(jar)
  return jar
}

/** Copy the jar into the game's mods folder, replacing any older version. */
export function installMod(jar) {
  const mods = join(minecraftDir(), 'mods')
  mkdirSync(mods, { recursive: true })
  try {
    for (const f of readdirSync(mods)) if (/^chimera-body-.*\.jar$/.test(f)) rmSync(join(mods, f))
    copyFileSync(jar, join(mods, basename(jar)))
  } catch (e) {
    // Windows keeps the jar of a running game locked
    if (e.code === 'EBUSY' || e.code === 'EPERM') throw new Error(`Could not replace the mod in ${mods}: close Minecraft first.`)
    throw e
  }
  console.log(`installed into ${mods}`)
}
