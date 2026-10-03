package dev.chimera.body;

import com.mojang.serialization.Dynamic;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.stream.Stream;
import java.util.zip.ZipException;
import net.minecraft.SharedConstants;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.NbtAccounter;
import net.minecraft.nbt.NbtIo;
import net.minecraft.nbt.NbtOps;
import net.minecraft.nbt.NbtUtils;
import net.minecraft.nbt.Tag;
import net.minecraft.resources.Identifier;
import net.minecraft.util.datafix.DataFixers;
import net.minecraft.util.datafix.fixes.BlockStateData;
import net.minecraft.util.datafix.fixes.References;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.DoublePlantBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.level.block.state.properties.DoubleBlockHalf;

/**
 * Reads schematic files into a box of block states. Blocks saved by older
 * Minecraft versions are upgraded with the game's own DataFixer, the same one
 * that upgrades old worlds, so a 1.12 schematic comes out with 26.3 blocks.
 *
 *   .litematic  Litematica: regions of bit-packed palette indices
 *   .schem      Sponge schematic v1-v3 (WorldEdit 7+): varint palette indices
 *   .schematic  MCEdit / WorldEdit before 1.13: numeric block ids (or a renamed .schem)
 *   .nbt        vanilla structure block files
 *
 * Uses no client classes, so SchematicCheck can run it without a game.
 */
final class Schematics {
	/** Small builds only for now: the biggest side, and the most blocks, accepted. */
	static final int MAX_SIDE = 64;
	static final int MAX_BLOCKS = 4096;
	static final List<String> EXTENSIONS = List.of(".litematic", ".schem", ".schematic", ".nbt");
	private static final long NBT_QUOTA = 64L << 20;
	/** Data versions to assume when a file does not say: 1.12.2 (pre-flattening), 1.13, and the flattened legacy table. */
	private static final int V1_12_2 = 1343;
	private static final int V1_13 = 1519;
	private static final int FLATTENED = 1451;

	/**
	 * A loaded file: palette indices in a box, (y * sz + z) * sx + x. Palette
	 * entry 0 means "leave this cell alone" (structure void, gaps between
	 * Litematica regions). An entry with a null state is a block this game does
	 * not have; `unknown` holds its name.
	 */
	record Schematic(String file, String format, int sx, int sy, int sz, BlockState[] palette, String[] unknown, short[] cells, int blocks) {}

	private Schematics() {}

	/** A box that should be all air: clearing an area is building this. */
	static Schematic airBox(int sx, int sy, int sz) {
		short[] cells = new short[sx * sy * sz];
		java.util.Arrays.fill(cells, (short) 1);
		return new Schematic("clearing", "area", sx, sy, sz, new BlockState[] { null, net.minecraft.world.level.block.Blocks.AIR.defaultBlockState() }, new String[] { null, null }, cells, 0);
	}

	static boolean isSchematic(String fileName) {
		String n = fileName.toLowerCase(Locale.ROOT);
		for (String ext : EXTENSIONS) if (n.endsWith(ext)) return true;
		return false;
	}

	/** Schematic files in a folder, alphabetically. */
	static List<Path> list(Path dir) throws IOException {
		if (!Files.isDirectory(dir)) return List.of();
		try (Stream<Path> s = Files.list(dir)) {
			return s.filter(p -> Files.isRegularFile(p) && isSchematic(p.getFileName().toString())).sorted().toList();
		}
	}

	static Schematic load(Path file) throws IOException {
		CompoundTag root;
		try {
			root = NbtIo.readCompressed(file, NbtAccounter.create(NBT_QUOTA));
		} catch (ZipException e) {
			root = NbtIo.read(file); // a few tools write it uncompressed
		}
		if (root == null) throw new IOException("empty file");
		Builder b;
		if (root.contains("Regions")) b = litematic(root);
		else if (root.contains("Schematic") || root.contains("Palette") || root.contains("BlockData")) b = sponge(root);
		else if (root.contains("Blocks") && root.contains("Data")) b = legacy(root);
		else if (root.contains("blocks") && root.contains("size")) b = structure(root);
		else throw new IOException("not a schematic format I know (Litematica, Sponge/WorldEdit, MCEdit or structure block)");
		return b.finish(file.getFileName().toString());
	}

	/* ------------------------------ formats ------------------------------ */

	private static Builder litematic(CompoundTag root) throws IOException {
		int version = root.getIntOr("MinecraftDataVersion", V1_12_2);
		CompoundTag regions = root.getCompoundOrEmpty("Regions");
		if (regions.isEmpty()) throw new IOException("the schematic has no regions");
		// the box around every region; a negative Size means the region extends the other way from Position
		int[] lo = { Integer.MAX_VALUE, Integer.MAX_VALUE, Integer.MAX_VALUE };
		int[] hi = { Integer.MIN_VALUE, Integer.MIN_VALUE, Integer.MIN_VALUE };
		for (String key : regions.keySet()) {
			CompoundTag r = regions.getCompoundOrEmpty(key);
			int[] pos = xyz(r.getCompoundOrEmpty("Position"));
			int[] size = xyz(r.getCompoundOrEmpty("Size"));
			for (int a = 0; a < 3; a++) {
				int end = regionEnd(pos[a], size[a]);
				lo[a] = Math.min(lo[a], Math.min(pos[a], end));
				hi[a] = Math.max(hi[a], Math.max(pos[a], end));
			}
		}
		Builder b = new Builder("Litematica", hi[0] - lo[0] + 1, hi[1] - lo[1] + 1, hi[2] - lo[2] + 1);
		for (String key : regions.keySet()) {
			CompoundTag r = regions.getCompoundOrEmpty(key);
			int[] pos = xyz(r.getCompoundOrEmpty("Position"));
			int[] size = xyz(r.getCompoundOrEmpty("Size"));
			ListTag pal = r.getListOrEmpty("BlockStatePalette");
			if (pal.isEmpty()) continue;
			int[] map = new int[pal.size()];
			for (int i = 0; i < pal.size(); i++) map[i] = b.add(pal.getCompoundOrEmpty(i), version);
			long[] packed = r.getLongArray("BlockStates").orElse(new long[0]);
			int bits = Math.max(2, Integer.SIZE - Integer.numberOfLeadingZeros(pal.size() - 1));
			long mask = (1L << bits) - 1;
			int ax = Math.abs(size[0]);
			int ay = Math.abs(size[1]);
			int az = Math.abs(size[2]);
			int ox = Math.min(pos[0], regionEnd(pos[0], size[0])) - lo[0];
			int oy = Math.min(pos[1], regionEnd(pos[1], size[1])) - lo[1];
			int oz = Math.min(pos[2], regionEnd(pos[2], size[2])) - lo[2];
			for (int y = 0; y < ay; y++) {
				for (int z = 0; z < az; z++) {
					for (int x = 0; x < ax; x++) {
						int v = (int) bitArray(packed, ((long) y * az + z) * ax + x, bits, mask);
						if (v < map.length) b.set(ox + x, oy + y, oz + z, map[v]);
					}
				}
			}
		}
		return b;
	}

	/** Last block of a Litematica region along one axis. */
	private static int regionEnd(int pos, int size) {
		return pos + (size > 0 ? size - 1 : size + 1);
	}

	/** Litematica's bit array: fixed-width entries packed back to back, so one can straddle two longs. */
	private static long bitArray(long[] a, long index, int bits, long mask) {
		long start = index * bits;
		int i = (int) (start >> 6);
		if (i >= a.length) return 0;
		int j = (int) (((index + 1) * bits - 1) >> 6);
		int off = (int) (start & 63);
		if (i == j || j >= a.length) return (a[i] >>> off) & mask;
		return ((a[i] >>> off) | (a[j] << (64 - off))) & mask;
	}

	private static Builder sponge(CompoundTag root) throws IOException {
		// v3 nests everything under "Schematic"; v1/v2 files have it at the root
		CompoundTag s = root.contains("Schematic") ? root.getCompoundOrEmpty("Schematic") : root;
		int version = s.getIntOr("Version", 1);
		int dataVersion = s.getIntOr("DataVersion", V1_13);
		int w = s.getShortOr("Width", (short) 0) & 0xFFFF;
		int h = s.getShortOr("Height", (short) 0) & 0xFFFF;
		int l = s.getShortOr("Length", (short) 0) & 0xFFFF;
		CompoundTag blocks = version >= 3 ? s.getCompoundOrEmpty("Blocks") : s;
		CompoundTag pal = blocks.getCompoundOrEmpty("Palette");
		byte[] data = (version >= 3 ? blocks.getByteArray("Data") : s.getByteArray("BlockData")).orElseThrow(() -> new IOException("no block data"));
		Builder b = new Builder("WorldEdit (Sponge v" + version + ")", w, h, l);
		int max = 0;
		for (String key : pal.keySet()) max = Math.max(max, pal.getIntOr(key, 0));
		int[] map = new int[max + 1]; // indices the palette does not name stay 0: left alone
		for (String key : pal.keySet()) {
			int v = pal.getIntOr(key, -1);
			if (v >= 0) map[v] = b.add(flatState(key), dataVersion);
		}
		int at = 0;
		int n = w * h * l;
		for (int cell = 0; cell < n && at < data.length; cell++) {
			int v = 0;
			int shift = 0;
			byte by;
			do {
				by = data[at++];
				v |= (by & 0x7F) << shift;
				shift += 7;
			} while ((by & 0x80) != 0 && at < data.length && shift < 32);
			if (v < map.length) b.set(cell % w, cell / (w * l), (cell / w) % l, map[v]);
		}
		return b;
	}

	/** "minecraft:oak_stairs[facing=north,half=bottom]" as a {Name, Properties} tag. */
	static CompoundTag flatState(String s) {
		CompoundTag t = new CompoundTag();
		int open = s.indexOf('[');
		String name = (open < 0 ? s : s.substring(0, open)).trim();
		t.putString("Name", name.contains(":") ? name : "minecraft:" + name);
		if (open >= 0 && s.endsWith("]")) {
			CompoundTag props = new CompoundTag();
			for (String kv : s.substring(open + 1, s.length() - 1).split(",")) {
				int eq = kv.indexOf('=');
				if (eq > 0) props.putString(kv.substring(0, eq).trim(), kv.substring(eq + 1).trim());
			}
			if (!props.isEmpty()) t.put("Properties", props);
		}
		return t;
	}

	/** MCEdit / old WorldEdit: block ids and data values from before 1.13, turned into blocks by the game's flattening table. */
	private static Builder legacy(CompoundTag root) throws IOException {
		int w = root.getShortOr("Width", (short) 0) & 0xFFFF;
		int h = root.getShortOr("Height", (short) 0) & 0xFFFF;
		int l = root.getShortOr("Length", (short) 0) & 0xFFFF;
		byte[] ids = root.getByteArray("Blocks").orElseThrow(() -> new IOException("no block ids"));
		byte[] meta = root.getByteArray("Data").orElseThrow(() -> new IOException("no block data"));
		byte[] add = root.getByteArray("AddBlocks").orElse(null);
		Builder b = new Builder("MCEdit (pre-1.13)", w, h, l);
		Object air = BlockStateData.getTag(0).getValue();
		Map<Integer, Integer> cache = new HashMap<>();
		int n = Math.min(w * h * l, Math.min(ids.length, meta.length));
		for (int i = 0; i < n; i++) {
			int id = ids[i] & 0xFF;
			if (add != null && (i >> 1) < add.length) id |= (i & 1) == 0 ? (add[i >> 1] & 0x0F) << 8 : (add[i >> 1] & 0xF0) << 4;
			int key = id << 4 | (meta[i] & 0x0F);
			Integer p = cache.get(key);
			if (p == null) {
				Object tag = BlockStateData.getTag(key).getValue();
				if (id != 0 && tag.equals(air)) tag = BlockStateData.getTag(id << 4).getValue(); // unknown data value: the block's default
				if (id != 0 && tag.equals(air)) p = b.unknown("old block id " + id);
				else p = tag instanceof CompoundTag c ? b.add(c, FLATTENED) : 0;
				cache.put(key, p);
			}
			b.set(i % w, i / (w * l), (i / w) % l, p);
		}
		joinHalves(b);
		return b;
	}

	/**
	 * Before 1.13 a door kept its facing in the lower half and its hinge in the
	 * upper one, and a tall plant's kind only in its lower half. The world
	 * upgrade joins the halves after flattening; so does this.
	 */
	private static void joinHalves(Builder b) {
		for (int y = 0; y + 1 < b.sy; y++) {
			for (int z = 0; z < b.sz; z++) {
				for (int x = 0; x < b.sx; x++) {
					BlockState lower = b.state(x, y, z);
					BlockState upper = b.state(x, y + 1, z);
					if (lower == null || upper == null || !lower.hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF) || !upper.hasProperty(BlockStateProperties.DOUBLE_BLOCK_HALF)) continue;
					if (lower.getValue(BlockStateProperties.DOUBLE_BLOCK_HALF) != DoubleBlockHalf.LOWER || upper.getValue(BlockStateProperties.DOUBLE_BLOCK_HALF) != DoubleBlockHalf.UPPER) continue;
					if (lower.getBlock() instanceof DoorBlock && upper.getBlock() == lower.getBlock()) {
						b.set(x, y, z, b.add(lower.setValue(BlockStateProperties.DOOR_HINGE, upper.getValue(BlockStateProperties.DOOR_HINGE)).setValue(BlockStateProperties.POWERED, upper.getValue(BlockStateProperties.POWERED))));
						b.set(x, y + 1, z, b.add(upper.setValue(BlockStateProperties.HORIZONTAL_FACING, lower.getValue(BlockStateProperties.HORIZONTAL_FACING)).setValue(BlockStateProperties.OPEN, lower.getValue(BlockStateProperties.OPEN))));
					} else if (lower.getBlock() instanceof DoublePlantBlock && upper.getBlock() instanceof DoublePlantBlock && upper.getBlock() != lower.getBlock()) {
						b.set(x, y + 1, z, b.add(lower.setValue(BlockStateProperties.DOUBLE_BLOCK_HALF, DoubleBlockHalf.UPPER)));
					}
				}
			}
		}
	}

	/** Vanilla structure block file. Positions it does not list are structure void: left alone. */
	private static Builder structure(CompoundTag root) throws IOException {
		int dataVersion = root.getIntOr("DataVersion", V1_12_2);
		ListTag size = root.getListOrEmpty("size");
		Builder b = new Builder("structure block", size.getIntOr(0, 0), size.getIntOr(1, 0), size.getIntOr(2, 0));
		ListTag pal = root.contains("palettes") ? root.getListOrEmpty("palettes").getListOrEmpty(0) : root.getListOrEmpty("palette");
		int[] map = new int[pal.size()];
		for (int i = 0; i < pal.size(); i++) map[i] = b.add(pal.getCompoundOrEmpty(i), dataVersion);
		ListTag blocks = root.getListOrEmpty("blocks");
		for (int i = 0; i < blocks.size(); i++) {
			CompoundTag e = blocks.getCompoundOrEmpty(i);
			ListTag pos = e.getListOrEmpty("pos");
			int state = e.getIntOr("state", -1);
			int x = pos.getIntOr(0, -1);
			int y = pos.getIntOr(1, -1);
			int z = pos.getIntOr(2, -1);
			if (state >= 0 && state < map.length && b.inside(x, y, z)) b.set(x, y, z, map[state]);
		}
		return b;
	}

	private static int[] xyz(CompoundTag c) {
		return new int[] { c.getIntOr("x", 0), c.getIntOr("y", 0), c.getIntOr("z", 0) };
	}

	/** A {Name, Properties} block tag saved at data version `from`, upgraded to this game's version. */
	static CompoundTag upgrade(CompoundTag tag, int from) {
		int to = SharedConstants.getCurrentVersion().dataVersion().version();
		if (from >= to) return tag;
		Tag out = DataFixers.getDataFixer().update(References.BLOCK_STATE, new Dynamic<>(NbtOps.INSTANCE, (Tag) tag), from, to).getValue();
		return out instanceof CompoundTag c ? c : tag;
	}

	/* ------------------------------ building the result ------------------------------ */

	/** Collects a box and its palette while a format is decoded. */
	private static final class Builder {
		final String format;
		final int sx, sy, sz;
		final short[] cells;
		final List<BlockState> palette = new ArrayList<>();
		final List<String> unknown = new ArrayList<>();
		final Map<BlockState, Integer> byState = new HashMap<>();
		final Map<String, Integer> byUnknown = new HashMap<>();

		Builder(String format, int sx, int sy, int sz) throws IOException {
			if (sx <= 0 || sy <= 0 || sz <= 0) throw new IOException("the schematic is empty");
			if (sx > MAX_SIDE || sy > MAX_SIDE || sz > MAX_SIDE) {
				throw new IOException(String.format(Locale.ROOT, "too big for now: %d x %d x %d (at most %d on every side)", sx, sy, sz, MAX_SIDE));
			}
			this.format = format;
			this.sx = sx;
			this.sy = sy;
			this.sz = sz;
			this.cells = new short[sx * sy * sz];
			palette.add(null); // 0: leave alone
			unknown.add(null);
		}

		boolean inside(int x, int y, int z) {
			return x >= 0 && y >= 0 && z >= 0 && x < sx && y < sy && z < sz;
		}

		void set(int x, int y, int z, int p) {
			cells[(y * sz + z) * sx + x] = (short) p;
		}

		BlockState state(int x, int y, int z) {
			return palette.get(cells[(y * sz + z) * sx + x]);
		}

		/** Palette slot for a {Name, Properties} tag saved at data version `from`. */
		int add(CompoundTag raw, int from) {
			CompoundTag tag = upgrade(raw, from);
			String name = tag.getStringOr("Name", "minecraft:air");
			Identifier id = Identifier.tryParse(name);
			if (id == null || !BuiltInRegistries.BLOCK.containsKey(id)) return unknown(name);
			return add(NbtUtils.readBlockState(BuiltInRegistries.BLOCK, tag));
		}

		/** Palette slot for a block state. */
		int add(BlockState s) {
			Integer p = byState.get(s);
			if (p == null) {
				p = palette.size();
				palette.add(s);
				unknown.add(null);
				byState.put(s, p);
			}
			return p;
		}

		/** Palette slot for a block this game does not have (skipped, but reported). */
		int unknown(String name) {
			Integer p = byUnknown.get(name);
			if (p == null) {
				p = palette.size();
				palette.add(null);
				unknown.add(name);
				byUnknown.put(name, p);
			}
			return p;
		}

		Schematic finish(String file) throws IOException {
			if (palette.size() > Short.MAX_VALUE) throw new IOException("too many different blocks");
			// drop palette entries no cell uses (a joined door leaves its old halves behind)
			int[] used = new int[palette.size()];
			for (short c : cells) used[c]++;
			int[] remap = new int[palette.size()];
			List<BlockState> states = new ArrayList<>();
			List<String> names = new ArrayList<>();
			for (int p = 0; p < palette.size(); p++) {
				if (p != 0 && used[p] == 0) continue;
				remap[p] = states.size();
				states.add(palette.get(p));
				names.add(unknown.get(p));
			}
			int blocks = 0;
			for (int i = 0; i < cells.length; i++) {
				cells[i] = (short) remap[cells[i]];
				BlockState s = states.get(cells[i]);
				if (cells[i] != 0 && (s == null || !s.isAir())) blocks++;
			}
			if (blocks == 0) throw new IOException("the schematic has no blocks");
			if (blocks > MAX_BLOCKS) throw new IOException(String.format(Locale.ROOT, "too big for now: %d blocks (at most %d)", blocks, MAX_BLOCKS));
			return new Schematic(file, format, sx, sy, sz, states.toArray(new BlockState[0]), names.toArray(new String[0]), cells, blocks);
		}
	}
}
