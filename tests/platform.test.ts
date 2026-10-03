import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it } from 'vitest'
import { argfile, minecraftDir as buildScriptsDir } from '../mod/lib.mjs'
import { minecraftDir } from '../src/platform.ts'

describe('running on Windows, macOS and Linux', () => {
  it('finds the launcher game folder on each OS, and MC_DIR wins', () => {
    for (const dir of [minecraftDir, buildScriptsDir]) {
      expect(dir({ APPDATA: 'C:\\Users\\Alex\\AppData\\Roaming' }, 'win32', 'C:\\Users\\Alex')).toBe('C:\\Users\\Alex\\AppData\\Roaming\\.minecraft')
      expect(dir({}, 'win32', 'C:\\Users\\Alex')).toBe('C:\\Users\\Alex\\AppData\\Roaming\\.minecraft')
      expect(dir({}, 'darwin', '/Users/alex')).toBe('/Users/alex/Library/Application Support/minecraft')
      expect(dir({}, 'linux', '/home/alex')).toBe('/home/alex/.minecraft')
      expect(dir({ MC_DIR: 'D:\\Games\\mc' }, 'win32', 'C:\\Users\\Alex')).toBe('D:\\Games\\mc')
    }
  })

  it('writes Java argument files that survive Windows paths with spaces', () => {
    const file = join(tmpdir(), `chimera-argfile-${process.pid}.args`)
    const at = argfile(file, ['-cp', 'C:\\Users\\Alex Smith\\.minecraft\\libraries\\a.jar;C:\\b.jar'])
    expect(at).toBe(`@${file}`)
    expect(readFileSync(file, 'utf8')).toBe('"-cp"\n"C:/Users/Alex Smith/.minecraft/libraries/a.jar;C:/b.jar"\n')
    rmSync(file)
  })
})
