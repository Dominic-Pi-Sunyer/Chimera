package dev.chimera.body.mixin;

import dev.chimera.body.Body;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(LevelChunk.class)
public abstract class LevelChunkMixin {
	/** Every single-block change on the client (server updates and local predictions) passes through here. */
	@Inject(method = "setBlockState", at = @At("RETURN"))
	private void chimera$setBlockState(BlockPos pos, BlockState state, int flags, CallbackInfoReturnable<BlockState> cir) {
		if (cir.getReturnValue() == null) return; // nothing changed
		Level level = ((LevelChunk) (Object) this).getLevel();
		if (level.isClientSide()) Body.INSTANCE.onBlockChanged(level, pos, state);
	}
}
