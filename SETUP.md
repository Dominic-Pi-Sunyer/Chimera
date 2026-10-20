# Setup guide: Chimera driving your own Minecraft (26.3 + Fabric)

The **Chimera Body** mod lets the agent play as *you*, in your own game. Give it an order in chat and it walks, mines, chops, crafts and smelts with your character. When you want control back, press any movement key.

There are two parts:
- **The mod** (`mod/`), which runs inside Minecraft.
- **The brain** (`pnpm start:mod`), which runs in a terminal and does the planning.

They only talk to each other over `127.0.0.1` on your computer, using a key file the mod creates. It works on Windows, macOS and Linux.

> **Status:** these parts are verified:
> - The mod builds against your installed 26.3.
> - It loads in a real 26.3 client with all of its game hooks applied.
> - The brain↔mod protocol passes its tests (connecting, mirroring the world, digging, controls, crafting by inventory clicks).
>
> It has **not yet been watched doing a full job in a live world**, so expect bugs. [Report a bug](#reporting-a-bug) when something goes wrong.

## One-time setup

You need:
- **Minecraft 26.3 with the Fabric loader.** Install the loader with the [Fabric installer](https://fabricmc.net/use/installer/). You don't need Fabric API.
- **Node.js 20.12 or newer, and pnpm.** After installing Node, run `corepack enable pnpm` (or `npm install -g pnpm`).
- **A JDK 25 or newer, to build the mod.** For example [Temurin 25](https://adoptium.net). The build finds it through `JAVA_HOME` or the usual install folders.

Then, in a terminal (PowerShell is fine on Windows):

1. **Get the code and its packages.** Clone or download this repository, then in its folder:
   ```bash
   pnpm install
   ```
2. **Build and install the mod**, with Minecraft closed:
   ```bash
   pnpm mod:install
   ```
   This copies `chimera-body-0.9.0.jar` into the `mods` folder of your game folder (below).
3. **Launch the Fabric profile once.** In the launcher, pick the **fabric-loader-…-26.3** installation and press Play. On first start the mod creates its key file at `config/chimera_body/token` in your game folder. To confirm it loaded, look for `[chimera] waiting for the brain on 127.0.0.1:25599` in `logs/latest.log`.

Your game folder is where the launcher keeps the game:

| OS | Game folder |
|---|---|
| Windows | `%APPDATA%\.minecraft` |
| macOS | `~/Library/Application Support/minecraft` |
| Linux | `~/.minecraft` |

If your Fabric profile uses its own game directory, set `MC_DIR` to it (see [Settings](#settings)).

## Every time you play

1. Start Minecraft with the **Fabric 26.3** profile.
2. Start the brain in a terminal, in the project folder:
   ```bash
   pnpm start:mod
   ```
   It waits until you are in a world. When it connects, chat shows **[Chimera] Brain connected**.
3. Join a world or server and give an order:
   ```
   /chimera mine me 15 diamonds and make a chestplate and helmet
   ```

While it's driving, the action bar says **"Chimera is driving · move or press K to take over"**. Keep your hands off the mouse; the agent will keep turning the camera back.

### In-game controls

| Do this | What happens |
|---|---|
| `/chimera <order>` | New goal. For example: `get a stone pickaxe`, `mine 10 iron`, `go to 100 -250`, `explore` |
| `/chimera status` | What it's working on right now |
| `/chimera stop` | Drops all goals and stands still |
| `/chimera pause` · `/chimera resume` · **K** | Hands control to you and back. Goals are kept |
| **W / A / S / D / Space** while it's driving | Instant takeover: it pauses and you have the keyboard |
| **Ctrl+C** in the terminal | Quits the brain. You keep your keyboard |
| `/chimera overlay` | Turns the overlay (below) off or on. `/chimera overlay on` and `off` also work |
| `/chimera build <name>` | Shows a schematic as a ghost in front of you, with what it takes. See [Building from a schematic](#building-from-a-schematic) |
| Stick: left-click, right-click | Marks two corners of an area. Then `/chimera clear` digs it out. See [Clearing an area](#clearing-an-area) |
| `/chimera fill <block>` | Fills the marked area: also `walls`, `box`, `floor`, `ceiling`, `replace <old> with <new>`. See [Filling an area](#filling-an-area) |
| `/chimera pvp <player>` | Fights that player as you; `/chimera pvp off` stops. See [PvP](#pvp) |

### The overlay

While the brain is connected, a panel in the top left shows its mode, goal, current step, health and food. It hides while F3 is open or the HUD is hidden (F1).

In the world it draws what it's planning. Everything is drawn on top of terrain, so you can see it through walls:

| You see | Meaning |
|---|---|
| Line with dots along the ground | The walking path. **Green** = walk, **yellow** = step up, **orange** = drop, **magenta** = pillar up, **cyan** = bridge |
| White outlined block with a label | Where the current stretch ends. "(N more)" means the real destination is further on |
| Orange line with red outlined blocks | A tunnel it's about to dig. The filled red block is the one it's breaking now |
| Red box, and a red line from your eyes | What it's fighting |
| Orange boxes | Other hostile mobs within 16 blocks |
| Yellow box labeled "prey" | The animal it's hunting |
| Green box labeled "someone's" | An animal it's leaving alone (named, leashed, baby, or by a build) |
| Purple arcs | Arrows predicted to hit you |

- **Order parsing.** With `agy` (the Antigravity CLI) installed, orders go through it and take 15–35 seconds to be understood. Without it, the built-in rule parser answers instantly but only understands simpler wording. `ORC_LLM` picks one (see [Settings](#settings)).
- **It's private.** Its replies appear only in *your* chat, and `/chimera` commands never reach the server. Other players can't give it orders.

## Building from a schematic

1. **Put schematic files in the `schematics` folder of your game folder.** It reads:
   - `.litematic` (Litematica)
   - `.schem` (WorldEdit)
   - `.schematic` (old MCEdit and WorldEdit files)
   - `.nbt` (structure blocks)

   Files from older Minecraft versions are upgraded automatically. To create a small `test_hut.litematic` to try, run `pnpm exec tsx scripts/make-schematics.ts "<your game folder>/schematics"`.
2. **`/chimera build list`** shows what's in the folder.
3. **`/chimera build test_hut`** puts a ghost of it in front of you and lists the materials. Any unique part of a file name works.
   - **The ghost:** a cyan box around the build, with translucent blocks in each block's own colour. Anything in the way is outlined in red.
4. **Adjust the ghost** until it sits where you want it:

   | Command | What it does |
   |---|---|
   | `rotate`, `rotate left` | Turns it a quarter turn |
   | `flip` | Mirrors it |
   | `up`, `down`, `left`, `right`, `forward`, `back` `[n]` | Moves it n blocks (default 1), relative to the way you face |
   | `move <x> <y> <z>` | Moves it by those amounts |
   | `here` | Puts it in front of you again |

   For example `/chimera build rotate` or `/chimera build down 1`.
5. **`/chimera build go`** starts building.
   - **Pausing:** K pauses as usual, and `/chimera build go` carries on.
   - **Progress:** `/chimera build status` shows how far along it is, and the HUD panel shows `Build: <name> placed/total`.
   - **Removing:** `/chimera build cancel` removes the ghost. It never tears anything down.

What it does:
- **Builds with what's in your inventory.** Bring the blocks the materials list asks for, plus a stack of dirt or cobblestone for scaffolding.
  - When it runs out, it places everything it can and tells you what's still needed.
  - Fetching missing blocks itself is not in yet.
- **Places every block the right way round:** stairs, logs, slabs, doors, torches, lanterns and so on. It asks the game itself which click gives which block.
- **Builds like a player.** It looks straight at the face it clicks, from within reach, with nothing in between, and at a normal pace.
- **High parts:** it pillars up on scaffolding and breaks the scaffold back down afterwards.
- **Things in the way:** it clears natural ground and plants: dirt, stone, sand, grass, flowers, leaves, and trees that have leaves. Anything else (a chest, someone's wall) stops the build and tells you where it is.
- **While building** it fights back like it does on any other job, then carries on.
- **Progress lives in the world.** Stopping, a restart of the brain, or blocks you place yourself are all fine: it picks up from what's actually there. Restarting Minecraft clears the ghost, so show it again with `/chimera build <name>`, and the blocks already in place stay done.
- **Size:** up to 4,096 blocks and 64 on a side. It's best at small builds, up to about 1,000 blocks.
- **Skipped:** water, lava, crops, chest contents, sign text, item frames and armour stands, and blocks you can't get in survival (spawners, command blocks).

## Clearing an area

1. **Hold a stick.** Left-click one corner block and right-click the opposite one.
   - The selection shows as a yellow box with its size, and chat confirms each corner.
   - You can mark blocks up to 64 blocks away.
   - While you hold the stick, clicks mark corners instead of mining or opening things.
   - Without a stick: stand on each corner and say `/chimera pos1` and `/chimera pos2`.
2. **`/chimera clear`** digs out everything natural in the box: dirt, stone, sand, gravel, plants, leaves, and trees that have leaves.
   - **Things someone built** (planks, chests, glass...) are left where they are, and listed when it's done.
   - **`/chimera clear all`** digs those out too.
   - **Never cleared:** bedrock, or anything touching lava.
   - The blocks to dig out show as a red haze.
3. **While it works:** `/chimera clear cancel` stops (what's dug stays dug), K pauses, and the HUD shows how many blocks are left.

Notes:
- **Tools:** bring a pickaxe and a shovel. It uses the best tool for each block. It warns you at the start if it has nothing that can mine something in there, because by hand that's slow and drops nothing.
- **Order and scaffolding:** it digs from the top down. It stands on the ground around the area, or inside it as it goes down, and pillars up on dirt for high parts.
- **What it picks up:** it keeps what fits in the inventory. The rest stays on the ground.
- **Size:** up to 50,000 blocks per area, counting air.
- **Deep holes:** if you mark an area that goes down into the ground, it may finish standing at the bottom of the hole.

## Filling an area

Mark an area with the stick (or `/chimera pos1` and `/chimera pos2`), then:

| Command | What it does |
|---|---|
| `/chimera fill <block>` | Every block in the area, e.g. `/chimera fill oak planks` |
| `/chimera walls <block>` | The four sides only |
| `/chimera box <block>` | A hollow box: sides, floor and ceiling (`hollow` works too) |
| `/chimera floor <block>`, `/chimera ceiling <block>` | The bottom or top layer |
| `/chimera replace <old> with <new>` | Only where the old block is now, e.g. `/chimera replace dirt with grass block` |
| `/chimera fill cancel` | Stops. What's placed stays |

- **Survival, like building:** it places blocks from your inventory, pillars up on scaffolding for high parts, and tells you what's missing when it runs out.
- **What's already there:** natural ground in the way (dirt, stone, grass...) is dug out and replaced. Anything someone built is left alone and listed at the end.
- **Block names** work the way you'd say them: `oak plank`, `stone bricks` and `minecraft:glass` are all fine. Blocks face their default way (stairs north, logs upright).
- **Size:** up to 50,000 blocks per area. It places them one at a time at a player's pace, so big fills take a while.

## PvP

`/chimera pvp <player>` fights that player as you, until one of you dies or you say `/chimera pvp off`. Any movement key or K also stops it at once.

- **Who it fights:** only the player you name. While it's working for you it also fights back against any player who hits it first, then carries on with the job. It never starts a fight itself, and never fights while you're playing yourself.
- **How:** with the best weapon in your inventory, staying just inside reach and strafing, with timed critical hits. It only swings at players it can see, never through walls.
- **Low health:** at 4 hearts it backs off out of reach and eats (golden apples first), then goes back in at 8 hearts. If they catch it, it fights them off. With nothing to eat, it backs out of the fight and says so.
- **It's you fighting.** If it loses, you die and drop your inventory. Only fight friends who are up for it.

Tested in simulation, not yet in a live game.

## Try it locally first (recommended)

A private 26.3 test server ships with the project. It's peaceful, bound to `127.0.0.1` only, and runs from the game files you already have, so nothing is downloaded.

1. Copy `.env.example` to `.env`. Set `MC_EULA=TRUE` once you accept the [Minecraft EULA](https://aka.ms/MinecraftEULA), and put any long random string in `RCON_PASSWORD`.
2. Start the server:
   ```bash
   pnpm server26:up
   ```
3. In Minecraft, go to **Multiplayer → Direct Connection** and join `127.0.0.1:25566`.
4. Start the brain (`pnpm start:mod`) and give it a small order first, like `/chimera get a wooden pickaxe`.
5. Stop the server when you're done. It saves the world first:
   ```bash
   pnpm server26:down
   ```

**Single-player works too,** with one catch: single-player pauses when you click away to the terminal. Press **F3 + P** in game to turn off pause-on-lost-focus. Servers never pause.

## On a friends' server

- **It works anywhere you can join**, because it's your own client.
- **Check the server's rules first.** Many servers ban automation.
- **What it can see:**
  - By default it only finds blocks touching air, water or plants, which is what you could see yourself.
  - When no ore is in sight, it strip-mines at the depth where that ore is most common (diamonds at y = −58). It breaks off as soon as the tunnel uncovers one.
  - `ORE_VISION=full` lets it see ores through stone. That's x-ray, so only use it with your friends' OK.
- **What it won't dig through.** On the way to something it never breaks chests, furnaces, beds, doors, signs, hedges (leaves a player placed), ice or infested stone; it digs around them. To reach a tree walled in by leaves, it cuts through the natural ones.
- **Combat.** It fights back only while it's working for you, never while you're playing yourself. Tested in simulation, not yet in a live game:
  - Zombies and skeletons: it charges archers rather than trading shots.
  - Creepers: it hits from just outside their fuse range, and backs well off if one starts to hiss.
  - Low health: it runs instead.

  `COMBAT=0` turns this off. You can always take over with any movement key.
- **Food.** When its food bar drops to 6 drumsticks with nothing to eat, it puts a food run ahead of its other goals. Like combat, this only happens while it's working for you.
  - It hunts the nearest cow, pig, sheep or chicken, picks up the meat and comes back to its task.
  - It cooks the meat when a furnace is easy to get (one nearby, or the stone and a table on hand). Otherwise it eats raw meat, but never raw chicken.
  - You can also order it directly: `/chimera get 5 cooked beef`, `/chimera get 3 leather`.
- **Your friends' animals are safe.** It leaves an animal alone when it:
  - has a name tag,
  - is on a lead,
  - is a baby,
  - or is within 8 blocks of fences, walls, beds, chests, doors, farmland or other player-built blocks, which covers pens, farms and anything living by someone's base.

  Hunting and drop pickup are tested in simulation. Cooking is planned but not simulated, and none of it has been seen in a live game yet.

## A full inventory

Mining fills the inventory with cobblestone fast. When it's full, it makes room by dropping its least useful bulk blocks:
- **What goes, least useful first:** gravel, dirt, andesite, diorite, granite, tuff, netherrack, cobbled deepslate, then cobblestone, sand, flint and rotten flesh.
- **What stays:** tools, armour, food, ores, ingots and gems; one stack of cobblestone (or dirt) for pillaring and a furnace; and whatever your current order or build needs. "Get 64 cobblestone" keeps its cobblestone.
- **When:**
  - Right before it picks up something it went for, like the diamond off an ore it just mined, it drops a stack or two if there's no room.
  - Between tasks, when only two slots are left, it drops all the junk at once.
- **Where:** it throws the junk away from where it's heading, so it doesn't walk straight back over it. It tells you in chat what it dropped.

Like fighting and food runs, it only does this while it's working for you.

## Settings

Put them in a `.env` file in the project folder (copy `.env.example`), one per line, like `ORE_VISION=full`. That works the same on every OS. For a single run you can also set them in the terminal:
- macOS / Linux: `ORE_VISION=full VERBOSE=1 pnpm start:mod`
- Windows PowerShell: `$env:ORE_VISION="full"; pnpm start:mod`


| Variable | Default | What it does |
|---|---|---|
| `ORE_VISION` | `exposed` | `full` = also find ores buried in stone (x-ray) |
| `COMBAT` | on | `0` = never fight |
| `ORC_LLM` | `agy` if installed, else `rules` | `rules` = instant offline order parsing; `gemini-api` = Gemini API (needs `GEMINI_API_KEY`) |
| `VERBOSE` | off | `1` = detailed log of every step |
| `MC_DIR` | the launcher's [game folder](#one-time-setup) | Your game folder, if your Fabric profile uses a custom game directory |
| `MOD_PORT` | `25599` | Port the mod listens on |

## Troubleshooting

| You see | Fix |
|---|---|
| `Could not start: ENOENT … token` | The mod hasn't run yet. Launch the Fabric profile once. With a custom game directory, set `MC_DIR` to it |
| `Could not start: … ECONNREFUSED` | Minecraft isn't running, or you started the vanilla profile. Check that the jar is in `mods/` and pick the Fabric profile |
| In game: *The brain isn't running* | Start `pnpm start:mod` in the project folder |
| *Agent paused (you moved)* | You touched a movement key. Press **K** or `/chimera resume` |
| Nothing happens after an order | Give it about 30 s (agy is slow). Then try `/chimera status`, or restart with `VERBOSE=1` |
| Minecraft crashes at launch | Remove the jar from `mods/` and include the newest file in `crash-reports/` in a bug report |
| `Needs a JDK 25 or newer` | Install a JDK 25 (Temurin, for example), or set `JAVA_HOME` to one |
| `No Fabric loader for Minecraft 26.3` | Run the Fabric installer for 26.3. With a custom game directory, set `MC_DIR` |
| `Could not replace the mod … close Minecraft first` | Windows locks the jar while the game runs. Close Minecraft and run `pnpm mod:install` again |

## Reporting a bug

Open an issue with these three things:
1. The terminal output from a run with `VERBOSE=1` (see [Settings](#settings)).
2. The lines containing `chimera` in `logs/latest.log` in your game folder.
3. What you ordered, what it did, and roughly where it went wrong.

## Uninstall

Delete `mods/chimera-body-0.9.0.jar` from your game folder. You can also delete the `config/chimera_body/` folder there, and the `schematics/` folder if you don't use Litematica.

## How it works

1. **What the mod sends the brain** over `127.0.0.1:25599`:
   - The blocks around you (8 chunks in every direction).
   - Your position, health, inventory and open containers.
   - Nearby entities.
2. **What the brain sends back:**
   - Key presses.
   - Where to look.
   - Dig / place / use actions.
   - Inventory clicks (crafting and furnaces work through the normal UI).
3. **Security.** The mod accepts only one brain at a time, and only one that presents the key from `config/chimera_body/token`. That file is readable only by your user.
4. **The brain** is the same planner and pathfinder as the standalone bot. It plans with 26.1 game data, and the mod translates 26.3 blocks into it. Brand-new 26.3 blocks are treated as stone or air depending on whether they're solid.
