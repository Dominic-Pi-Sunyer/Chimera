package dev.chimera.body;

import net.fabricmc.api.ClientModInitializer;

public final class ChimeraClient implements ClientModInitializer {
	@Override
	public void onInitializeClient() {
		Body.INSTANCE.init();
	}
}
