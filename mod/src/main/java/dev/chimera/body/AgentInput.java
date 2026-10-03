package dev.chimera.body;

import net.minecraft.client.player.ClientInput;
import net.minecraft.world.entity.player.Input;
import net.minecraft.world.phys.Vec2;

/** Stands in for KeyboardInput while the agent drives: same impulse maths, keys from the brain. */
public final class AgentInput extends ClientInput {
	boolean forward, back, left, right, jump, sneak, sprint;

	@Override
	public void tick() {
		keyPresses = new Input(forward, back, left, right, jump, sneak, sprint);
		moveVector = new Vec2(impulse(left, right), impulse(forward, back)).normalized();
	}

	void release() {
		forward = back = left = right = jump = sneak = sprint = false;
	}

	private static float impulse(boolean pos, boolean neg) {
		return pos == neg ? 0f : pos ? 1f : -1f;
	}
}
