import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/**
 * The official launcher's game folder on this OS, or MC_DIR. (mod/lib.mjs has
 * the same rule for the build scripts.)
 */
export function minecraftDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home = homedir()): string {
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
