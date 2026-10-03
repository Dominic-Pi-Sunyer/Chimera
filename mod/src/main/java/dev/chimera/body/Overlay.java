package dev.chimera.body;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.core.BlockPos;
import net.minecraft.gizmos.GizmoStyle;
import net.minecraft.gizmos.Gizmos;
import net.minecraft.gizmos.TextGizmo;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

/**
 * Draws what the brain is thinking: the walking path (coloured by move),
 * where it is headed, the blocks it is about to dig, what it is fighting or
 * hunting and which animals it is sparing, plus a small status panel.
 *
 * The brain sends a fresh description a few times a second; it is drawn with
 * the game's own gizmo system (the one behind the F3 debug renderers),
 * re-emitted every tick because per-tick gizmos only live until the next one.
 */
final class Overlay {
	/** Move kinds (the brain's MoveKind): walk, step up, drop, pillar, bridge, diagonal. */
	private static final int[] MOVE_COLOR = { 0xFF55FF55, 0xFFFFFF55, 0xFFFFAA00, 0xFFFF55FF, 0xFF55FFFF, 0xFF55FF55 };
	private static final int DEST = 0xFFFFFFFF;
	private static final int DIG_PATH = 0xFFFFAA00;
	private static final int DIG_BLOCK = 0xFFFF5555;
	private static final int TARGET = 0xFFFF3333;
	private static final int THREAT = 0xFFFFAA00;
	private static final int PREY = 0xFFFFFF55;
	private static final int SPARED = 0xFF55FF55;
	private static final int ARROW = 0xFFCC66FF;
	private static final float WIDTH = 3f;

	boolean visible = true;
	private JsonObject data;

	void set(JsonObject o) {
		data = o;
	}

	void clear() {
		data = null;
	}

	/** World gizmos for this tick (call once per client tick, with a level loaded). `site` is the build to ghost, if any. */
	@SuppressWarnings("try") // the collection is a scope: gizmos go to it until it closes
	void emitWorld(Minecraft mc, BuildSite site, BlockPos selA, BlockPos selB) {
		JsonObject d = data;
		if (!visible || mc.level == null || mc.player == null || (d == null && site == null && selA == null && selB == null)) return;
		try (var collecting = mc.collectPerTickGizmos()) {
			if (selA != null || selB != null) selection(selA, selB);
			if (site != null) ghost(site, mc.player.blockPosition(), d);
			if (d == null) return;
			path(d.getAsJsonArray("path"), mc.player.position());
			dest(d.get("dest"));
			dig(d.get("dig"));
			for (JsonElement id : arr(d, "threats")) entityBox(mc, id.getAsInt(), THREAT, null);
			for (JsonElement id : arr(d, "spared")) entityBox(mc, id.getAsInt(), SPARED, "someone's");
			if (d.has("prey") && !d.get("prey").isJsonNull()) entityBox(mc, d.get("prey").getAsInt(), PREY, "prey");
			if (d.has("target") && !d.get("target").isJsonNull()) {
				Entity t = mc.level.getEntity(d.get("target").getAsInt());
				if (t != null) {
					Gizmos.cuboid(t.getBoundingBox().inflate(0.05), GizmoStyle.stroke(TARGET, WIDTH)).setAlwaysOnTop();
					Gizmos.line(mc.player.getEyePosition(), t.getBoundingBox().getCenter(), TARGET, 2f).setAlwaysOnTop();
				}
			}
			for (JsonElement a : arr(d, "arrows")) arrow(a.getAsJsonArray());
		}
	}

	/** The status panel, top left (it steps aside while the F3 screen is open). */
	void emitHud(Minecraft mc, GuiGraphicsExtractor g) {
		JsonObject d = data;
		if (!visible || d == null || mc.gui.hud.isHidden() || mc.getDebugOverlay().showDebugScreen()) return;
		JsonArray lines = d.getAsJsonArray("status");
		if (lines == null || lines.isEmpty()) return;
		int w = 0;
		for (JsonElement l : lines) w = Math.max(w, mc.font.width(l.getAsString()));
		int h = lines.size() * (mc.font.lineHeight + 1);
		g.fill(2, 2, 8 + w, 6 + h, 0x90000000);
		int y = 5;
		for (int i = 0; i < lines.size(); i++) {
			g.text(mc.font, lines.get(i).getAsString(), 5, y, i == 0 ? 0xFF55FFFF : 0xFFFFFFFF, false);
			y += mc.font.lineHeight + 1;
		}
	}

	/* ------------------------------ the build ghost ------------------------------ */

	private static final int SITE_BOX = 0xFF55FFFF;
	private static final int IN_THE_WAY = 0xFFFF3333;
	private static final int NEEDS_CLICK = 0xFFFFFF55;
	private static final int NEXT = 0xFFFFFFFF;
	private static final int TO_CLEAR = 0x50FF3333;
	private static final int SELECTION = 0xFFFFDD33;
	/** Ghost blocks are drawn this close to the player, at most GHOST_CAP of them (and OUTLINE_CAP outlines), lowest layers first. */
	private static final int GHOST_RADIUS = 16;
	private static final int GHOST_CAP = 800;
	private static final int OUTLINE_CAP = 400;

	/** The area marked with the stick: a yellow box, the corners, and its size. */
	private static void selection(BlockPos a, BlockPos b) {
		for (BlockPos c : new BlockPos[] { a, b }) if (c != null) Gizmos.cuboid(new AABB(c).inflate(0.02), GizmoStyle.strokeAndFill(SELECTION, 2.5f, 0x40FFDD33)).setAlwaysOnTop();
		if (a == null || b == null) return;
		BlockPos lo = BlockPos.min(a, b);
		BlockPos hi = BlockPos.max(a, b);
		Gizmos.cuboid(new AABB(lo.getX(), lo.getY(), lo.getZ(), hi.getX() + 1, hi.getY() + 1, hi.getZ() + 1), GizmoStyle.stroke(SELECTION, 2f)).setAlwaysOnTop();
		String size = (hi.getX() - lo.getX() + 1) + " x " + (hi.getY() - lo.getY() + 1) + " x " + (hi.getZ() - lo.getZ() + 1);
		Gizmos.billboardText(size, new Vec3((lo.getX() + hi.getX() + 1) / 2.0, hi.getY() + 1.6, (lo.getZ() + hi.getZ() + 1) / 2.0), TextGizmo.Style.forColorAndCentered(SELECTION)).setAlwaysOnTop();
	}

	/**
	 * The build as a hologram: a box around it, every block still to place as a
	 * translucent cube in that block's own colour, anything in the way outlined
	 * in red, and the blocks the brain is placing right now outlined in white.
	 */
	private static void ghost(BuildSite s, BlockPos me, JsonObject d) {
		Gizmos.cuboid(new AABB(s.ox, s.oy, s.oz, s.ox + s.sx, s.oy + s.sy, s.oz + s.sz), GizmoStyle.stroke(SITE_BOX, 2f)).setAlwaysOnTop();
		if (!s.clearing) Gizmos.billboardText(s.schem.file(), new Vec3(s.ox + s.sx / 2.0, s.oy + s.sy + 0.8, s.oz + s.sz / 2.0), TextGizmo.Style.forColorAndCentered(SITE_BOX)).setAlwaysOnTop();
		int x0 = Math.max(0, me.getX() - GHOST_RADIUS - s.ox), x1 = Math.min(s.sx - 1, me.getX() + GHOST_RADIUS - s.ox);
		int y0 = Math.max(0, me.getY() - GHOST_RADIUS - s.oy), y1 = Math.min(s.sy - 1, me.getY() + GHOST_RADIUS - s.oy);
		int z0 = Math.max(0, me.getZ() - GHOST_RADIUS - s.oz), z1 = Math.min(s.sz - 1, me.getZ() + GHOST_RADIUS - s.oz);
		int drawn = 0;
		int outlined = 0;
		BlockPos.MutableBlockPos pos = new BlockPos.MutableBlockPos();
		for (int y = y0; y <= y1; y++) {
			for (int z = z0; z <= z1; z++) {
				for (int x = x0; x <= x1; x++) {
					int i = (y * s.sz + z) * s.sx + x;
					byte st = s.status[i];
					pos.set(s.ox + x, s.oy + y, s.oz + z);
					if (st == BuildSite.TODO && drawn < GHOST_CAP) {
						drawn++;
						Gizmos.cuboid(pos, GizmoStyle.fill(0x60000000 | s.colors[s.cells[i] & 0xFFFF]));
					} else if (st == BuildSite.CLEAR && s.clearing) {
						// clearing an area: everything to dig out, as a red haze
						if (drawn++ < GHOST_CAP) Gizmos.cuboid(pos, GizmoStyle.fill(TO_CLEAR));
					} else if (st == BuildSite.WRONG || st == BuildSite.CLEAR) {
						if (outlined++ < OUTLINE_CAP) Gizmos.cuboid(pos, GizmoStyle.stroke(IN_THE_WAY, 2f)).setAlwaysOnTop();
					} else if (st == BuildSite.ADJUST) {
						Gizmos.cuboid(pos, GizmoStyle.stroke(NEEDS_CLICK, 2f));
					}
				}
			}
		}
		JsonElement b = d == null ? null : d.get("build");
		if (b != null && b.isJsonObject()) {
			for (JsonElement n : arr(b.getAsJsonObject(), "next")) Gizmos.cuboid(block(n.getAsJsonArray()), GizmoStyle.stroke(NEXT, 3f)).setAlwaysOnTop();
		}
	}

	/* ------------------------------ pieces ------------------------------ */

	/** [[x, y, z, kind], ...]: feet positions; drawn just above the ground, starting at the player. */
	private static void path(JsonArray path, Vec3 from) {
		if (path == null || path.isEmpty()) return;
		Vec3 prev = from.add(0, 0.08, 0);
		for (JsonElement e : path) {
			JsonArray p = e.getAsJsonArray();
			Vec3 at = new Vec3(p.get(0).getAsDouble(), p.get(1).getAsDouble() + 0.08, p.get(2).getAsDouble());
			int kind = p.get(3).getAsInt();
			int color = MOVE_COLOR[Math.max(0, Math.min(MOVE_COLOR.length - 1, kind))];
			Gizmos.line(prev, at, color, WIDTH).setAlwaysOnTop();
			Gizmos.point(at, color, 4f).setAlwaysOnTop();
			prev = at;
		}
	}

	/** [x, y, z, label]: the block it is going to, with its label floating above. */
	private static void dest(JsonElement e) {
		if (e == null || e.isJsonNull()) return;
		JsonArray d = e.getAsJsonArray();
		BlockPos pos = BlockPos.containing(d.get(0).getAsDouble(), d.get(1).getAsDouble(), d.get(2).getAsDouble());
		Gizmos.cuboid(pos, GizmoStyle.stroke(DEST, 2f)).setAlwaysOnTop();
		if (d.size() > 3 && !d.get(3).getAsString().isEmpty()) {
			Gizmos.billboardText(d.get(3).getAsString(), Vec3.atCenterOf(pos).add(0, 1.2, 0), TextGizmo.Style.forColorAndCentered(DEST)).setAlwaysOnTop();
		}
	}

	/** {path: [[x,y,z]...], blocks: [[x,y,z]...], next: [x,y,z]}: the tunnel ahead and the blocks still to break. */
	private static void dig(JsonElement e) {
		if (e == null || e.isJsonNull()) return;
		JsonObject d = e.getAsJsonObject();
		Vec3 prev = null;
		for (JsonElement s : arr(d, "path")) {
			JsonArray p = s.getAsJsonArray();
			Vec3 at = new Vec3(p.get(0).getAsDouble(), p.get(1).getAsDouble() + 0.08, p.get(2).getAsDouble());
			if (prev != null) Gizmos.line(prev, at, DIG_PATH, WIDTH).setAlwaysOnTop();
			prev = at;
		}
		for (JsonElement b : arr(d, "blocks")) Gizmos.cuboid(block(b.getAsJsonArray()), GizmoStyle.stroke(DIG_BLOCK, 1.5f));
		if (d.has("next") && !d.get("next").isJsonNull()) {
			Gizmos.cuboid(block(d.getAsJsonArray("next")), GizmoStyle.strokeAndFill(DIG_BLOCK, 3f, 0x40FF5555)).setAlwaysOnTop();
		}
	}

	/** [x, y, z, vx, vy, vz]: where an incoming projectile will be over the next 10 ticks. */
	private static void arrow(JsonArray a) {
		Vec3 p = new Vec3(a.get(0).getAsDouble(), a.get(1).getAsDouble(), a.get(2).getAsDouble());
		double vx = a.get(3).getAsDouble(), vy = a.get(4).getAsDouble(), vz = a.get(5).getAsDouble();
		for (int t = 0; t < 10; t++) {
			Vec3 next = p.add(vx, vy, vz);
			Gizmos.line(p, next, ARROW, 2f).setAlwaysOnTop();
			p = next;
			vx *= 0.99;
			vy = vy * 0.99 - 0.05;
			vz *= 0.99;
		}
	}

	private static void entityBox(Minecraft mc, int id, int color, String label) {
		Entity e = mc.level.getEntity(id);
		if (e == null) return;
		AABB box = e.getBoundingBox().inflate(0.05);
		Gizmos.cuboid(box, GizmoStyle.stroke(color, 2f)).setAlwaysOnTop();
		if (label != null) {
			Gizmos.billboardText(label, new Vec3(box.getCenter().x, box.maxY + 0.4, box.getCenter().z), TextGizmo.Style.forColorAndCentered(color).withScale(0.6f)).setAlwaysOnTop();
		}
	}

	private static BlockPos block(JsonArray p) {
		return new BlockPos(p.get(0).getAsInt(), p.get(1).getAsInt(), p.get(2).getAsInt());
	}

	private static JsonArray arr(JsonObject o, String key) {
		JsonElement e = o.get(key);
		return e != null && e.isJsonArray() ? e.getAsJsonArray() : new JsonArray();
	}
}
