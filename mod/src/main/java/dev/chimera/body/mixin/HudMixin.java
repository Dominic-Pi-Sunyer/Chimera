package dev.chimera.body.mixin;

import dev.chimera.body.Body;
import net.minecraft.client.DeltaTracker;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.Hud;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Hud.class)
public abstract class HudMixin {
	/** The agent's status panel goes on top of the vanilla HUD. */
	@Inject(method = "extractRenderState", at = @At("TAIL"))
	private void chimera$drawStatus(GuiGraphicsExtractor graphics, DeltaTracker delta, CallbackInfo ci) {
		Body.INSTANCE.drawHud(graphics);
	}
}
