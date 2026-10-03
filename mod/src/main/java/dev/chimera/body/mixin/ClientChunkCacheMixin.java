package dev.chimera.body.mixin;

import dev.chimera.body.Body;
import net.minecraft.client.multiplayer.ClientChunkCache;
import net.minecraft.network.protocol.game.ClientboundLevelChunkPacketData;
import net.minecraft.world.level.ChunkPos;
import net.minecraft.world.level.chunk.LevelChunk;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(ClientChunkCache.class)
public abstract class ClientChunkCacheMixin {
	@Inject(method = "replaceWithPacketData", at = @At("RETURN"))
	private void chimera$chunkLoaded(int x, int z, ClientboundLevelChunkPacketData data, CallbackInfoReturnable<LevelChunk> cir) {
		Body.INSTANCE.onChunkLoaded(x, z);
	}

	@Inject(method = "drop", at = @At("HEAD"))
	private void chimera$chunkDropped(ChunkPos pos, CallbackInfo ci) {
		Body.INSTANCE.onChunkDropped(pos.x(), pos.z());
	}
}
