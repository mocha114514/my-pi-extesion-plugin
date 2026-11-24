import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RelayRpcClient } from "../rpc-client.ts";
import { openTreeChannel, TREE_CHANNEL_PREFIX, type VerifiedTree } from "./tree-protocol.ts";

export type { VerifiedTree } from "./tree-protocol.ts";

export function registerWorkerTreeChannel(pi: ExtensionAPI): void {
	let channel: Awaited<ReturnType<typeof openTreeChannel>> | undefined;
	let epoch = 0;
	const close = () => {
		epoch++;
		channel?.close();
		channel = undefined;
	};
	pi.on("session_shutdown", close);
	pi.on("session_start", async (_event, ctx) => {
		close();
		const started = epoch;
		try {
			const next = await openTreeChannel(() => {
				// Resolve the live manager once and observe identity, leaf and tree in the
				// same synchronous operation. Even byte-identical forks have different IDs.
				const session = ctx.sessionManager;
				return { sessionId: session.getSessionId(), leafId: session.getLeafId(), tree: session.getTree() };
			});
			if (started !== epoch) { next.close(); return; }
			channel = next;
			ctx.ui.notify(`${TREE_CHANNEL_PREFIX}${channel.port}:${channel.token}`, "info");
		} catch {
			// A worker without this channel can still do ordinary work. A read fails
			// closed; there is deliberately no prompt or unproven native-tree fallback.
			if (started === epoch) close();
		}
	});
}

export function fetchVerifiedTree(client: Pick<RelayRpcClient, "getVerifiedTree">, signal?: AbortSignal): Promise<VerifiedTree> {
	return client.getVerifiedTree(signal);
}
