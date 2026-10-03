// Reads schematic files with the mod's loader, without starting Minecraft, and
// prints size, palette and materials:   pnpm check:schematic <file>...
// (builds the mod first; uses the game jar the launcher installed)
import { mkdirSync, rmSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { argfile, BUILD_DIR, buildMod, classpath, EXE, jdkBin, MOD_DIR, run } from './lib.mjs'

try {
  // pnpm runs scripts from the project folder; file names are relative to where the command was typed
  const cwd = process.env.INIT_CWD ?? process.cwd()
  const files = process.argv.slice(2).map((f) => resolve(cwd, f))
  if (!files.length) throw new Error('usage: pnpm check:schematic <file>...')
  buildMod({ quiet: true })
  const bin = jdkBin()
  const cp = classpath()
  const classes = join(BUILD_DIR, 'classes')
  const out = join(BUILD_DIR, 'check')
  rmSync(out, { recursive: true, force: true })
  mkdirSync(out, { recursive: true })
  const source = join(MOD_DIR, 'src', 'check', 'java', 'dev', 'chimera', 'body', 'SchematicCheck.java')
  const options = ['--release', '25', '-proc:none', '-encoding', 'UTF-8', '-Xlint:all,-processing', '-Werror']
  run(join(bin, `javac${EXE}`), [argfile(join(BUILD_DIR, 'check-javac.args'), [...options, '-cp', [...cp, classes].join(delimiter), '-d', out, source])])
  run(join(bin, `java${EXE}`), [argfile(join(BUILD_DIR, 'check-java.args'), ['-cp', [out, classes, ...cp].join(delimiter)]), 'dev.chimera.body.SchematicCheck', ...files])
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
