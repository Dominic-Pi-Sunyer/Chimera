package dev.chimera.body;

import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ConcurrentLinkedQueue;
import java.util.concurrent.LinkedBlockingQueue;

/**
 * Loopback-only JSON-lines socket to the brain. Exactly one brain is attached
 * at a time (the newest wins). Its first line must be
 * {"op":"hello","token":...} carrying the token from the mod's config folder,
 * so other processes on the machine cannot drive the player.
 *
 * Reading and writing happen on daemon threads; the client thread only
 * touches the two queues.
 */
final class Link {
	private final int port;
	private final byte[] token;
	final ConcurrentLinkedQueue<JsonObject> inbox = new ConcurrentLinkedQueue<>();
	private final LinkedBlockingQueue<String> outbox = new LinkedBlockingQueue<>();
	private volatile Socket client;
	private volatile boolean authed;
	private volatile boolean fresh;

	Link(int port, String token) {
		this.port = port;
		this.token = token.getBytes(StandardCharsets.UTF_8);
	}

	void start() {
		daemon("chimera-link", this::acceptLoop);
		daemon("chimera-link-out", this::writeLoop);
	}

	boolean connected() {
		return authed;
	}

	/** True once after a brain authenticates: time to send hello and the full world. */
	boolean takeFresh() {
		if (!fresh) return false;
		fresh = false;
		return true;
	}

	void send(JsonObject msg) {
		if (authed) outbox.offer(msg.toString());
	}

	private void acceptLoop() {
		try (ServerSocket server = new ServerSocket(port, 4, InetAddress.getLoopbackAddress())) {
			Body.LOG.info("[chimera] waiting for the brain on 127.0.0.1:{}", port);
			while (true) {
				Socket s = server.accept();
				s.setTcpNoDelay(true);
				daemon("chimera-link-in", () -> readLoop(s));
			}
		} catch (IOException e) {
			Body.LOG.error("[chimera] link stopped: {}", e.toString());
		}
	}

	private void readLoop(Socket s) {
		boolean attached = false;
		try (BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8))) {
			s.setSoTimeout(5000);
			String first = in.readLine();
			if (first == null) return;
			JsonObject hello = JsonParser.parseString(first).getAsJsonObject();
			byte[] given = hello.has("token") ? hello.get("token").getAsString().getBytes(StandardCharsets.UTF_8) : new byte[0];
			if (!hello.has("op") || !"hello".equals(hello.get("op").getAsString()) || !MessageDigest.isEqual(given, token)) {
				Body.LOG.warn("[chimera] rejected a connection with a bad token");
				return;
			}
			s.setSoTimeout(0);
			Socket old = client;
			outbox.clear();
			client = s;
			attached = true;
			if (old != null) old.close();
			authed = true;
			fresh = true;
			inbox.add(Body.op("_connected"));
			String line;
			while ((line = in.readLine()) != null) {
				if (line.isBlank()) continue;
				try {
					inbox.add(JsonParser.parseString(line).getAsJsonObject());
				} catch (RuntimeException e) {
					Body.LOG.warn("[chimera] bad message: {}", e.getMessage());
				}
			}
		} catch (IOException | RuntimeException e) {
			// disconnected or garbage: fall through
		} finally {
			if (attached && client == s) {
				authed = false;
				client = null;
				inbox.add(Body.op("_disconnected"));
			}
			try {
				s.close();
			} catch (IOException ignored) {
			}
		}
	}

	private void writeLoop() {
		StringBuilder sb = new StringBuilder();
		while (true) {
			try {
				String msg = outbox.take();
				Socket s = client;
				if (s == null || !authed) continue;
				sb.setLength(0);
				sb.append(msg).append('\n');
				String more;
				while (sb.length() < (1 << 20) && (more = outbox.poll()) != null) sb.append(more).append('\n');
				OutputStream out = s.getOutputStream();
				out.write(sb.toString().getBytes(StandardCharsets.UTF_8));
				out.flush();
			} catch (InterruptedException e) {
				return;
			} catch (IOException e) {
				// the reader notices the disconnect
			}
		}
	}

	private static void daemon(String name, Runnable r) {
		Thread t = new Thread(r, name);
		t.setDaemon(true);
		t.start();
	}
}
