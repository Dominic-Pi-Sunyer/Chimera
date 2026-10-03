package dev.chimera.body;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.InputConstants;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HexFormat;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.Consumer;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.ChatFormatting;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Options;
import net.minecraft.client.Screenshot;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.player.ClientInput;
import net.minecraft.client.player.KeyboardInput;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.client.server.IntegratedServer;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket;
import net.minecraft.network.protocol.game.ServerboundPunchPacket;
import net.minecraft.resources.Identifier;
import net.minecraft.util.Mth;
import net.minecraft.util.Util;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.Leashable;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.EmptyBlockGetter;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

/**
 * The agent's hands and eyes inside the player's own client.
 *
 * Each client tick: drain the brain's commands, apply them (keys through a
 * swapped-in ClientInput, rotation, digging, placing, inventory clicks), let
 * vanilla run the tick, then report position/health/inventory/menus/nearby
 * entities and stream the world. Replies are sent last, so the brain always
 * sees the world change before the reply that confirms it.
 *
 * The player stays in charge: pressing a movement key while the agent is
 * driving, or K, pauses it immediately and hands the keyboard back.
 */
public final class Body {
	public static final Body INSTANCE = new Body();
	static final Logger LOG = LoggerFactory.getLogger("chimera");

	private static final int PORT = Integer.getInteger("chimera.port", 25599);
	/** Bumped whenever a message changes shape; the brain refuses a mod it does not speak. */
	private static final int PROTOCOL = 9;
	private static final int TOGGLE_KEY = InputConstants.KEY_K;
	private static final float MAX_YAW_STEP = 45f;
	private static final float MAX_PITCH_STEP = 30f;
	private static final double ENTITY_RANGE = 48;
	/** Entities this close are reported every tick (combat needs fresh positions); the rest every 4 ticks. */
	private static final double NEAR_RANGE = 16;
	private static final int DIG_TIMEOUT_TICKS = 1200;
	/** How far the selection stick reaches when the crosshair is not on a block in normal reach. */
	private static final double SELECT_RANGE = 64;
	/** Biggest area /chimera clear takes on at once (blocks, air included). */
	private static final int MAX_CLEAR = 50_000;
	/** Time per tick spent working out placement options (they are spread over ticks so the game does not stutter). */
	private static final long OPTIONS_BUDGET_NANOS = 3_000_000L;

	private Link link;
	private final WorldStream world = new WorldStream();
	private final AgentInput input = new AgentInput();
	private final Overlay overlay = new Overlay();
	private ClientInput saved;

	/** The player's switch: K, /chimera pause|resume, or touching a movement key. */
	private boolean enabled = true;
	/** The brain has a task running and wants the body. */
	private boolean driving;
	private boolean keyWasDown;

	private float targetYaw, targetPitch;
	private boolean turning;

	private Dig dig;
	private Use use;
	private final List<JsonObject> replies = new ArrayList<>();

	/** The build being ghosted (and worked on), and the schematics read so far (by file name, with their modification time). */
	private BuildSite site;
	private int siteGen;
	private final Map<String, Loaded> schematics = new HashMap<>();
	private Path schematicsDir;
	/** Which server or world the player is in (a site belongs to one). */
	private String worldKey = "";
	/** The area marked with the selection stick (left click: first corner, right click: second), and the world it was marked in. */
	private BlockPos selA, selB;
	private String selWorld = "";

	private record Loaded(long modified, Schematics.Schematic schematic) {}

	/** A placeOptions request being worked through. */
	private static final class OptionsJob {
		final String id;
		final int gen;
		final int[] cells;
		final JsonArray out = new JsonArray();
		int next;

		OptionsJob(String id, int gen, int[] cells) {
			this.id = id;
			this.gen = gen;
			this.cells = cells;
		}
	}

	private final java.util.ArrayDeque<OptionsJob> optionJobs = new java.util.ArrayDeque<>();

	private boolean helloPending;
	private int ticks;
	private String invSig = "";
	private String menuSig = "";
	private int sentMenuId = -1;
	private ClientLevel lastLevel;

	private static final class Dig {
		final String id;
		final BlockPos pos;
		final BlockState start;
		int ticks;

		Dig(String id, BlockPos pos, BlockState start) {
			this.id = id;
			this.pos = pos;
			this.start = start;
		}
	}

	private static final class Use {
		final String id;
		final int max;
		int ticks;
		boolean started;

		Use(String id, int max) {
			this.id = id;
			this.max = max;
		}
	}

	private Body() {}

	void init() {
		try {
			link = new Link(PORT, token());
			link.start();
		} catch (IOException e) {
			LOG.error("[chimera] could not set up the brain link: {}", e.toString());
		}
		// the same folder Litematica uses
		schematicsDir = FabricLoader.getInstance().getGameDir().resolve("schematics");
		try {
			Files.createDirectories(schematicsDir);
		} catch (IOException e) {
			LOG.warn("[chimera] could not create {}: {}", schematicsDir, e.toString());
		}
	}

	/** Shared secret the brain must present; created on first run, readable only by this user. */
	private static String token() throws IOException {
		Path dir = FabricLoader.getInstance().getConfigDir().resolve("chimera_body");
		Path file = dir.resolve("token");
		Files.createDirectories(dir);
		if (Files.exists(file)) {
			String t = Files.readString(file, StandardCharsets.UTF_8).trim();
			if (!t.isEmpty()) return t;
		}
		byte[] b = new byte[24];
		new SecureRandom().nextBytes(b);
		String t = HexFormat.of().formatHex(b);
		Files.writeString(file, t + "\n", StandardCharsets.UTF_8);
		try {
			Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-------"));
		} catch (UnsupportedOperationException ignored) {
			// not a POSIX file system
		}
		return t;
	}

	public boolean isDigging() {
		return dig != null;
	}

	/* ------------------------------ ticking ------------------------------ */

	public void preTick(Minecraft mc) {
		if (link == null) return;
		if (link.takeFresh()) {
			helloPending = true;
			lastLevel = null; // resend the world
			invSig = "";
			menuSig = "";
			sentMenuId = -1;
		}
		JsonObject m;
		while ((m = link.inbox.poll()) != null) {
			try {
				handle(mc, m);
			} catch (RuntimeException e) {
				LOG.warn("[chimera] {} failed: {}", str(m, "op"), e.toString());
				String id = str(m, "id");
				if (id != null) reply(id, false, e.toString());
			}
		}
		LocalPlayer p = mc.player;
		if (p == null || mc.level == null || mc.gameMode == null) return;
		pollToggleKey(mc);
		detectTakeover(mc);
		applyInput(mc, p);
		stepLook(p);
		stepDig(mc, p);
		stepUse(mc, p);
		stepOptions(mc, p);
		boolean selHere = selWorld.equals(worldKey + "|" + mc.level.dimension().identifier());
		overlay.emitWorld(mc, site != null && site.in(mc.level, worldKey) ? site : null, selHere ? selA : null, selHere ? selB : null);
	}

	public void postTick(Minecraft mc) {
		if (link == null || !link.connected()) {
			replies.clear();
			return;
		}
		if (helloPending) {
			helloPending = false;
			link.send(hello(mc));
			sendSelection();
		}
		LocalPlayer p = mc.player;
		ClientLevel level = mc.level;
		if (p == null || level == null) {
			lastLevel = null;
			flushReplies();
			return;
		}
		if (level != lastLevel) {
			lastLevel = level;
			worldKey = worldKey(mc);
			if (site != null) site.refreshAll(level, site.in(level, worldKey));
			world.reset();
			JsonObject w = event("world");
			w.addProperty("dim", level.dimension().identifier().toString());
			w.addProperty("minY", level.getMinY());
			w.addProperty("height", level.getHeight());
			w.addProperty("entity", p.getId());
			link.send(w);
			invSig = "";
			menuSig = "";
			sentMenuId = -1;
		}
		ticks++;
		link.send(tickState(mc, p));
		sendInventory(p);
		sendMenu(p);
		sendEntities(level, p, ticks % 4 == 0);
		world.flush(level, p, link);
		flushReplies();
		// after the replies: a new site's description reaches the brain before the updates that follow it
		if (site != null) {
			JsonObject changes = site.takeChanges();
			if (changes != null) link.send(changes);
		}
		if (enabled && driving && ticks % 40 == 0) {
			mc.gui.chatListener().handleOverlay(Component.literal("Chimera is driving · move or press K to take over").withStyle(ChatFormatting.AQUA));
		}
	}

	/* ------------------------------ commands ------------------------------ */

	private void handle(Minecraft mc, JsonObject m) {
		String op = str(m, "op");
		String id = str(m, "id");
		LocalPlayer p = mc.player;
		switch (op) {
			case "_connected" -> {
				driving = false;
				chat(mc, "Brain connected. Give orders with /chimera <order>.");
			}
			case "_disconnected" -> {
				cancelOps(mc, "brain disconnected");
				optionJobs.clear();
				driving = false;
				overlay.clear();
				chat(mc, "Brain disconnected; you have control.");
			}
			case "ping" -> reply(id, true, null);
			case "overlay" -> overlay.set(m);
			case "screenshot" -> screenshot(mc, id, str(m, "name"));
			case "say" -> chat(mc, str(m, "text"));
			case "schematics" -> listSchematics(id);
			case "buildLoad" -> withSchematic(mc, id, str(m, "name"), s -> {
				JsonObject r = response(id, true, null);
				r.addProperty("file", s.file());
				r.addProperty("format", s.format());
				r.add("size", BuildSite.ints(s.sx(), s.sy(), s.sz()));
				r.addProperty("blocks", s.blocks());
				replies.add(r);
			});
			case "buildSite" -> buildSite(mc, id, m);
			case "selectArea" -> {
				if (bool(m, "clear")) {
					selA = null;
					selB = null;
				} else if (mc.level != null) {
					JsonArray at = m.getAsJsonArray("pos");
					markCorner(mc, m.get("corner").getAsInt(), new BlockPos(at.get(0).getAsInt(), at.get(1).getAsInt(), at.get(2).getAsInt()));
				}
				sendSelection();
				reply(id, true, null);
			}
			case "placeOptions" -> {
				JsonArray list = m.getAsJsonArray("cells");
				int[] cells = new int[list.size()];
				for (int i = 0; i < cells.length; i++) cells[i] = list.get(i).getAsInt();
				optionJobs.add(new OptionsJob(id, m.get("gen").getAsInt(), cells));
			}
			case "drive" -> {
				driving = bool(m, "on");
				if (!driving) {
					input.release();
					turning = false;
				}
			}
			case "controls" -> {
				input.forward = bool(m, "forward");
				input.back = bool(m, "back");
				input.left = bool(m, "left");
				input.right = bool(m, "right");
				input.jump = bool(m, "jump");
				input.sneak = bool(m, "sneak");
				input.sprint = bool(m, "sprint");
			}
			case "look" -> {
				targetYaw = m.get("yaw").getAsFloat();
				targetPitch = Mth.clamp(m.get("pitch").getAsFloat(), -90f, 90f);
				turning = true;
			}
			default -> {
				// everything below acts in the world
				if (p == null || mc.level == null || mc.gameMode == null) {
					reply(id, false, "not in a world");
					return;
				}
				if (!enabled) {
					reply(id, false, "paused by the player");
					return;
				}
				act(mc, p, op, id, m);
			}
		}
	}

	private void act(Minecraft mc, LocalPlayer p, String op, String id, JsonObject m) {
		switch (op) {
			case "dig" -> {
				if (dig != null) finishDig(mc, false, "superseded by another dig");
				BlockPos pos = pos(m);
				BlockState s = mc.level.getBlockState(pos);
				if (s.isAir()) reply(id, true, null);
				else dig = new Dig(id, pos, s);
			}
			case "stopDig" -> {
				finishDig(mc, false, "stopped");
				reply(id, true, null);
			}
			case "place" -> place(mc, p, m, id, false);
			case "activate" -> place(mc, p, m, id, true);
			case "placeCell" -> placeCell(mc, p, m, id);
			case "useItem" -> {
				if (use != null) finishUse(mc, p, false, "superseded");
				use = new Use(id, m.has("ticks") ? m.get("ticks").getAsInt() : 40);
			}
			case "select" -> {
				p.getInventory().setSelectedSlot(m.get("slot").getAsInt());
				reply(id, true, null);
			}
			case "click" -> click(mc, p, m, id);
			case "closeMenu" -> {
				if (p.containerMenu != p.inventoryMenu) p.closeContainer();
				reply(id, true, null);
			}
			case "attack" -> {
				Entity e = mc.level.getEntity(m.get("entity").getAsInt());
				if (e == null) {
					reply(id, false, "no such entity");
					return;
				}
				faceNow(p, e.getBoundingBox().getCenter()); // look at what we hit, like a player does
				mc.gameMode.attack(p, e);
				p.swing(InteractionHand.MAIN_HAND, p.getItemInHand(InteractionHand.MAIN_HAND).getAttackAnimation(), false);
				reply(id, true, null);
			}
			default -> reply(id, false, "unknown op " + op);
		}
	}

	/** Use the held item on a block face: placing a block (place) or opening a table/furnace (activate). */
	private void place(Minecraft mc, LocalPlayer p, JsonObject m, String id, boolean activate) {
		BlockPos ref = pos(m);
		Direction face;
		if (activate) {
			Vec3 eye = p.getEyePosition();
			Vec3 c = Vec3.atCenterOf(ref);
			face = Direction.getApproximateNearest(eye.x - c.x, eye.y - c.y, eye.z - c.z);
		} else {
			face = Direction.getNearest(m.get("fx").getAsInt(), m.get("fy").getAsInt(), m.get("fz").getAsInt(), Direction.UP);
		}
		Vec3 hit = Vec3.atCenterOf(ref).add(face.getStepX() * 0.5, face.getStepY() * 0.5, face.getStepZ() * 0.5);
		faceNow(p, hit);
		ItemStack held = p.getItemInHand(InteractionHand.MAIN_HAND);
		InteractionResult r = mc.gameMode.useItemOn(p, InteractionHand.MAIN_HAND, new BlockHitResult(hit, face, ref, false));
		if (r instanceof InteractionResult.Success s && s.swingSource() == InteractionResult.SwingSource.PREDICTED) {
			p.swing(InteractionHand.MAIN_HAND, held.getInteractAnimation(), false);
		}
		JsonObject re = response(id, r instanceof InteractionResult.Success, r instanceof InteractionResult.Success ? null : "nothing happened (" + r + ")");
		replies.add(re);
	}

	/** Place one cell of the build site from where the player stands (see Placer). */
	private void placeCell(Minecraft mc, LocalPlayer p, JsonObject m, String id) {
		if (site == null || site.gen != m.get("gen").getAsInt() || !site.in(mc.level, worldKey)) {
			reply(id, false, "the build site changed");
			return;
		}
		int cell = m.get("cell").getAsInt();
		if (cell < 0 || cell >= site.cells.length) {
			reply(id, false, "no such cell");
			return;
		}
		String why = Placer.place(mc, p, site, cell, m.get("n").getAsInt(), m.get("u").getAsInt(), m.get("v").getAsInt(), (yaw, pitch) -> {
			p.setYRot(yaw);
			p.setXRot(pitch);
			targetYaw = yaw;
			targetPitch = pitch;
			turning = false;
		});
		reply(id, why == null, why);
	}

	/** Work through placeOptions requests, a few milliseconds per tick. */
	private void stepOptions(Minecraft mc, LocalPlayer p) {
		long t0 = System.nanoTime();
		while (!optionJobs.isEmpty()) {
			OptionsJob j = optionJobs.peek();
			if (site == null || site.gen != j.gen) {
				optionJobs.poll();
				reply(j.id, false, "the build site changed");
				continue;
			}
			while (j.next < j.cells.length) {
				if (System.nanoTime() - t0 > OPTIONS_BUDGET_NANOS) return;
				int c = j.cells[j.next++];
				if (c >= 0 && c < site.cells.length) j.out.add(Placer.options(p, mc.level, site, c));
			}
			optionJobs.poll();
			JsonObject r = response(j.id, true, null);
			r.add("cells", j.out);
			replies.add(r);
		}
	}

	private void click(Minecraft mc, LocalPlayer p, JsonObject m, String id) {
		int container = m.get("container").getAsInt();
		int slot = m.get("slot").getAsInt();
		int button = m.get("button").getAsInt();
		ContainerInput mode = ContainerInput.valueOf(str(m, "mode"));
		AbstractContainerMenu menu = p.containerMenu;
		if (menu.containerId != container) {
			reply(id, false, "container " + container + " is not open (open: " + menu.containerId + ")");
			return;
		}
		if (slot != -999 && (slot < 0 || slot >= menu.slots.size())) {
			reply(id, false, "slot " + slot + " out of range");
			return;
		}
		mc.gameMode.handleContainerInput(container, slot, button, mode, p);
		JsonObject re = response(id, true, null);
		re.add("carried", stack(menu.getCarried()));
		if (slot >= 0) re.add("slot", stack(menu.getSlot(slot).getItem()));
		replies.add(re);
	}

	/* ------------------------------ per-tick actions ------------------------------ */

	private void stepDig(Minecraft mc, LocalPlayer p) {
		Dig d = dig;
		if (d == null) return;
		if (mc.level.getBlockState(d.pos) != d.start) {
			finishDig(mc, true, null);
			return;
		}
		Vec3 eye = p.getEyePosition();
		Vec3 c = Vec3.atCenterOf(d.pos);
		if (eye.distanceToSqr(c) > 6.0 * 6.0) {
			finishDig(mc, false, "out of reach");
			return;
		}
		if (++d.ticks > DIG_TIMEOUT_TICKS) {
			finishDig(mc, false, "timed out");
			return;
		}
		faceNow(p, c);
		Direction face = Direction.getApproximateNearest(eye.x - c.x, eye.y - c.y, eye.z - c.z);
		if (mc.gameMode.continueDestroyBlock(d.pos, face)) {
			p.swing(InteractionHand.MAIN_HAND, p.getItemInHand(InteractionHand.MAIN_HAND).getAttackAnimation(), false);
			p.connection.send(ServerboundPunchPacket.INSTANCE);
		}
		// instant breaks happen inside continueDestroyBlock
		if (mc.level.getBlockState(d.pos) != d.start) finishDig(mc, true, null);
	}

	private void finishDig(Minecraft mc, boolean ok, String err) {
		Dig d = dig;
		dig = null;
		if (d == null) return;
		if (!ok && mc.gameMode != null) mc.gameMode.stopDestroyBlock();
		reply(d.id, ok, err);
	}

	private void stepUse(Minecraft mc, LocalPlayer p) {
		Use u = use;
		if (u == null) return;
		if (!u.started) {
			u.started = true;
			ItemStack stack = p.getItemInHand(InteractionHand.MAIN_HAND);
			InteractionResult r = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND);
			if (!(r instanceof InteractionResult.Success)) {
				finishUse(mc, p, false, "can't use " + itemName(stack));
				return;
			}
			// vanilla releases a held item on the first tick the use key is up
			mc.options.keyUse.setDown(true);
			return;
		}
		if (++u.ticks > u.max || !p.isUsingItem()) finishUse(mc, p, true, null);
	}

	private void finishUse(Minecraft mc, LocalPlayer p, boolean ok, String err) {
		Use u = use;
		use = null;
		if (u == null) return;
		mc.options.keyUse.setDown(false);
		if (p != null && p.isUsingItem() && mc.gameMode != null) mc.gameMode.releaseUsingItem(p);
		reply(u.id, ok, err);
	}

	private void cancelOps(Minecraft mc, String why) {
		finishDig(mc, false, why);
		finishUse(mc, mc.player, false, why);
		input.release();
		turning = false;
	}

	/* ------------------------------ control ------------------------------ */

	private void applyInput(Minecraft mc, LocalPlayer p) {
		boolean want = enabled && driving;
		if (want) {
			if (p.input != input) {
				saved = p.input;
				p.input = input;
			}
			// letting go of the sprint key does not end a sprint in vanilla; crits need it really stopped
			if (!input.sprint && p.isSprinting()) p.setSprinting(false);
		} else if (p.input == input) {
			p.input = saved != null ? saved : new KeyboardInput(mc.options);
			saved = null;
		}
	}

	private void pollToggleKey(Minecraft mc) {
		boolean down = mc.gui.screen() == null && mc.getWindow().isFocused() && InputConstants.isKeyDown(TOGGLE_KEY);
		if (down && !keyWasDown) setEnabled(mc, !enabled, "you pressed K");
		keyWasDown = down;
	}

	/** Touching a movement key while the agent drives hands control back at once. */
	private void detectTakeover(Minecraft mc) {
		if (!enabled || !driving || mc.gui.screen() != null) return;
		Options o = mc.options;
		if (o.keyUp.isDown() || o.keyDown.isDown() || o.keyLeft.isDown() || o.keyRight.isDown() || o.keyJump.isDown()) {
			setEnabled(mc, false, "you moved");
		}
	}

	private void setEnabled(Minecraft mc, boolean on, String why) {
		if (enabled == on) return;
		enabled = on;
		if (!on) {
			cancelOps(mc, "paused by the player");
			if (mc.player != null) applyInput(mc, mc.player);
		}
		chat(mc, on ? "Agent resumed." : "Agent paused (" + why + "). You have control. Press K or /chimera resume to hand it back.");
		JsonObject e = event("control");
		e.addProperty("on", on);
		e.addProperty("reason", why);
		if (link != null) link.send(e);
	}

	/** Handles "/chimera ..." locally. Returns true when the command was ours. */
	public boolean onCommand(String command) {
		String c = command.trim();
		if (!c.equals("chimera") && !c.startsWith("chimera ")) return false;
		String rest = c.substring("chimera".length()).trim();
		Minecraft mc = Minecraft.getInstance();
		switch (rest.toLowerCase(Locale.ROOT)) {
			case "", "help" -> {
				chat(mc, "/chimera <order>  e.g. /chimera mine me 15 diamonds and make a chestplate and helmet");
				chat(mc, "/chimera build <schematic> builds from a file in your schematics folder (/chimera build list).");
				chat(mc, "Hold a stick: left-click and right-click two corners, then /chimera clear digs out the area.");
				chat(mc, "Or fill it: /chimera fill <block> | walls <block> | box <block> | floor <block> | replace <old> with <new>.");
				chat(mc, "/chimera pvp <player> duels them; /chimera pvp off stops.");
				chat(mc, "/chimera status | stop | pause | resume | overlay.  Moving or pressing K also pauses it.");
				chat(mc, link != null && link.connected() ? "Brain: connected." : "Brain: not running (start it with pnpm start:mod in the minebot folder).");
			}
			case "pause" -> setEnabled(mc, false, "/chimera pause");
			case "overlay", "overlay on", "overlay off" -> {
				overlay.visible = rest.endsWith("on") || (!rest.endsWith("off") && !overlay.visible);
				chat(mc, "Overlay " + (overlay.visible ? "on" : "off") + ".");
			}
			case "resume" -> setEnabled(mc, true, "/chimera resume");
			default -> {
				if (link == null || !link.connected()) {
					chat(mc, "The brain isn't running. Start it with pnpm start:mod in the minebot folder.");
					return true;
				}
				// looking at things (status, the build ghost and its materials) does not take the controls back
				String lower = rest.toLowerCase(Locale.ROOT);
				boolean looking = lower.equals("stop") || lower.equals("status") || lower.matches("(pos1|pos2|deselect|selection)\\b.*") || lower.matches("(clear|fill)\\s+(cancel|stop)\\b.*")
					|| lower.matches("pvp(\\s+(off|stop|cancel|end))?\\s*")
					|| (lower.matches("build(\\s.*)?") && !lower.matches("build\\s+(go|start|resume)\\b.*"));
				if (!enabled && !looking) setEnabled(mc, true, "new order");
				JsonObject o = event("order");
				o.addProperty("from", mc.player != null ? mc.player.getGameProfile().name() : "player");
				o.addProperty("text", rest);
				link.send(o);
			}
		}
		return true;
	}

	/** The status panel, drawn from the HUD mixin. */
	public void drawHud(GuiGraphicsExtractor graphics) {
		if (link != null && link.connected()) overlay.emitHud(Minecraft.getInstance(), graphics);
	}

	/** Save what is on screen to <game dir>/screenshots/<name>.png (asynchronously; the reply carries the path). */
	private void screenshot(Minecraft mc, String id, String name) {
		String file = (name == null || name.isBlank() ? "chimera" : name.replaceAll("[^A-Za-z0-9_-]", "")) + ".png";
		Screenshot.grab(mc.gameDirectory, file, mc.gameRenderer.mainRenderTarget(), 1, msg -> {});
		JsonObject r = response(id, true, null);
		r.addProperty("file", new File(new File(mc.gameDirectory, Screenshot.SCREENSHOT_DIR), file).getAbsolutePath());
		replies.add(r);
	}

	/* ------------------------------ world hooks (client thread) ------------------------------ */

	public void onBlockChanged(Level level, BlockPos pos, BlockState state) {
		if (level != lastLevel) return;
		world.blockChanged(pos, state);
		if (site != null && site.in(level, worldKey)) site.blockChanged(level, pos);
	}

	public void onChunkLoaded(int x, int z) {
		world.chunkLoaded(x, z);
		ClientLevel level = Minecraft.getInstance().level;
		if (site != null && level == lastLevel && site.in(level, worldKey)) site.chunkLoaded(level, x, z);
	}

	public void onChunkDropped(int x, int z) {
		world.chunkDropped(x, z);
		if (site != null && site.in(lastLevel, worldKey)) site.chunkDropped(x, z);
	}

	/* ------------------------------ schematics ------------------------------ */

	private void listSchematics(String id) {
		JsonArray files = new JsonArray();
		try {
			for (Path f : Schematics.list(schematicsDir)) {
				JsonArray e = new JsonArray();
				e.add(f.getFileName().toString());
				e.add(Files.size(f));
				files.add(e);
			}
		} catch (IOException e) {
			reply(id, false, e.toString());
			return;
		}
		JsonObject r = response(id, true, null);
		r.add("files", files);
		r.addProperty("dir", schematicsDir.toString());
		replies.add(r);
	}

	/** A file in the schematics folder, by its name with or without the extension; null if there is none (or the name tries to leave the folder). */
	private Path schematicFile(String name) {
		if (name == null || name.isBlank() || name.contains("/") || name.contains("\\") || name.contains("..")) return null;
		Path direct = schematicsDir.resolve(name);
		if (Schematics.isSchematic(name) && Files.isRegularFile(direct)) return direct;
		for (String ext : Schematics.EXTENSIONS) {
			Path p = schematicsDir.resolve(name + ext);
			if (Files.isRegularFile(p)) return p;
		}
		return null;
	}

	/**
	 * Read a schematic off the client thread (an old file goes through the
	 * DataFixer, which can take a moment the first time), then carry on with it
	 * on the client thread. A file read once is kept until it changes on disk.
	 */
	private void withSchematic(Minecraft mc, String id, String name, Consumer<Schematics.Schematic> then) {
		Path file = schematicFile(name);
		if (file == null) {
			reply(id, false, "there is no schematic called " + name + " in " + schematicsDir);
			return;
		}
		String key = file.getFileName().toString();
		long modified;
		try {
			modified = Files.getLastModifiedTime(file).toMillis();
		} catch (IOException e) {
			reply(id, false, e.toString());
			return;
		}
		Loaded known = schematics.get(key);
		if (known != null && known.modified() == modified) {
			then.accept(known.schematic());
			return;
		}
		Util.backgroundExecutor().execute(() -> {
			try {
				Schematics.Schematic s = Schematics.load(file);
				mc.execute(() -> {
					schematics.put(key, new Loaded(modified, s));
					then.accept(s);
				});
			} catch (IOException | RuntimeException e) {
				LOG.warn("[chimera] could not read {}: {}", key, e.toString());
				mc.execute(() -> reply(id, false, "could not read " + key + ": " + e.getMessage()));
			}
		});
	}

	/** {clear: true} removes the site, {get: true} describes it; otherwise {name, origin, rotation, mirror} places one. */
	private void buildSite(Minecraft mc, String id, JsonObject m) {
		if (bool(m, "clear")) {
			site = null;
			reply(id, true, null);
			return;
		}
		if (bool(m, "get")) {
			JsonObject r = response(id, true, null);
			r.add("site", site != null && site.in(mc.level, worldKey) ? site.describe() : JsonNull.INSTANCE);
			replies.add(r);
			return;
		}
		if (m.has("area")) {
			if (m.has("fill")) fillSite(mc, id, m);
			else clearingSite(mc, id, m.getAsJsonArray("area"));
			return;
		}
		JsonArray o = m.getAsJsonArray("origin");
		int rotation = m.has("rotation") ? m.get("rotation").getAsInt() : 0;
		boolean mirror = bool(m, "mirror");
		withSchematic(mc, id, str(m, "name"), s -> {
			ClientLevel level = mc.level;
			if (level == null) {
				reply(id, false, "not in a world");
				return;
			}
			site = new BuildSite(s, ++siteGen, worldKey, level.dimension().identifier().toString(), o.get(0).getAsInt(), o.get(1).getAsInt(), o.get(2).getAsInt(), rotation, mirror);
			site.refreshAll(level, true);
			site.takeChanges(); // the reply carries every status
			JsonObject r = response(id, true, null);
			r.add("site", site.describe());
			replies.add(r);
		});
	}

/** A site that should be all air: the area between two corners, to dig out. */
	private void clearingSite(Minecraft mc, String id, JsonArray area) {
		ClientLevel level = mc.level;
		if (level == null) {
			reply(id, false, "not in a world");
			return;
		}
		BlockPos lo = new BlockPos(Math.min(area.get(0).getAsInt(), area.get(3).getAsInt()), Math.min(area.get(1).getAsInt(), area.get(4).getAsInt()), Math.min(area.get(2).getAsInt(), area.get(5).getAsInt()));
		BlockPos hi = new BlockPos(Math.max(area.get(0).getAsInt(), area.get(3).getAsInt()), Math.max(area.get(1).getAsInt(), area.get(4).getAsInt()), Math.max(area.get(2).getAsInt(), area.get(5).getAsInt()));
		int sx = hi.getX() - lo.getX() + 1;
		int sy = hi.getY() - lo.getY() + 1;
		int sz = hi.getZ() - lo.getZ() + 1;
		long volume = (long) sx * sy * sz;
		if (volume > MAX_CLEAR) {
			reply(id, false, String.format(Locale.ROOT, "that area is %d x %d x %d = %d blocks; I can clear at most %d at a time", sx, sy, sz, volume, MAX_CLEAR));
			return;
		}
		site = new BuildSite(Schematics.airBox(sx, sy, sz), ++siteGen, worldKey, level.dimension().identifier().toString(), lo.getX(), lo.getY(), lo.getZ(), 0, false, true);
		site.refreshAll(level, true);
		site.takeChanges();
		JsonObject r = response(id, true, null);
		r.add("site", site.describe());
		replies.add(r);
	}

	/**
	 * A site that puts one block in part of the area between two corners: every
	 * cell (fill), the four sides (walls), all six faces (box), the bottom or top
	 * layer (floor, ceiling), or only where `replace` is now.
	 */
	private void fillSite(Minecraft mc, String id, JsonObject m) {
		ClientLevel level = mc.level;
		if (level == null) {
			reply(id, false, "not in a world");
			return;
		}
		Block block = blockNamed(str(m, "fill"));
		if (block == null || block.defaultBlockState().isAir()) {
			reply(id, false, "there is no block called " + str(m, "fill"));
			return;
		}
		if (block.asItem() == Items.AIR) {
			reply(id, false, str(m, "fill") + " can't be placed by hand");
			return;
		}
		Block replace = m.has("replace") ? blockNamed(str(m, "replace")) : null;
		if (m.has("replace") && replace == null) {
			reply(id, false, "there is no block called " + str(m, "replace"));
			return;
		}
		JsonArray area = m.getAsJsonArray("area");
		BlockPos lo = new BlockPos(Math.min(area.get(0).getAsInt(), area.get(3).getAsInt()), Math.min(area.get(1).getAsInt(), area.get(4).getAsInt()), Math.min(area.get(2).getAsInt(), area.get(5).getAsInt()));
		int sx = Math.abs(area.get(0).getAsInt() - area.get(3).getAsInt()) + 1;
		int sy = Math.abs(area.get(1).getAsInt() - area.get(4).getAsInt()) + 1;
		int sz = Math.abs(area.get(2).getAsInt() - area.get(5).getAsInt()) + 1;
		long volume = (long) sx * sy * sz;
		if (volume > MAX_CLEAR) {
			reply(id, false, String.format(Locale.ROOT, "that area is %d x %d x %d = %d blocks; I can fill at most %d at a time", sx, sy, sz, volume, MAX_CLEAR));
			return;
		}
		String shape = m.has("shape") ? str(m, "shape") : "fill";
		short[] cells = new short[sx * sy * sz];
		int blocks = 0;
		for (int y = 0; y < sy; y++)
			for (int z = 0; z < sz; z++)
				for (int x = 0; x < sx; x++) {
					boolean side = x == 0 || z == 0 || x == sx - 1 || z == sz - 1;
					boolean in = switch (shape) {
						case "walls" -> side;
						case "box" -> side || y == 0 || y == sy - 1;
						case "floor" -> y == 0;
						case "ceiling" -> y == sy - 1;
						default -> true;
					};
					if (in && replace != null) in = level.getBlockState(lo.offset(x, y, z)).is(replace);
					if (!in) continue;
					cells[(y * sz + z) * sx + x] = 1;
					blocks++;
				}
		if (blocks == 0) {
			reply(id, false, replace != null ? "there is no " + str(m, "replace") + " in that area" : "nothing to fill");
			return;
		}
		String name = BuiltInRegistries.BLOCK.getKey(block).getPath().replace('_', ' ');
		String label = replace != null ? "replacing " + BuiltInRegistries.BLOCK.getKey(replace).getPath().replace('_', ' ') + " with " + name : shape + " of " + name;
		Schematics.Schematic s = new Schematics.Schematic(label, "fill", sx, sy, sz, new BlockState[] { null, block.defaultBlockState() }, new String[] { null, null }, cells, blocks);
		site = new BuildSite(s, ++siteGen, worldKey, level.dimension().identifier().toString(), lo.getX(), lo.getY(), lo.getZ(), 0, false);
		site.refreshAll(level, true);
		site.takeChanges();
		JsonObject r = response(id, true, null);
		r.add("site", site.describe());
		replies.add(r);
	}

	/** A block by its id ("oak_planks", "minecraft:oak_planks"), or null. */
	private static Block blockNamed(String name) {
		Identifier key = name == null ? null : Identifier.tryParse(name);
		return key == null ? null : BuiltInRegistries.BLOCK.getOptional(key).orElse(null);
	}

	/** The game tells the client who hit whom: pass on hits to this player, so the brain can fight back. */
	public void onDamage(ClientboundDamageEventPacket packet) {
		Minecraft mc = Minecraft.getInstance();
		if (!mc.isSameThread()) {
			mc.execute(() -> onDamage(packet));
			return;
		}
		if (mc.player == null || packet.entityId() != mc.player.getId() || link == null || !link.connected()) return;
		JsonObject e = event("hurt");
		e.addProperty("by", packet.sourceCauseId());
		e.addProperty("direct", packet.sourceDirectId());
		link.send(e);
	}

	/* ------------------------------ the selection stick ------------------------------ */

	public boolean holdingWand(Minecraft mc) {
		return mc.player != null && mc.player.getMainHandItem().getItem() == Items.STICK;
	}

	/**
	 * A click while holding the stick marks a corner of an area instead of
	 * hitting or using (1: left click, 2: right click). Returns true when the
	 * click was taken. Looks further than normal reach, so far corners can be
	 * marked from where you stand.
	 */
	public boolean wandClick(Minecraft mc, int corner) {
		LocalPlayer p = mc.player;
		if (p == null || mc.level == null || mc.gui.screen() != null || !holdingWand(mc)) return false;
		if (enabled && driving) return false; // the agent has the body
		HitResult hr = mc.hitResult;
		if (!(hr instanceof BlockHitResult) || hr.getType() != HitResult.Type.BLOCK) hr = p.pick(SELECT_RANGE, 1f, false);
		if (!(hr instanceof BlockHitResult b) || hr.getType() != HitResult.Type.BLOCK) {
			if (corner == 1) chat(mc, "Point the stick at a block (up to 64 blocks away) to mark a corner.");
			return true;
		}
		if (markCorner(mc, corner, b.getBlockPos())) sendSelection();
		return true;
	}

	/** Set a corner (marking in another world starts afresh) and say so in chat. False if it was already there. */
	private boolean markCorner(Minecraft mc, int corner, BlockPos pos) {
		String here = worldKey + "|" + mc.level.dimension().identifier();
		if (!here.equals(selWorld)) {
			selA = null;
			selB = null;
			selWorld = here;
		}
		if (pos.equals(corner == 1 ? selA : selB)) return false;
		if (corner == 1) selA = pos;
		else selB = pos;
		String at = pos.getX() + " " + pos.getY() + " " + pos.getZ();
		if (selA != null && selB != null) {
			BlockPos lo = BlockPos.min(selA, selB);
			BlockPos hi = BlockPos.max(selA, selB);
			int sx = hi.getX() - lo.getX() + 1;
			int sy = hi.getY() - lo.getY() + 1;
			int sz = hi.getZ() - lo.getZ() + 1;
			chat(mc, String.format(Locale.ROOT, "Corner %d: %s. Selected %d x %d x %d (%d blocks). /chimera clear digs it out.", corner, at, sx, sy, sz, (long) sx * sy * sz));
		} else {
			chat(mc, "Corner " + corner + ": " + at + ". Now " + (corner == 1 ? "right-click" : "left-click") + " the opposite corner with the stick.");
		}
		return true;
	}

	private void sendSelection() {
		if (link == null || !link.connected()) return;
		JsonObject e = event("selection");
		e.add("a", selA == null ? JsonNull.INSTANCE : BuildSite.ints(selA.getX(), selA.getY(), selA.getZ()));
		e.add("b", selB == null ? JsonNull.INSTANCE : BuildSite.ints(selB.getX(), selB.getY(), selB.getZ()));
		link.send(e);
	}

	private static String worldKey(Minecraft mc) {
		ServerData server = mc.getCurrentServer();
		if (server != null) return "server " + server.ip;
		IntegratedServer local = mc.getSingleplayerServer();
		return local != null ? "world " + local.getWorldData().getLevelName() : "unknown";
	}

	/* ------------------------------ looking ------------------------------ */

	private void stepLook(LocalPlayer p) {
		if (!turning || !enabled || !driving) return;
		float dy = Mth.wrapDegrees(targetYaw - p.getYRot());
		float dp = targetPitch - p.getXRot();
		p.setYRot(p.getYRot() + Mth.clamp(dy, -MAX_YAW_STEP, MAX_YAW_STEP));
		p.setXRot(Mth.clamp(p.getXRot() + Mth.clamp(dp, -MAX_PITCH_STEP, MAX_PITCH_STEP), -90f, 90f));
		if (Math.abs(dy) <= MAX_YAW_STEP && Math.abs(dp) <= MAX_PITCH_STEP) turning = false;
	}

	/** Snap the view onto a point (digging and placing need the crosshair on the block now). */
	private void faceNow(LocalPlayer p, Vec3 t) {
		Vec3 eye = p.getEyePosition();
		double dx = t.x - eye.x;
		double dy = t.y - eye.y;
		double dz = t.z - eye.z;
		float yaw = (float) (Mth.atan2(dz, dx) * (180.0 / Math.PI)) - 90f;
		float pitch = (float) -(Mth.atan2(dy, Math.sqrt(dx * dx + dz * dz)) * (180.0 / Math.PI));
		p.setYRot(yaw);
		p.setXRot(pitch);
		targetYaw = yaw;
		targetPitch = pitch;
		turning = false;
	}

	/* ------------------------------ reports ------------------------------ */

	private JsonObject hello(Minecraft mc) {
		JsonObject h = event("hello");
		h.addProperty("protocol", PROTOCOL);
		h.addProperty("mc", SharedConstants.getCurrentVersion().name());
		h.addProperty("name", mc.player != null ? mc.player.getGameProfile().name() : mc.getUser().getName());
		int n = Block.BLOCK_STATE_REGISTRY.size();
		JsonArray names = new JsonArray(n);
		JsonArray flags = new JsonArray(n);
		for (int i = 0; i < n; i++) {
			BlockState s = Block.stateById(i);
			names.add(s == null ? "minecraft:air" : BlockStateParser.serialize(s));
			flags.add(s == null ? 16 : stateFlags(s));
		}
		h.add("states", names);
		h.add("stateFlags", flags);
		return h;
	}

	/** 1 = has collision, 2 = full-cube collision, 4 = water, 8 = lava, 16 = air. */
	private static int stateFlags(BlockState s) {
		int f = 0;
		try {
			if (!s.getCollisionShape(EmptyBlockGetter.INSTANCE, BlockPos.ZERO).isEmpty()) f |= 1;
			if (s.isCollisionShapeFullBlock(EmptyBlockGetter.INSTANCE, BlockPos.ZERO)) f |= 2;
		} catch (RuntimeException e) {
			// shape needs real neighbours: assume a full block unless it is air or a fluid
			if (!s.isAir() && s.getFluidState().isEmpty()) f |= 3;
		}
		FluidState fl = s.getFluidState();
		if (!fl.isEmpty()) {
			String k = BuiltInRegistries.FLUID.getKey(fl.getType()).getPath();
			if (k.contains("lava")) f |= 8;
			else if (k.contains("water")) f |= 4;
		}
		if (s.isAir()) f |= 16;
		return f;
	}

	private JsonObject tickState(Minecraft mc, LocalPlayer p) {
		JsonObject t = event("tick");
		Vec3 v = p.getDeltaMovement();
		t.addProperty("t", ticks);
		t.addProperty("x", p.getX());
		t.addProperty("y", p.getY());
		t.addProperty("z", p.getZ());
		t.addProperty("vx", v.x);
		t.addProperty("vy", v.y);
		t.addProperty("vz", v.z);
		t.addProperty("yaw", p.getYRot());
		t.addProperty("pitch", p.getXRot());
		t.addProperty("ground", p.onGround());
		t.addProperty("water", p.isInWater());
		t.addProperty("lava", p.isInLava());
		t.addProperty("hcol", p.horizontalCollision);
		t.addProperty("sprinting", p.isSprinting());
		t.addProperty("hp", p.getHealth());
		t.addProperty("food", p.getFoodData().getFoodLevel());
		t.addProperty("sat", p.getFoodData().getSaturationLevel());
		t.addProperty("sel", p.getInventory().getSelectedSlot());
		t.addProperty("using", p.isUsingItem());
		t.addProperty("menu", p.containerMenu.containerId);
		t.addProperty("enabled", enabled);
		t.addProperty("gm", mc.gameMode.getPlayerMode().getName());
		return t;
	}

	/** Player inventory in window-slot order (0 craft result, 1-4 grid, 5-8 armour, 9-35 main, 36-44 hotbar, 45 offhand). */
	private void sendInventory(LocalPlayer p) {
		StringBuilder sig = new StringBuilder();
		JsonArray slots = new JsonArray();
		List<net.minecraft.world.inventory.Slot> list = p.inventoryMenu.slots;
		for (int i = 0; i < list.size(); i++) {
			ItemStack s = list.get(i).getItem();
			if (s.isEmpty()) continue;
			String name = itemName(s);
			sig.append(i).append(name).append(s.getCount()).append(':').append(s.getDamageValue()).append(';');
			JsonArray a = new JsonArray();
			a.add(i);
			a.add(name);
			a.add(s.getCount());
			a.add(s.getDamageValue());
			a.add(s.getMaxDamage());
			slots.add(a);
		}
		boolean own = p.containerMenu == p.inventoryMenu;
		JsonElement carried = own ? stack(p.inventoryMenu.getCarried()) : JsonNull.INSTANCE;
		sig.append("c").append(carried);
		if (sig.toString().equals(invSig)) return;
		invSig = sig.toString();
		JsonObject e = event("inventory");
		e.add("slots", slots);
		e.add("carried", carried);
		link.send(e);
	}

	/** The open container (crafting table, furnace...), or {id: 0} once it closes. */
	private void sendMenu(LocalPlayer p) {
		AbstractContainerMenu menu = p.containerMenu;
		if (menu == p.inventoryMenu) {
			if (sentMenuId != 0) {
				JsonObject e = event("menu");
				e.addProperty("id", 0);
				link.send(e);
				sentMenuId = 0;
				menuSig = "";
			}
			return;
		}
		StringBuilder sig = new StringBuilder().append(menu.containerId).append('|');
		JsonArray slots = new JsonArray();
		for (int i = 0; i < menu.slots.size(); i++) {
			ItemStack s = menu.slots.get(i).getItem();
			if (s.isEmpty()) continue;
			String name = itemName(s);
			sig.append(i).append(name).append(s.getCount()).append(';');
			JsonArray a = new JsonArray();
			a.add(i);
			a.add(name);
			a.add(s.getCount());
			a.add(s.getDamageValue());
			a.add(s.getMaxDamage());
			slots.add(a);
		}
		JsonElement carried = stack(menu.getCarried());
		sig.append('c').append(carried);
		JsonObject e = event("menu");
		if (menu instanceof AbstractFurnaceMenu f) {
			sig.append('f').append(f.isLit()).append(Math.round(f.getLitProgress() * 20)).append(Math.round(f.getBurnProgress() * 20));
			e.addProperty("lit", f.isLit());
			e.addProperty("litProgress", f.getLitProgress());
			e.addProperty("burnProgress", f.getBurnProgress());
		}
		if (sig.toString().equals(menuSig)) return;
		menuSig = sig.toString();
		sentMenuId = menu.containerId;
		String type;
		try {
			Identifier key = BuiltInRegistries.MENU.getKey(menu.getType());
			type = key == null ? "unknown" : key.toString();
		} catch (RuntimeException ex) {
			type = "unknown";
		}
		e.addProperty("id", menu.containerId);
		e.addProperty("type", type);
		e.addProperty("size", menu.slots.size());
		e.add("slots", slots);
		e.add("carried", carried);
		link.send(e);
	}

	/**
	 * Entities around the player. Every 4 ticks the full list (anything not in
	 * it is gone); in between only the ones within NEAR_RANGE, so a fight sees
	 * fresh positions every tick.
	 */
	private void sendEntities(ClientLevel level, LocalPlayer p, boolean full) {
		JsonArray list = new JsonArray();
		double range = full ? ENTITY_RANGE : NEAR_RANGE;
		for (Entity e : level.entitiesForRendering()) {
			if (e == p || e.distanceToSqr(p) > range * range) continue;
			JsonObject o = new JsonObject();
			Vec3 v = e.getDeltaMovement();
			o.addProperty("id", e.getId());
			o.addProperty("type", BuiltInRegistries.ENTITY_TYPE.getKey(e.getType()).getPath());
			o.addProperty("x", round(e.getX()));
			o.addProperty("y", round(e.getY()));
			o.addProperty("z", round(e.getZ()));
			o.addProperty("h", round(e.getBbHeight()));
			o.addProperty("w", round(e.getBbWidth()));
			o.addProperty("vx", round(v.x));
			o.addProperty("vy", round(v.y));
			o.addProperty("vz", round(v.z));
			if (e instanceof LivingEntity le) {
				o.addProperty("hp", le.getHealth());
				if (le.hurtTime > 0) o.addProperty("hurt", le.hurtTime);
				if (le.isDeadOrDying()) o.addProperty("dead", true);
				if (le.isBaby()) o.addProperty("baby", true);
			}
			// what marks an animal as somebody's: a name tag or a lead
			if (e.hasCustomName()) o.addProperty("named", true);
			if (e instanceof Leashable l && l.isLeashed()) o.addProperty("leashed", true);
			if (e instanceof Creeper c) o.addProperty("fuse", round(c.getSwelling(1f)));
			if (e instanceof ItemEntity ie) {
				o.addProperty("item", itemName(ie.getItem()));
				o.addProperty("count", ie.getItem().getCount());
			} else if (e instanceof Player pl) {
				o.addProperty("name", pl.getGameProfile().name());
			}
			list.add(o);
		}
		JsonObject msg = event(full ? "entities" : "near");
		msg.add("list", list);
		link.send(msg);
	}

	private void flushReplies() {
		for (JsonObject r : replies) link.send(r);
		replies.clear();
	}

	private void reply(String id, boolean ok, String err) {
		if (id != null) replies.add(response(id, ok, err));
	}

	private static JsonObject response(String id, boolean ok, String err) {
		JsonObject r = event("reply");
		r.addProperty("id", id);
		r.addProperty("ok", ok);
		if (err != null) r.addProperty("error", err);
		return r;
	}

	private static void chat(Minecraft mc, String text) {
		if (text == null || text.isEmpty()) return;
		mc.gui.chatListener().handleSystemMessage(Component.literal("[Chimera] ").withStyle(ChatFormatting.AQUA).append(Component.literal(text).withStyle(ChatFormatting.WHITE)), false);
	}

	/* ------------------------------ json helpers ------------------------------ */

	static JsonObject event(String name) {
		JsonObject o = new JsonObject();
		o.addProperty("ev", name);
		return o;
	}

	static JsonObject op(String name) {
		JsonObject o = new JsonObject();
		o.addProperty("op", name);
		return o;
	}

	private static JsonElement stack(ItemStack s) {
		if (s == null || s.isEmpty()) return JsonNull.INSTANCE;
		JsonArray a = new JsonArray();
		a.add(itemName(s));
		a.add(s.getCount());
		return a;
	}

	private static String itemName(ItemStack s) {
		Identifier k = BuiltInRegistries.ITEM.getKey(s.getItem());
		return "minecraft".equals(k.getNamespace()) ? k.getPath() : k.toString();
	}

	private static String str(JsonObject m, String k) {
		JsonElement e = m.get(k);
		return e == null || e.isJsonNull() ? null : e.getAsString();
	}

	private static boolean bool(JsonObject m, String k) {
		JsonElement e = m.get(k);
		return e != null && !e.isJsonNull() && e.getAsBoolean();
	}

	private static BlockPos pos(JsonObject m) {
		return new BlockPos(m.get("x").getAsInt(), m.get("y").getAsInt(), m.get("z").getAsInt());
	}

	private static double round(double v) {
		return Math.round(v * 1000.0) / 1000.0;
	}
}
