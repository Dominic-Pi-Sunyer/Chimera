package dev.chimera.body.mixin;

import dev.chimera.body.Body;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ClientPacketListener.class)
public abstract class ClientPacketListenerMixin {
	/** "/chimera ..." is an order for the local agent: handle it here instead of sending it to the server. */
	@Inject(method = "sendCommand", at = @At("HEAD"), cancellable = true)
	private void chimera$sendCommand(String command, CallbackInfo ci) {
		if (Body.INSTANCE.onCommand(command)) ci.cancel();
	}

	/** Who hit the player: at the end, so only once the packet is handled on the game thread. */
	@Inject(method = "handleDamageEvent", at = @At("TAIL"))
	private void chimera$damage(ClientboundDamageEventPacket packet, CallbackInfo ci) {
		Body.INSTANCE.onDamage(packet);
	}
}
