// Builds the Chimera Body Fabric mod against the Minecraft 26.3 the official
// launcher installed. Needs Node and a JDK 25+, on Windows, macOS or Linux.
//
//   pnpm mod:build     (node mod/build.mjs)            -> mod/build/chimera-body-<version>.jar
//   pnpm mod:install   (node mod/build.mjs --install)  -> also copies it into the game's mods folder
import { buildMod } from './lib.mjs'

try {
  buildMod({ install: process.argv.includes('--install') })
} catch (e) {
  console.error(e.message)
  process.exit(1)
}
