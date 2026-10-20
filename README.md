# Project Chimera

An autonomous Minecraft agent. You give it an order in plain English ("go mine me 15 diamonds and make a chestplate and helmet"). It works out the tech tree (wood → planks → table → pickaxes → furnace → iron → diamonds), then walks, digs, crafts and smelts until it has the items.

It can run two ways:
- **Driving your own player** in Minecraft 26.3, through the Chimera Body Fabric mod in `mod/`. Start with **[SETUP.md](SETUP.md)**.
- **As a separate player** (a mineflayer bot), described below.

## Layout

| Layer | Where | What it does |
|---|---|---|
| ORC_AI (strategy, 1 Hz) | `src/brain/Orchestrator.ts`, `Resolver.ts`, `ItemKnowledge.ts` | Turns goals into steps (mine / smelt / craft / gather) using minecraft-data recipes and drops |
| Instruction planner | `src/brain/planners/` | Free text → goals. Defaults to `agy` (Antigravity CLI). Also supports the Gemini API, or an offline rule parser |
| Mode designator (20 Hz FSM) | `src/brain/ModeDesignator.ts` | Priority FSM with a suspend stack: Wayfinding, Excavation, Interaction, and Combat, which interrupts the others and hands back when the fight is over |
| Combat (20 Hz) | `src/combat/` | Threat and arrow prediction, potential-field spacing and strafing, attack-charge and jump-crit timing, per-mob tactics |
| Perception | `src/perception/` | Synthetic LiDAR (2.5D costmap), xxHash change detection, 16³ voxel grid with dig-time costs |
| Navigation | `src/navigation/` | 2D A* that budgets blocks for bridging and pillaring; 3D A* whose edge costs are dig times |
| Actuation | `src/actuators/` | Lease-based dispatcher (one mode owns the body at a time), path follower |

## Run it locally

You need Node 20.12+, pnpm, and Docker (Docker Desktop, or Colima on macOS). Copy `.env.example` to `.env` and fill in `MC_EULA` and `RCON_PASSWORD` first. Both ports bind to `127.0.0.1` only. The server runs in offline mode, which is safe only because nothing outside your machine can reach it.

```bash
pnpm install
```

```bash
pnpm server:up
```

```bash
pnpm start
```

The bot joins as `Chimera`. To watch it, use the official launcher: **Installations → New installation → version 1.21.4 → Play**. Then go to **Multiplayer → Direct Connection → `127.0.0.1:25565`**.

The server is 1.21.4, so your 26.3 profile can't join it. Mineflayer supports versions up to 26.1, and the test server is pinned to 1.21.4.

### Giving orders

You can give orders in game chat, as a whisper, or by typing in the terminal running `pnpm start`:

- `Chimera, mine me 15 diamonds and make a chestplate and helmet`
- `!status` · `!stop` · `!come` · `!explore`
- `!get a stone pickaxe`

To give it a head start, run `pnpm tsx scripts/rcon.ts "give Chimera iron_pickaxe" "time set day"`.

### Configuration (`.env` or the environment)

| Variable | Default | |
|---|---|---|
| `MC_HOST` / `MC_PORT` | `127.0.0.1` / `25565` | |
| `MC_USERNAME` | `Chimera` | |
| `MC_VERSION` | `1.21.4` | Must be ≤ 26.1 (mineflayer's limit) |
| `MC_AUTH` | `offline` | `microsoft` to log the bot in with a real account (online-mode servers) |
| `MC_OWNERS` | (anyone) | Comma-separated players allowed to give orders. **Set this anywhere but localhost.** |
| `ORC_LLM` | `agy` if installed | `agy`, `gemini-api` (needs `GEMINI_API_KEY`), or `rules` (offline) |
| `AUTONOMOUS` | off | `1` = work through a default goal list when idle |
| `COMBAT` | on | `0` disables the threat reflex |
| `RPC_PORT` | `7777` | Loopback JSON-RPC + SSE event stream (`/rpc`, `/events`, `/health`) |
| `VERBOSE` | off | `1` for the full mode/tick log |

## Checks

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
pnpm check:planner "go mine me 15 diamonds and make a chestplate and helmet"
```

```bash
pnpm check:connect
```

- `check:planner` sends one instruction to the configured LLM backend. No Minecraft needed.
- `check:connect` joins the local server and prints what perception sees.

## Status

**Verified live on the 1.21.4 test server:**
- Joining and perception (LiDAR elevation map, ore search).
- Multi-window wayfinding: 63 blocks over 5 planning windows.
- Order parsing with both `agy` and the rule parser.
- The resolver's full tech-tree chain from an empty inventory.

**Built but not yet watched end to end in a live game:**
- Tree chopping.
- Crafting with a portable table.
- Smelting.
- Long-range excavation.
- The full diamond-armour run.

Expect to find bugs there first. The logs (`VERBOSE=1`) and `!status` show which step it's on.

**Combat: verified in the physics sim, not yet live.** `tests/combat.test.ts` covers these fights; `pnpm exec tsx scripts/combat-sim.ts` replays them with numbers:
- One zombie: dies in 3 jump-crits, no damage taken.
- Three zombies at once.
- A creeper: killed without exploding.
- A skeleton: closes the distance and kills it.
- Low health: it runs instead of fighting.
- A lava moat behind it: never backs into it.
- A fight that interrupts a walk: the walk resumes afterwards.
- Bare hands: no wasted swings.
- A sword in the bag: it draws it instead of fighting with a pickaxe.

On the mod body it only fights while it's working for you, never while you're playing yourself.

**Food: verified in the physics sim, not yet live** (`tests/hunting.test.ts`):
- When it's hungry with nothing to eat, it hunts the nearest cow, pig, sheep or chicken, collects the meat and eats.
- It plans cooking with the portable furnace when one is easy to get. Cooking itself isn't simulated.
- It spares animals with a name tag, on a lead, babies, and any near fences, beds, chests, farmland or other builds.

**Overlay (mod body): confirmed in a live 26.3 client.** The mod draws what the brain is planning in your world:
- the walking path, colored by move type,
- the dig plan,
- combat and hunting targets, and spared animals,
- and a status panel on screen.

It uses the game's own gizmo renderer and a HUD hook (`mod/.../Overlay.java`). The brain builds the data in `src/body/OverlayData.ts`. Colors are explained in [SETUP.md](SETUP.md#the-overlay).

**Building from a schematic (mod body): live-tested on the 26.3 test server.** See [SETUP.md](SETUP.md#building-from-a-schematic).
- **Reading files:** `Schematics.java` reads Litematica, WorldEdit (Sponge v1–3), old MCEdit and structure-block files, upgrading old blocks with the game's own DataFixer.
  - `pnpm check:schematic <files>` checks parsing without starting the game. It also checks every turn and mirror against vanilla's `StructureTemplate.transform`.
  - `scripts/make-schematics.ts` writes test files.
- **Placing:** `Placer.java` finds the click that gives the exact block wanted, by trying clicks against the game's own placement code. The brain then picks a spot from which an honest look at that face works.
- **Brain side:** `src/build/` has the site model, commands, planner, local navigation with scaffold pillars, and the job. The work itself runs in `src/modes/ConstructionMode.ts`.
- **Sim tests** (`tests/construction.test.ts`):
  - an 80-block hut,
  - a wall too tall to reach,
  - clearing ground and stopping at a chest,
  - a zombie mid-build,
  - running out of blocks.
- **Live run:** the 108-block test hut came out with every stair, log, slab and torch the right way round, in about two minutes. The door hit a bug, fixed since; the fix is covered by the sim tests but hasn't been seen live yet.
- **Not in yet:** fetching missing materials itself. It builds with what's in the inventory and lists the rest.

**Inventory management: sim-tested** (`tests/inventory.test.ts`).
- **What it drops:** when the inventory is full it drops bulk junk (`JUNK` in `src/actuators/Inventory.ts`). It keeps a stack of scaffold block and whatever goals and builds reserve.
- **When:** before picking up a drop it came for, and between tasks once two slots are left (`src/modes/tidy.ts`).
- **Sim scenario:** a diamond mined with 35 full stacks of cobblestone gets picked up after two stacks are thrown back down the tunnel.

**Clearing an area (mod body): sim-tested** (`tests/construction.test.ts`).
- **Selecting:** hold a stick, left- and right-click two corners. The mod takes the clicks (`MinecraftMixin` on `startAttack` / `startUseItem`) and draws the selection.
- **Clearing:** `/chimera clear` makes an all-air site over the box and runs it through the same planner as building. It skips player-made blocks; `clear all` removes them too.
- **Sim scenarios:** a dirt-and-stone hill is dug out with the ground under it untouched; a chest and planks are left alone until `clear all`.
- Not yet seen live.

**Filling an area (mod body): sim-tested** (`tests/construction.test.ts`). `/chimera fill | walls | box | floor | ceiling <block>` and `/chimera replace <old> with <new>` work on the stick selection. The mod builds a one-block site over the selected cells (`fillSite` in `Body.java`), and the builder places it from the inventory, digging out natural ground and leaving anything someone built.

**PvP (mod body): sim-tested** (`tests/pvp.test.ts`). `/chimera pvp <player>` duels a player you name. While it's working for you it also fights back against a player who hits it first: the mod passes on who hit it from the game's damage packet. Against players it keeps just inside reach, only swings with them in plain view, and at 4 hearts backs off to eat before going back in.

## Windows, macOS and Linux

Both parts run on all three:
- **The mod** is one jar for every OS.
- **The brain and the tooling** are Node. Building the mod, the dev client and the 26.3 test server are Node scripts (`mod/lib.mjs`), not shell scripts, so every `pnpm` command works in PowerShell too. Settings go in `.env` on any OS.

Day-to-day testing so far has been on macOS. Windows paths and tooling are covered by `tests/platform.test.ts`, but the full setup hasn't been run on a Windows PC yet.

## Playing on a friends' server

There are two ways to get the agent onto a friends' server.

1. **As its own player (works with this code today).** The bot needs:
   - A second Minecraft account if the server is online-mode (`MC_AUTH=microsoft`).
   - A server version mineflayer can speak (≤ 26.1), or a 26.3 server running ViaVersion/ViaBackwards so a 1.21.4 bot can join.

   Set `MC_OWNERS=<your name>` so only you can give it orders.
2. **Driving your own 26.3 player.** Install the Chimera Body mod and run `pnpm start:mod`. See [SETUP.md](SETUP.md).

Ore search reads block data the server sends to every client, so it could "see" ores through stone. On someone else's server that's x-ray. The mod body only reports blocks touching air by default, and strip-mines when nothing is in sight. `ORE_VISION=full` turns x-ray on, so ask your friends first. The standalone bot always uses full vision.

## Security notes

- The game server, RCON and the RPC bridge listen on `127.0.0.1` only.
- `.env` (RCON password, optional API key) is git-ignored. On macOS and Linux, keep it `chmod 600`.
- `agy` runs in an empty temp directory with `--sandbox`. It only ever sees the instruction text and a short game-state summary.
