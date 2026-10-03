// Types for lib.mjs, so the TypeScript scripts (scripts/server-26.ts) can use it.
import type { SpawnSyncOptions } from 'node:child_process'

export declare const MOD_DIR: string
export declare const BUILD_DIR: string
export declare const MC_VERSION: string
export declare const EXE: string
export declare const LINT: string
export declare function minecraftDir(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, home?: string): string
export declare function fabricProfile(mcDir?: string): string
export declare function assetIndex(): string
export declare function classpath(opts?: { run?: boolean }): string[]
export declare function jdkBin(): string
export declare function argfile(file: string, args: string[]): string
export declare function run(cmd: string, args: string[], opts?: SpawnSyncOptions): void
export declare function buildMod(opts?: { install?: boolean; quiet?: boolean }): string
export declare function installMod(jar: string): void
