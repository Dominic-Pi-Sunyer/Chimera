package dev.chimera.body;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import dev.chimera.body.mixin.BlockItemInvoker;
import java.util.Arrays;
import java.util.function.BiConsumer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.network.protocol.game.ServerboundMovePlayerPacket;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.AbstractFurnaceBlock;
import net.minecraft.world.level.block.AnvilBlock;
import net.minecraft.world.level.block.BarrelBlock;
import net.minecraft.world.level.block.BeaconBlock;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.BellBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.BrewingStandBlock;
import net.minecraft.world.level.block.ButtonBlock;
import net.minecraft.world.level.block.CakeBlock;
import net.minecraft.world.level.block.CampfireBlock;
import net.minecraft.world.level.block.CandleCakeBlock;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.ChiseledBookShelfBlock;
import net.minecraft.world.level.block.ComposterBlock;
import net.minecraft.world.level.block.CraftingTableBlock;
import net.minecraft.world.level.block.DaylightDetectorBlock;
import net.minecraft.world.level.block.DecoratedPotBlock;
import net.minecraft.world.level.block.DiodeBlock;
import net.minecraft.world.level.block.DispenserBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.EnchantingTableBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.FlowerPotBlock;
import net.minecraft.world.level.block.HopperBlock;
import net.minecraft.world.level.block.JukeboxBlock;
import net.minecraft.world.level.block.LecternBlock;
import net.minecraft.world.level.block.LeverBlock;
import net.minecraft.world.level.block.NoteBlock;
import net.minecraft.world.level.block.RespawnAnchorBlock;
import net.minecraft.world.level.block.ShulkerBoxBlock;
import net.minecraft.world.level.block.SignBlock;
import net.minecraft.world.level.block.TrapDoorBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;

/**
 * Places a build's blocks the right way round, the way a player would.
 *
 * Which block a click makes depends on the face clicked, where on it, and
 * which way the player looks: stairs face the player, logs follow the face,
 * a slab goes top or bottom by the half clicked, a torch goes on the wall it
 * was clicked against. Instead of rules per block, this asks the game: it
 * tries clicks against the real placement code (BlockItem.getPlacementState)
 * and keeps the ones that give the wanted block.
 *
 *  options(): for one cell, every neighbouring face (three heights on side
 *    faces) with a mask of the look directions that work, 16 yaw sectors by 7
 *    pitch bands. The brain picks a spot to stand from which an honest look at
 *    one of those faces falls inside its mask.
 *  place(): from where the player stands, aims straight at the chosen face
 *    (in reach, facing us, nothing in between), checks the result once more
 *    with that exact aim, tells the server where it is looking, and clicks.
 */
final class Placer {
	static final double REACH = 4.5;
	static final int YAWS = 16, PITCHES = 7;
	/** Option `n` values 6 and 7: click the cell's own block to add a piece (a second slab, another candle), on its top or bottom. */
	static final int SELF_UP = 6, SELF_DOWN = 7;
	private static final Direction[] DIRS = Direction.values();
	/**
	 * Click points on a face, as quarter, half and three-quarter positions along
	 * its two axes (u, v). Side faces: u runs along the face, v up it (slabs and
	 * stairs go top or bottom by v). Top and bottom faces: u is x, v is z.
	 */
	private static final double[] AT = { 0.25, 0.5, 0.75 };

	private Placer() {}

	/** Yaw of sector k (Minecraft degrees, 0 = south) and pitch of band j (-90 = straight up). */
	static float yawOf(int k) {
		return k * (360f / YAWS);
	}

	static float pitchOf(int j) {
		return -90f + j * 30f;
	}

	/* ------------------------------ options ------------------------------ */

	/**
	 * {cell, options: [{n, u, v, mask, real, sneak}]}: n is the neighbour's
	 * direction (Direction order), or SELF_UP / SELF_DOWN. Face centres first
	 * (and the three heights of side faces); only if none of those works, the
	 * whole 3 x 3 grid of each face (a door's hinge can depend on clicking left
	 * or right of the middle).
	 */
	static JsonObject options(LocalPlayer p, ClientLevel level, BuildSite site, int cell) {
		JsonObject out = new JsonObject();
		out.addProperty("cell", cell);
		JsonArray opts = new JsonArray();
		out.add("options", opts);
		BlockState want = site.palette[site.cells[cell] & 0xFFFF];
		if (want == null || !(want.getBlock().asItem() instanceof BlockItem item)) return out;
		ItemStack stack = new ItemStack(item);
		BlockPos at = site.pos(cell);
		BlockState here = level.getBlockState(at);
		boolean free = here.isAir() || here.canBeReplaced();
		for (boolean grid : new boolean[] { false, true }) {
			for (int n = 0; n < DIRS.length; n++) {
				Direction d = DIRS[n];
				BlockPos ref = at.relative(d);
				BlockState rs = level.getBlockState(ref);
				boolean real = clickable(level, ref, rs);
				if (!real && !free) continue;
				for (int u = 0; u < 3; u++) {
					for (int v = 0; v < 3; v++) {
						boolean centre = u == 1 && (v == 1 || d.getAxis().isHorizontal());
						if (centre == grid) continue; // first pass: centres; second pass: the rest of the grid
						// no neighbour there yet: the same click on the empty cell itself shows what that face would give
						BlockHitResult click = new BlockHitResult(hitPoint(at, d, u, v), d.getOpposite(), real ? ref : at, false);
						int[] mask = sweep(p, level, stack, item, click, at, want);
						if (!empty(mask)) opts.add(option(n, u, v, mask, real, real && interactive(level, ref, rs)));
					}
				}
			}
			if (!opts.isEmpty()) break;
		}
		if (here.getBlock() == want.getBlock()) {
			// one more slab or candle into the cell: click the block already there
			VoxelShape shape = here.getShape(level, at);
			if (!shape.isEmpty()) {
				for (int n : new int[] { SELF_UP, SELF_DOWN }) {
					Direction face = n == SELF_UP ? Direction.UP : Direction.DOWN;
					int[] mask = sweep(p, level, stack, item, new BlockHitResult(selfHit(at, shape, face), face, at, false), at, want);
					if (!empty(mask)) opts.add(option(n, 1, 1, mask, true, false));
				}
			}
		}
		return out;
	}

	/** For each pitch band, a bit per yaw sector in which the click gives the wanted block. */
	private static int[] sweep(LocalPlayer p, Level level, ItemStack stack, BlockItem item, BlockHitResult click, BlockPos at, BlockState want) {
		int[] mask = new int[PITCHES];
		// most blocks come out the same whichever way you look: a coarse look first
		boolean all = true;
		for (int j = 1; j < PITCHES && all; j += 2) for (int k = 0; k < YAWS && all; k += 4) all = works(p, level, stack, item, click, at, want, yawOf(k), pitchOf(j));
		if (all && !want.hasProperty(BlockStateProperties.ROTATION_16)) {
			Arrays.fill(mask, (1 << YAWS) - 1);
			return mask;
		}
		for (int j = 0; j < PITCHES; j++) for (int k = 0; k < YAWS; k++) if (works(p, level, stack, item, click, at, want, yawOf(k), pitchOf(j))) mask[j] |= 1 << k;
		return mask;
	}

	private static boolean works(LocalPlayer p, Level level, ItemStack stack, BlockItem item, BlockHitResult click, BlockPos at, BlockState want, float yaw, float pitch) {
		BlockState s = predict(p, stack, item, click, yaw, pitch, at);
		return s != null && BuildSite.compare(want, s) != BuildSite.WRONG && s.canSurvive(level, at);
	}

	/** What this click would place with the player turned to (yaw, pitch); null when nothing, or not into `at`. */
	static BlockState predict(LocalPlayer p, ItemStack stack, BlockItem item, BlockHitResult click, float yaw, float pitch, BlockPos at) {
		float y0 = p.getYRot();
		float x0 = p.getXRot();
		float h0 = p.getYHeadRot();
		p.setYRot(yaw);
		p.setXRot(pitch);
		p.setYHeadRot(yaw);
		try {
			BlockPlaceContext ctx = item.updatePlacementContext(new BlockPlaceContext(p, InteractionHand.MAIN_HAND, stack, click));
			if (ctx == null || !ctx.canPlace() || !ctx.getClickedPos().equals(at)) return null;
			return ((BlockItemInvoker) item).chimera$placementState(ctx);
		} catch (RuntimeException e) {
			return null;
		} finally {
			p.setYRot(y0);
			p.setXRot(x0);
			p.setYHeadRot(h0);
		}
	}

	private static JsonObject option(int n, int u, int v, int[] mask, boolean real, boolean sneak) {
		JsonObject o = new JsonObject();
		o.addProperty("n", n);
		o.addProperty("u", u);
		o.addProperty("v", v);
		o.add("mask", BuildSite.ints(mask));
		o.addProperty("real", real);
		if (sneak) o.addProperty("sneak", true);
		return o;
	}

	private static boolean empty(int[] mask) {
		for (int m : mask) if (m != 0) return false;
		return true;
	}

	/* ------------------------------ placing ------------------------------ */

	/**
	 * Place `cell` from where the player stands by clicking option (n, u, v).
	 * Returns null when the click went out, otherwise why it did not:
	 * item, support, sneak, reach, face (it faces away), blocked (something in
	 * between), angle (looking from here gives the wrong block).
	 * `aim` turns the player (the body keeps its own look target in step).
	 */
	static String place(Minecraft mc, LocalPlayer p, BuildSite site, int cell, int n, int u, int v, BiConsumer<Float, Float> aim) {
		ClientLevel level = mc.level;
		BlockState want = site.palette[site.cells[cell] & 0xFFFF];
		if (want == null || level == null || mc.gameMode == null) return "nothing to place";
		ItemStack held = p.getMainHandItem();
		if (!(held.getItem() instanceof BlockItem item) || item != want.getBlock().asItem()) return "item";
		BlockPos at = site.pos(cell);
		Direction face;
		BlockPos ref;
		Vec3 target;
		if (n >= SELF_UP) {
			face = n == SELF_UP ? Direction.UP : Direction.DOWN;
			ref = at;
			BlockState here = level.getBlockState(at);
			VoxelShape shape = here.getShape(level, at);
			if (here.getBlock() != want.getBlock() || shape.isEmpty()) return "support";
			target = selfHit(at, shape, face);
		} else {
			Direction d = DIRS[n];
			face = d.getOpposite();
			ref = at.relative(d);
			if (!clickable(level, ref, level.getBlockState(ref))) return "support";
			target = hitPoint(at, d, u, v);
		}
		if (interactive(level, ref, level.getBlockState(ref)) && !p.isShiftKeyDown()) return "sneak";
		Vec3 eye = p.getEyePosition();
		if (eye.distanceTo(target) > Math.min(REACH, p.blockInteractionRange())) return "reach";
		Vec3 normal = Vec3.atLowerCornerOf(face.getUnitVec3i());
		if (eye.subtract(target).dot(normal) <= 0.02) return "face";
		// what a player looking there would actually hit
		Vec3 dir = target.subtract(eye).normalize();
		BlockHitResult ray = level.clip(new ClipContext(eye, target.add(dir.scale(0.6)), ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, p));
		BlockHitResult click;
		if (ray.getType() == HitResult.Type.BLOCK && ray.getBlockPos().equals(ref) && ray.getDirection() == face) {
			click = new BlockHitResult(ray.getLocation(), face, ref, false);
		} else if (ray.getType() == HitResult.Type.BLOCK && ray.getBlockPos().equals(at) && level.getBlockState(at).canBeReplaced()) {
			click = ray; // grass or snow in the cell: the click lands on it and replaces it
		} else {
			return "blocked";
		}
		float yaw = yawTo(eye, click.getLocation());
		float pitch = pitchTo(eye, click.getLocation());
		BlockState predicted = predict(p, held, item, click, yaw, pitch, at);
		if (predicted == null) return "can't place it there now";
		if (BuildSite.compare(want, predicted) == BuildSite.WRONG) return "angle";
		aim.accept(yaw, pitch);
		p.setYHeadRot(yaw);
		// the server places with the last look it heard of: tell it before the click
		p.connection.send(new ServerboundMovePlayerPacket.Rot(yaw, pitch, p.onGround(), p.horizontalCollision));
		InteractionResult r = mc.gameMode.useItemOn(p, InteractionHand.MAIN_HAND, click);
		if (!(r instanceof InteractionResult.Success s)) return "nothing happened (" + r + ")";
		if (s.swingSource() == InteractionResult.SwingSource.PREDICTED) p.swing(InteractionHand.MAIN_HAND, held.getInteractAnimation(), false);
		return null;
	}

	/* ------------------------------ geometry ------------------------------ */

	/** Point (u, v) of the face between a cell and its neighbour in direction d (see AT). */
	static Vec3 hitPoint(BlockPos at, Direction d, int u, int v) {
		double x = at.getX() + 0.5 + d.getStepX() * 0.5;
		double y = at.getY() + 0.5 + d.getStepY() * 0.5;
		double z = at.getZ() + 0.5 + d.getStepZ() * 0.5;
		switch (d.getAxis()) {
			case X -> {
				z = at.getZ() + AT[u];
				y = at.getY() + AT[v];
			}
			case Z -> {
				x = at.getX() + AT[u];
				y = at.getY() + AT[v];
			}
			case Y -> {
				x = at.getX() + AT[u];
				z = at.getZ() + AT[v];
			}
		}
		return new Vec3(x, y, z);
	}

	/** The top or bottom of the block already in a cell. */
	private static Vec3 selfHit(BlockPos at, VoxelShape shape, Direction face) {
		double y = face == Direction.UP ? shape.max(Direction.Axis.Y) : shape.min(Direction.Axis.Y);
		return new Vec3(at.getX() + 0.5, at.getY() + y, at.getZ() + 0.5);
	}

	static float yawTo(Vec3 eye, Vec3 t) {
		return (float) (Mth.atan2(t.z - eye.z, t.x - eye.x) * (180.0 / Math.PI)) - 90f;
	}

	static float pitchTo(Vec3 eye, Vec3 t) {
		double dx = t.x - eye.x;
		double dz = t.z - eye.z;
		return (float) -(Mth.atan2(t.y - eye.y, Math.sqrt(dx * dx + dz * dz)) * (180.0 / Math.PI));
	}

	/** A block that can be clicked to place against: something with a face (not air, water, grass...). */
	static boolean clickable(Level level, BlockPos pos, BlockState s) {
		return !s.isAir() && !s.canBeReplaced() && !s.getShape(level, pos).isEmpty();
	}

	/** Clicking this opens or toggles it instead of placing, unless the player sneaks. */
	static boolean interactive(Level level, BlockPos pos, BlockState s) {
		Block b = s.getBlock();
		return s.getMenuProvider(level, pos) != null || b instanceof ChestBlock || b instanceof BarrelBlock || b instanceof ShulkerBoxBlock
			|| b instanceof DoorBlock || b instanceof TrapDoorBlock || b instanceof FenceGateBlock || b instanceof ButtonBlock || b instanceof LeverBlock
			|| b instanceof BedBlock || b instanceof NoteBlock || b instanceof DiodeBlock || b instanceof DaylightDetectorBlock || b instanceof CakeBlock
			|| b instanceof CandleCakeBlock || b instanceof BellBlock || b instanceof LecternBlock || b instanceof JukeboxBlock || b instanceof ComposterBlock
			|| b instanceof CraftingTableBlock || b instanceof AbstractFurnaceBlock || b instanceof AnvilBlock || b instanceof BeaconBlock
			|| b instanceof BrewingStandBlock || b instanceof EnchantingTableBlock || b instanceof HopperBlock || b instanceof DispenserBlock
			|| b instanceof RespawnAnchorBlock || b instanceof FlowerPotBlock || b instanceof ChiseledBookShelfBlock || b instanceof DecoratedPotBlock
			|| b instanceof CampfireBlock || b instanceof SignBlock;
	}
}
