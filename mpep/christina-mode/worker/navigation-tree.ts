import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ChristinaRpcClient } from "../rpc-client.ts";
import { openTreeChannel, TREE_CHANNEL_PREFIX, type VerifiedTree } from "./tree-protocol.ts";

export type { VerifiedTree } from "./tree-protocol.ts";

export function registerWorkerTreeChannel(pi: ExtensionAPI): () => string | undefined {
	let active: { instanceId: string; channel: Awaited<ReturnType<typeof openTreeChannel>> } | undefined;
	let epoch = 0;
	const close = () => {
		epoch++;
		const previous = active;
		active = undefined;
		previous?.channel.close();
	};
	pi.on("session_shutdown", close);
	pi.on("session_start", async (_event, ctx) => {
		close();
		const started = epoch;
		// This public identifier rotates even when a reload reopens the same archive.
		// It is independent of the private capability that authenticates the channel.
		const instanceId = randomUUID();
		try {
			const channel = await openTreeChannel(() => {
				if (active?.instanceId !== instanceId) throw new Error("Worker tree binding is no longer active.");
				// Resolve identity, leaf and tree in the same synchronous observation.
				const session = ctx.sessionManager;
				return { instanceId, sessionId: session.getSessionId(), leafId: session.getLeafId(), tree: session.getTree() };
			});
			if (started !== epoch) { channel.close(); return; }
			active = { instanceId, channel };
			ctx.ui.notify(`${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`, "info");
		} catch {
			// Without the channel there is no attested instance and no navigation.
			if (started === epoch) close();
		}
	});
	return () => active?.instanceId;
}

export function fetchVerifiedTree(client: Pick<ChristinaRpcClient, "getVerifiedTree">, signal?: AbortSignal): Promise<VerifiedTree> {
	return client.getVerifiedTree(signal);
}
