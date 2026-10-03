package dev.chimera.body;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import it.unimi.dsi.fastutil.longs.LongArrayFIFOQueue;
import it.unimi.dsi.fastutil.longs.LongArrayList;
import it.unimi.dsi.fastutil.longs.LongOpenHashSet;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.List;
import java.util.zip.Deflater;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.ChunkPos;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.chunk.LevelChunkSection;
import net.minecraft.world.level.chunk.status.ChunkStatus;

/**
 * Mirrors the client's loaded chunks around the player to the brain.
 *
 * Whole chunks go out once (nearest first, under a per-tick time budget):
 * each 16^3 section is either a single global state id or 4096 little-endian
 * u16 ids, deflated and base64'd. After that only single-block changes are
 * sent. A chunk the server re-sends is queued again; an unloaded chunk is
 * announced so the brain stops trusting it.
 */
final class WorldStream {
	private static final int RADIUS = Integer.getInteger("chimera.radius", 8);
	private static final long BUDGET_NANOS = 4_000_000L;
	private static final int AIR = Block.getId(Blocks.AIR.defaultBlockState());

	private final LongOpenHashSet sent = new LongOpenHashSet();
	private final LongOpenHashSet queued = new LongOpenHashSet();
	private final LongArrayFIFOQueue queue = new LongArrayFIFOQueue();
	private final LongArrayList dropped = new LongArrayList();
	private final List<int[]> changes = new ArrayList<>();
	private final Deflater deflater = new Deflater(Deflater.BEST_SPEED);
	private final byte[] raw = new byte[8192];
	private final byte[] packed = new byte[16384];
	private int rescan;

	void reset() {
		sent.clear();
		queued.clear();
		queue.clear();
		dropped.clear();
		changes.clear();
		rescan = 0;
	}

	void chunkLoaded(int x, int z) {
		long k = ChunkPos.pack(x, z);
		if (sent.remove(k) && queued.add(k)) queue.enqueue(k);
		rescan = 0;
	}

	void chunkDropped(int x, int z) {
		long k = ChunkPos.pack(x, z);
		queued.remove(k);
		if (sent.remove(k)) dropped.add(k);
	}

	void blockChanged(BlockPos pos, BlockState state) {
		// a chunk that has not gone out yet will carry the change itself
		if (!sent.contains(ChunkPos.pack(pos.getX() >> 4, pos.getZ() >> 4))) return;
		changes.add(new int[] { pos.getX(), pos.getY(), pos.getZ(), Block.getId(state) });
	}

	void flush(ClientLevel level, LocalPlayer p, Link link) {
		if (!dropped.isEmpty()) {
			JsonObject msg = Body.event("unload");
			JsonArray list = new JsonArray();
			for (int i = 0; i < dropped.size(); i++) {
				long k = dropped.getLong(i);
				list.add(ChunkPos.getX(k));
				list.add(ChunkPos.getZ(k));
			}
			msg.add("chunks", list);
			link.send(msg);
			dropped.clear();
		}
		if (!changes.isEmpty()) {
			JsonObject msg = Body.event("blocks");
			JsonArray list = new JsonArray();
			for (int[] c : changes) for (int v : c) list.add(v);
			msg.add("list", list);
			link.send(msg);
			changes.clear();
		}
		int pcx = p.blockPosition().getX() >> 4;
		int pcz = p.blockPosition().getZ() >> 4;
		if (--rescan <= 0) {
			rescan = 10;
			// rings outward from the player, so the nearest chunks go first
			for (int r = 0; r <= RADIUS; r++) {
				for (int dx = -r; dx <= r; dx++) {
					for (int dz = -r; dz <= r; dz++) {
						if (Math.max(Math.abs(dx), Math.abs(dz)) != r) continue;
						long k = ChunkPos.pack(pcx + dx, pcz + dz);
						if (sent.contains(k) || queued.contains(k)) continue;
						if (level.getChunkSource().getChunk(pcx + dx, pcz + dz, ChunkStatus.FULL, false) == null) continue;
						queued.add(k);
						queue.enqueue(k);
					}
				}
			}
		}
		long t0 = System.nanoTime();
		while (!queue.isEmpty() && System.nanoTime() - t0 < BUDGET_NANOS) {
			long k = queue.dequeueLong();
			if (!queued.remove(k)) continue; // dropped meanwhile
			int cx = ChunkPos.getX(k);
			int cz = ChunkPos.getZ(k);
			if (Math.max(Math.abs(cx - pcx), Math.abs(cz - pcz)) > RADIUS + 1) continue; // walked away from it
			LevelChunk chunk = level.getChunkSource().getChunk(cx, cz, ChunkStatus.FULL, false);
			if (chunk == null) continue;
			link.send(encode(chunk, level));
			sent.add(k);
		}
	}

	private JsonObject encode(LevelChunk chunk, ClientLevel level) {
		ChunkPos cp = chunk.getPos();
		JsonObject msg = Body.event("chunk");
		msg.addProperty("x", cp.x());
		msg.addProperty("z", cp.z());
		msg.addProperty("sy", level.getMinSectionY());
		JsonArray secs = new JsonArray();
		for (LevelChunkSection sec : chunk.getSections()) {
			if (sec == null || sec.hasOnlyAir()) {
				secs.add(AIR);
				continue;
			}
			int first = -1;
			boolean uniform = true;
			for (int y = 0; y < 16; y++) {
				for (int z = 0; z < 16; z++) {
					for (int x = 0; x < 16; x++) {
						int id = Block.getId(sec.getBlockState(x, y, z));
						int i = ((y << 8) | (z << 4) | x) << 1;
						raw[i] = (byte) id;
						raw[i + 1] = (byte) (id >> 8);
						if (first < 0) first = id;
						else if (id != first) uniform = false;
					}
				}
			}
			if (uniform) {
				secs.add(first);
				continue;
			}
			deflater.reset();
			deflater.setInput(raw);
			deflater.finish();
			int n = deflater.deflate(packed);
			secs.add(Base64.getEncoder().encodeToString(Arrays.copyOf(packed, n)));
		}
		msg.add("secs", secs);
		return msg;
	}
}
