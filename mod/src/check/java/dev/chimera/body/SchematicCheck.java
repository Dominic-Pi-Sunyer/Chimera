package dev.chimera.body;

import java.nio.file.Path;
import java.util.Map;
import java.util.TreeMap;
import net.minecraft.SharedConstants;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.server.Bootstrap;
import net.minecraft.world.level.block.Mirror;
import net.minecraft.world.level.block.Rotation;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.levelgen.structure.templatesystem.StructureTemplate;

/**
 * Reads schematic files without starting the game and prints what the mod
 * would build: size, every palette entry with its item and piece count, and
 * the bill of materials. Run with pnpm check:schematic <files...>.
 */
public final class SchematicCheck {
	private SchematicCheck() {}

	public static void main(String[] args) throws Exception {
		SharedConstants.tryDetectVersion();
		Bootstrap.bootStrap();
		int failed = 0;
		for (String a : args) {
			Path file = Path.of(a);
			try {
				long t0 = System.nanoTime();
				Schematics.Schematic s = Schematics.load(file);
				long ms = (System.nanoTime() - t0) / 1_000_000;
				BuildSite site = new BuildSite(s, 0, "check", "check", 0, 0, 0, 0, false);
				System.out.printf("%s: %s, %d x %d x %d, %d blocks, %d palette entries (%d ms)%n", s.file(), s.format(), s.sx(), s.sy(), s.sz(), s.blocks(), s.palette().length - 1, ms);
				int[] cells = new int[s.palette().length];
				for (short c : s.cells()) cells[c & 0xFFFF]++;
				Map<String, Integer> bill = new TreeMap<>();
				for (int p = 1; p < s.palette().length; p++) {
					String state = s.palette()[p] != null ? BlockStateParser.serialize(s.palette()[p]) : "?" + s.unknown()[p];
					String what = site.skips[p] != null ? "skip: " + site.skips[p] : site.items[p] == null ? "-" : site.items[p] + " x" + site.counts[p];
					System.out.printf("  %5d  %-70s %s%s%n", cells[p], state, what, (site.flags[p] & BuildSite.F_SECONDARY) != 0 ? " (comes with its other half)" : "");
					if (site.skips[p] == null && site.items[p] != null && site.counts[p] > 0) bill.merge(site.items[p], cells[p] * site.counts[p], Integer::sum);
				}
				System.out.println("  materials: " + bill);
				int bad = transforms(s);
				System.out.println("  turned and mirrored 8 ways: " + (bad == 0 ? "every cell matches the game's own transform" : bad + " cells differ"));
				if (bad > 0) failed++;
			} catch (Exception e) {
				failed++;
				System.out.printf("%s: FAILED %s%n", file.getFileName(), e);
			}
		}
		System.exit(failed == 0 ? 0 : 1);
	}

	/**
	 * Places the schematic every way it can be turned and mirrored and checks
	 * each cell against vanilla's StructureTemplate.transform (the code that
	 * places structures), shifted so the box starts at 0. Returns how many differ.
	 */
	private static int transforms(Schematics.Schematic s) {
		Rotation[] rotations = { Rotation.NONE, Rotation.CLOCKWISE_90, Rotation.CLOCKWISE_180, Rotation.COUNTERCLOCKWISE_90 };
		int bad = 0;
		for (int r = 0; r < 4; r++) {
			for (boolean mirror : new boolean[] { false, true }) {
				Mirror mir = mirror ? Mirror.FRONT_BACK : Mirror.NONE;
				BuildSite site = new BuildSite(s, 0, "check", "check", 0, 0, 0, r, mirror);
				// where vanilla puts the box: transform both far corners and take the lowest
				BlockPos a = StructureTemplate.transform(BlockPos.ZERO, mir, rotations[r], BlockPos.ZERO);
				BlockPos b = StructureTemplate.transform(new BlockPos(s.sx() - 1, 0, s.sz() - 1), mir, rotations[r], BlockPos.ZERO);
				int minX = Math.min(a.getX(), b.getX());
				int minZ = Math.min(a.getZ(), b.getZ());
				for (int y = 0; y < s.sy(); y++) {
					for (int z = 0; z < s.sz(); z++) {
						for (int x = 0; x < s.sx(); x++) {
							int p = s.cells()[(y * s.sz() + z) * s.sx() + x] & 0xFFFF;
							if (p == 0 || s.palette()[p] == null) continue;
							BlockPos t = StructureTemplate.transform(new BlockPos(x, y, z), mir, rotations[r], BlockPos.ZERO);
							int i = site.index(t.getX() - minX, t.getY(), t.getZ() - minZ);
							BlockState want = s.palette()[p].mirror(mir).rotate(rotations[r]);
							if (i < 0 || i >= site.cells.length || site.palette[site.cells[i] & 0xFFFF] != want) bad++;
						}
					}
				}
			}
		}
		return bad;
	}
}
