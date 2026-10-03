package dev.chimera.body.mixin;

import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.block.state.BlockState;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Invoker;

@Mixin(BlockItem.class)
public interface BlockItemInvoker {
	/**
	 * The block an item would place for a click, exactly as the game decides it
	 * (torches and signs pick their wall form here, doors check the space above).
	 */
	@Invoker("getPlacementState")
	BlockState chimera$placementState(BlockPlaceContext context);
}
