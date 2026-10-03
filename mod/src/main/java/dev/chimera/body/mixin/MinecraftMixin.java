package dev.chimera.body.mixin;

import dev.chimera.body.Body;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

@Mixin(Minecraft.class)
public abstract class MinecraftMixin {
	/** Apply the brain's commands before vanilla ticks the player, so they take effect this tick. */
	@Inject(method = "tick", at = @At("HEAD"))
	private void chimera$preTick(CallbackInfo ci) {
		Body.INSTANCE.preTick((Minecraft) (Object) this);
	}

	/** Report the state after movement. */
	@Inject(method = "tick", at = @At("TAIL"))
	private void chimera$postTick(CallbackInfo ci) {
		Body.INSTANCE.postTick((Minecraft) (Object) this);
	}

	/**
	 * Vanilla calls stopDestroyBlock() every tick the attack key is up, which
	 * would cancel the agent's digging; and holding the selection stick, a held
	 * left click must not start mining the corner block.
	 */
	@Inject(method = "continueAttack", at = @At("HEAD"), cancellable = true)
	private void chimera$continueAttack(boolean attackDown, CallbackInfo ci) {
		if (Body.INSTANCE.isDigging() || Body.INSTANCE.holdingWand((Minecraft) (Object) this)) ci.cancel();
	}

	/** Holding the selection stick, a left click marks the first corner of an area instead of hitting. */
	@Inject(method = "startAttack", at = @At("HEAD"), cancellable = true)
	private void chimera$startAttack(CallbackInfoReturnable<Boolean> cir) {
		if (Body.INSTANCE.wandClick((Minecraft) (Object) this, 1)) cir.setReturnValue(false);
	}

	/** Holding the selection stick, a right click marks the second corner instead of using anything. */
	@Inject(method = "startUseItem", at = @At("HEAD"), cancellable = true)
	private void chimera$startUseItem(CallbackInfo ci) {
		if (Body.INSTANCE.wandClick((Minecraft) (Object) this, 2)) ci.cancel();
	}
}
