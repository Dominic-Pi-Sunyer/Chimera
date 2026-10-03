package dev.chimera.body;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import it.unimi.dsi.fastutil.ints.IntLinkedOpenHashSet;
import java.io.ByteArrayOutputStream;
import java.util.Base64;
import java.util.List;
import java.util.Set;
import java.util.zip.Deflater;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.resources.Identifier;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.EmptyBlockGetter;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.AttachedStemBlock;
import net.minecraft.world.level.block.CropBlock;
import net.minecraft.world.level.block.FallingBlock;
import net.minecraft.world.level.block.LeverBlock;
import net.minecraft.world.level.block.LiquidBlock;
import net.minecraft.world.level.block.Mirror;
import net.minecraft.world.level.block.PitcherCropBlock;
import net.minecraft.world.level.block.Rotation;
import net.minecraft.world.level.block.StemBlock;
import net.minecraft.world.level.block.piston.PistonHeadBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BedPart;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.level.block.state.properties.DoubleBlockHalf;
import net.minecraft.world.level.block.state.properties.IntegerProperty;
import net.minecraft.world.level.block.state.properties.Property;
import net.minecraft.world.level.block.state.properties.SlabType;

/**
 * A schematic placed in the world: where it goes (origin = the box's lowest
 * corner, quarter turns clockwise, mirrored or not), what every cell should
 * become, and how far along each cell is. Statuses follow block changes and
 * chunk loads; the brain plans from them and the overlay draws the ghost.
 */
final class BuildSite {
	/** Cell status, as the brain reads it. */
	static final byte IGNORE = 0, DONE = 1, TODO = 2, WRONG = 3, CLEAR = 4, SKIP = 5, WAIT = 6, ADJUST = 7, UNLOADED = 8;
	/** Palette flags. */
	static final int F_AIR = 1, F_FULL = 2, F_GRAVITY = 4, F_SECONDARY = 8;

	/**
	 * Properties fixed when a block is placed: a cell is wrong when one of these
	 * differs. Everything else the game sets from the neighbours (stair shape,
	 * fence arms, redstone power, waterlogged, leaf distance), so it is ignored.
	 */
	private static final Set<String> PLACED = Set.of("facing", "axis", "half", "type", "hinge", "rotation", "face", "hanging", "attachment", "orientation", "vertical_direction");
	/** Properties that count pieces in one cell: fewer than wanted means place another one into it. */
	private static final List<IntegerProperty> PIECES = List.of(BlockStateProperties.CANDLES, BlockStateProperties.PICKLES, BlockStateProperties.EGGS, BlockStateProperties.LAYERS, BlockStateProperties.FLOWER_AMOUNT, BlockStateProperties.SEGMENT_AMOUNT);
	/** Properties set by clicking the placed block: doors, gates and trapdoors open, repeater delay, comparator mode, note, daylight sensor, lever. */
	private static final Set<String> CLICKED = Set.of("open", "delay", "mode", "note", "inverted", "powered");
	/** Blocks that have an item but cannot be had in survival. */
	private static final Set<String> UNOBTAINABLE = Set.of(
		"bedrock", "command_block", "chain_command_block", "repeating_command_block", "structure_block", "structure_void", "jigsaw",
		"barrier", "light", "spawner", "trial_spawner", "vault", "end_portal_frame", "reinforced_deepslate", "budding_amethyst",
		"petrified_oak_slab", "suspicious_sand", "suspicious_gravel", "farmland", "dirt_path", "test_block", "test_instance_block");
	private static final Rotation[] ROTATIONS = { Rotation.NONE, Rotation.CLOCKWISE_90, Rotation.CLOCKWISE_180, Rotation.COUNTERCLOCKWISE_90 };

	final Schematics.Schematic schem;
	/** Which placement this is, so the brain can ignore updates meant for an older one. */
	final int gen;
	/** The server or world, and the dimension, the site belongs to. */
	final String world, dim;
	final int ox, oy, oz;
	/** Quarter turns clockwise. */
	final int rotation;
	/** Flipped east-west before turning. */
	final boolean mirror;
	/** An area to clear rather than a build: grass, flowers and snow are dug out too. */
	final boolean clearing;
	final int sx, sy, sz;
	final BlockState[] palette;
	final String[] items;
	final int[] counts, flags, colors;
	final String[] skips;
	final short[] cells;
	final byte[] status;
	private final IntLinkedOpenHashSet changed = new IntLinkedOpenHashSet();
	private final BlockPos.MutableBlockPos at = new BlockPos.MutableBlockPos();

	BuildSite(Schematics.Schematic s, int gen, String world, String dim, int ox, int oy, int oz, int rotation, boolean mirror) {
		this(s, gen, world, dim, ox, oy, oz, rotation, mirror, false);
	}

	BuildSite(Schematics.Schematic s, int gen, String world, String dim, int ox, int oy, int oz, int rotation, boolean mirror, boolean clearing) {
		this.schem = s;
		this.gen = gen;
		this.clearing = clearing;
		this.world = world;
		this.dim = dim;
		this.ox = ox;
		this.oy = oy;
		this.oz = oz;
		this.rotation = rotation & 3;
		this.mirror = mirror;
		boolean swap = (this.rotation & 1) == 1;
		sx = swap ? s.sz() : s.sx();
		sy = s.sy();
		sz = swap ? s.sx() : s.sz();
		int n = s.palette().length;
		palette = new BlockState[n];
		items = new String[n];
		counts = new int[n];
		flags = new int[n];
		colors = new int[n];
		skips = new String[n];
		Rotation rot = ROTATIONS[this.rotation];
		Mirror mir = mirror ? Mirror.FRONT_BACK : Mirror.NONE;
		for (int p = 1; p < n; p++) {
			BlockState st = s.palette()[p];
			if (st == null) {
				skips[p] = "unknown block " + s.unknown()[p];
				continue;
			}
			palette[p] = st.mirror(mir).rotate(rot);
			describe(p, palette[p]);
		}
		cells = new short[sx * sy * sz];
		for (int y = 0; y < s.sy(); y++) {
			for (int z = 0; z < s.sz(); z++) {
				for (int x = 0; x < s.sx(); x++) {
					short v = s.cells()[(y * s.sz() + z) * s.sx() + x];
					if (v == 0) continue;
					// same order as vanilla structures: mirror (east-west), then turn
					int x1 = mirror ? s.sx() - 1 - x : x;
					int tx, tz;
					switch (this.rotation) {
						case 1 -> {
							tx = s.sz() - 1 - z;
							tz = x1;
						}
						case 2 -> {
							tx = s.sx() - 1 - x1;
							tz = s.sz() - 1 - z;
						}
						case 3 -> {
							tx = z;
							tz = s.sx() - 1 - x1;
						}
						default -> {
							tx = x1;
							tz = z;
						}
					}
					cells[(y * sz + tz) * sx + tx] = v;
				}
			}
		}
		status = new byte[cells.length];
	}

	/** Item, piece count, flags, ghost colour and skip reason for one palette entry. */
	private void describe(int p, BlockState st) {
		String name = BuiltInRegistries.BLOCK.getKey(st.getBlock()).getPath();
		int f = 0;
		if (st.isAir()) f |= F_AIR;
		try {
			if (st.isCollisionShapeFullBlock(EmptyBlockGetter.INSTANCE, BlockPos.ZERO)) f |= F_FULL;
		} catch (RuntimeException e) {
			if (!st.isAir() && st.getFluidState().isEmpty()) f |= F_FULL;
		}
		if (st.getBlock() instanceof FallingBlock) f |= F_GRAVITY;
		int count = st.isAir() ? 0 : 1;
		if (st.hasProperty(BlockStateProperties.SLAB_TYPE) && st.getValue(BlockStateProperties.SLAB_TYPE) == SlabType.DOUBLE) count = 2;
		for (IntegerProperty pc : PIECES) if (st.hasProperty(pc)) count = st.getValue(pc);
		// the other half of a door, bed, tall flower or extended piston comes with the first half
		boolean secondary = st.hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF) && st.getValue(BlockStateProperties.DOUBLE_BLOCK_HALF) == DoubleBlockHalf.UPPER
			|| st.hasProperty(BlockStateProperties.BED_PART) && st.getValue(BlockStateProperties.BED_PART) == BedPart.HEAD
			|| st.getBlock() instanceof PistonHeadBlock;
		if (secondary) {
			f |= F_SECONDARY;
			count = 0;
		}
		Item item = st.getBlock().asItem();
		String skip = null;
		if (st.getBlock() instanceof LiquidBlock) skip = name.contains("lava") ? "lava" : "water";
		else if (st.getBlock() instanceof CropBlock || st.getBlock() instanceof PitcherCropBlock || st.getBlock() instanceof StemBlock || st.getBlock() instanceof AttachedStemBlock) skip = "crops";
		else if (UNOBTAINABLE.contains(name) || name.startsWith("infested_")) skip = "not obtainable in survival";
		else if (!st.isAir() && !secondary && item == Items.AIR) skip = "no item for " + name.replace('_', ' ');
		if (skip != null) count = 0;
		items[p] = item == Items.AIR ? null : itemName(item);
		counts[p] = count;
		flags[p] = f;
		skips[p] = skip;
		int col;
		try {
			col = st.getMapColor(EmptyBlockGetter.INSTANCE, BlockPos.ZERO).col;
		} catch (RuntimeException e) {
			col = 0;
		}
		colors[p] = col == 0 ? 0xDDDDDD : col; // glass and the like have no map colour
	}

	private static String itemName(Item item) {
		Identifier k = BuiltInRegistries.ITEM.getKey(item);
		return "minecraft".equals(k.getNamespace()) ? k.getPath() : k.toString();
	}

	/* ------------------------------ geometry ------------------------------ */

	boolean contains(int x, int y, int z) {
		return x >= ox && y >= oy && z >= oz && x < ox + sx && y < oy + sy && z < oz + sz;
	}

	int index(int x, int y, int z) {
		return ((y - oy) * sz + (z - oz)) * sx + (x - ox);
	}

	BlockPos pos(int i) {
		return new BlockPos(cellX(i), cellY(i), cellZ(i));
	}

	int cellX(int i) {
		return ox + i % sx;
	}

	int cellY(int i) {
		return oy + i / (sx * sz);
	}

	int cellZ(int i) {
		return oz + (i / sx) % sz;
	}

	/** Is this the level the site was placed in? */
	boolean in(Level level, String worldKey) {
		return level != null && world.equals(worldKey) && dim.equals(level.dimension().identifier().toString());
	}

	/* ------------------------------ status ------------------------------ */

	/** Recompute every cell (a new site, or a new level). */
	void refreshAll(Level level, boolean here) {
		for (int i = 0; i < cells.length; i++) set(i, here ? compute(level, i) : cells[i] == 0 ? IGNORE : UNLOADED);
	}

	void blockChanged(Level level, BlockPos pos) {
		if (contains(pos.getX(), pos.getY(), pos.getZ())) {
			int i = index(pos.getX(), pos.getY(), pos.getZ());
			set(i, compute(level, i));
		}
	}

	void chunkLoaded(Level level, int cx, int cz) {
		forColumn(cx, cz, i -> set(i, compute(level, i)));
	}

	void chunkDropped(int cx, int cz) {
		forColumn(cx, cz, i -> set(i, cells[i] == 0 ? IGNORE : UNLOADED));
	}

	private void forColumn(int cx, int cz, java.util.function.IntConsumer f) {
		int x0 = Math.max(ox, cx << 4);
		int x1 = Math.min(ox + sx, (cx << 4) + 16);
		int z0 = Math.max(oz, cz << 4);
		int z1 = Math.min(oz + sz, (cz << 4) + 16);
		for (int y = oy; y < oy + sy; y++) for (int z = z0; z < z1; z++) for (int x = x0; x < x1; x++) f.accept(index(x, y, z));
	}

	private void set(int i, byte s) {
		if (status[i] == s) return;
		status[i] = s;
		changed.add(i);
	}

	byte compute(Level level, int i) {
		int p = cells[i] & 0xFFFF;
		if (p == 0) return IGNORE;
		int x = cellX(i);
		int y = cellY(i);
		int z = cellZ(i);
		if (!level.hasChunk(x >> 4, z >> 4)) return UNLOADED;
		if (skips[p] != null) return SKIP;
		BlockState want = palette[p];
		BlockState have = level.getBlockState(at.set(x, y, z));
		if (want.isAir()) return have.isAir() || (!clearing && have.canBeReplaced()) || !have.getFluidState().isEmpty() ? DONE : CLEAR;
		byte c = compare(want, have);
		if ((flags[p] & F_SECONDARY) != 0) return c == DONE || c == ADJUST ? DONE : free(have) ? WAIT : WRONG;
		if (c != WRONG) return c;
		return free(have) ? TODO : WRONG;
	}

	/** Air, water, grass and the like: a block can go straight in. */
	private static boolean free(BlockState s) {
		return s.isAir() || s.canBeReplaced();
	}

	/** DONE; ADJUST (the right block, it needs a click); TODO (the right block, one more piece to add); or WRONG. */
	static byte compare(BlockState want, BlockState have) {
		if (want.getBlock() != have.getBlock()) return WRONG;
		byte out = DONE;
		for (Property<?> p : want.getProperties()) {
			Object w = want.getValue(p);
			Object h = have.getValue(p);
			if (w.equals(h)) continue;
			if (p == BlockStateProperties.SLAB_TYPE) {
				if (w == SlabType.DOUBLE) out = TODO; // a single slab there: add the other half
				else return WRONG;
			} else if (p instanceof IntegerProperty ip && PIECES.contains(ip)) {
				if ((Integer) h < (Integer) w) out = TODO;
				else return WRONG;
			} else if (p == BlockStateProperties.CHEST_TYPE) {
				// single or double comes from the neighbouring chest
			} else if (PLACED.contains(p.getName())) {
				return WRONG;
			} else if (CLICKED.contains(p.getName()) && (!p.getName().equals("powered") || want.getBlock() instanceof LeverBlock)) {
				if (out == DONE) out = ADJUST;
			}
		}
		return out;
	}

	/* ------------------------------ to the brain ------------------------------ */

	/** Cells whose status changed since the last call, as a buildStatus event ([index, status, ...]); null if none. */
	JsonObject takeChanges() {
		if (changed.isEmpty()) return null;
		JsonArray list = new JsonArray();
		var it = changed.iterator();
		while (it.hasNext()) {
			int i = it.nextInt();
			list.add(i);
			list.add(status[i]);
		}
		changed.clear();
		JsonObject e = Body.event("buildStatus");
		e.addProperty("gen", gen);
		e.add("list", list);
		return e;
	}

	/** Everything the brain needs: placement, palette (items, piece counts, flags, skips), cells and statuses. */
	JsonObject describe() {
		JsonObject o = new JsonObject();
		o.addProperty("file", schem.file());
		o.addProperty("format", schem.format());
		o.addProperty("gen", gen);
		o.add("origin", ints(ox, oy, oz));
		o.add("size", ints(sx, sy, sz));
		o.add("schemSize", ints(schem.sx(), schem.sy(), schem.sz()));
		o.addProperty("rotation", rotation);
		o.addProperty("mirror", mirror);
		if (clearing) o.addProperty("clearing", true);
		JsonArray pal = new JsonArray();
		for (int p = 0; p < palette.length; p++) {
			JsonObject e = new JsonObject();
			e.addProperty("state", palette[p] != null ? BlockStateParser.serialize(palette[p]) : schem.unknown()[p] != null ? schem.unknown()[p] : "");
			if (items[p] != null) e.addProperty("item", items[p]);
			e.addProperty("count", counts[p]);
			e.addProperty("flags", flags[p]);
			if (skips[p] != null) e.addProperty("skip", skips[p]);
			pal.add(e);
		}
		o.add("palette", pal);
		byte[] raw = new byte[cells.length * 2];
		for (int i = 0; i < cells.length; i++) {
			raw[2 * i] = (byte) cells[i];
			raw[2 * i + 1] = (byte) (cells[i] >> 8);
		}
		o.addProperty("cells", deflate(raw));
		o.addProperty("status", deflate(status));
		return o;
	}

	static JsonArray ints(int... v) {
		JsonArray a = new JsonArray();
		for (int x : v) a.add(x);
		return a;
	}

	private static String deflate(byte[] raw) {
		Deflater d = new Deflater(Deflater.BEST_SPEED);
		d.setInput(raw);
		d.finish();
		ByteArrayOutputStream out = new ByteArrayOutputStream(raw.length / 4 + 64);
		byte[] buf = new byte[8192];
		while (!d.finished()) out.write(buf, 0, d.deflate(buf));
		d.end();
		return Base64.getEncoder().encodeToString(out.toByteArray());
	}
}
