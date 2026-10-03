// Launches a separate offline Fabric 26.3 client with the built mod, in its
// own game folder (mod/run), joined straight to the local test server
// (pnpm server26:up). For testing the mod without touching your real game
// folder or account. Start the brain against it with MC_DIR=mod/run.
// CHIMERA_PORT moves the mod's brain port (default 25599), so this can run
// beside your own game; then start the brain with the same MOD_PORT.
//
//   pnpm mod:build && pnpm mod:dev
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { argfile, assetIndex, BUILD_DIR, classpath, EXE, fabricProfile, jdkBin, minecraftDir, MOD_DIR } from './lib.mjs'

const isModJar = (f) => /^chimera-body-.*\.jar$/.test(f)

try {
  const jar = existsSync(BUILD_DIR) ? readdirSync(BUILD_DIR).find(isModJar) : undefined
  if (!jar) throw new Error('No mod jar yet: run pnpm mod:build first.')
  const runDir = join(MOD_DIR, 'run')
  const mods = join(runDir, 'mods')
  mkdirSync(mods, { recursive: true })
  for (const f of readdirSync(mods)) if (isModJar(f)) rmSync(join(mods, f))
  copyFileSync(join(BUILD_DIR, jar), join(mods, jar))
  const options = join(runDir, 'options.txt')
  if (!existsSync(options)) {
    // keep ticking when unfocused, skip first-run screens, stay light
    const lines = ['pauseOnLostFocus:false', 'onboardAccessibility:false', 'tutorialStep:none', 'joinedFirstServer:true', 'skipMultiplayerWarning:true', 'renderDistance:8', 'simulationDistance:6', 'maxFps:30', 'soundCategory_master:0.0']
    writeFileSync(options, `${lines.join('\n')}\n`)
  }
  const args = [
    ...(process.platform === 'darwin' ? ['-XstartOnFirstThread'] : []), // macOS: the window must own the main thread
    '-Xmx3G',
    '-DFabricMcEmu= net.minecraft.client.main.Main ',
    `-Dchimera.port=${process.env.CHIMERA_PORT ?? 25599}`,
    argfile(join(BUILD_DIR, 'dev-client.args'), ['-cp', classpath({ run: true }).join(delimiter)]),
    'net.fabricmc.loader.impl.launch.knot.KnotClient',
    '--username', process.env.DEV_NAME ?? 'ChimeraDev',
    '--version', fabricProfile(),
    '--versionType', 'release',
    '--gameDir', runDir,
    '--assetsDir', join(minecraftDir(), 'assets'),
    '--assetIndex', assetIndex(),
    '--uuid', '4f1c2b3a5d6e47f89a0b1c2d3e4f5a6b',
    '--accessToken', '0',
    '--userType', 'legacy',
    '--quickPlayMultiplayer', `127.0.0.1:${process.env.MC26_PORT ?? 25566}`,
  ]
  const child = spawn(join(jdkBin(), `java${EXE}`), args, { stdio: 'inherit', cwd: MOD_DIR })
  console.log(`dev client pid ${child.pid}`)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig))
  child.on('exit', (code) => process.exit(code ?? 1))
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
