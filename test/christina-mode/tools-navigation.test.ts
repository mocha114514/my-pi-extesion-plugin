import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { NavigationReceiptStore } from "../../mpep/christina-mode/navigation-receipts.ts";
import type { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import type { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import {
	decodeNavigationReceipt,
	encodeNavigationCommand,
	NAVIGATION_CAPABILITY,
	NAVIGATION_COMMAND,
	NAVIGATION_PREFIX,
	registerWorkerNavigation,
} from "../../mpep/christina-mode/worker/navigation.ts";
import { WorkerMutationQueue } from "../../mpep/christina-mode/worker/manager-queue.ts";
import { NavigationDispatch } from "../../mpep/christina-mode/worker/navigation-dispatch.ts";
import { parseTreeChannel, readTreeChannel } from "../../mpep/christina-mode/worker/tree-protocol.ts";

const targetId = "entry";
const oldSession = "old-session";
const newSession = "new-session";
const instanceId = "fixture-binding";

async function managerFixture(client: Record<string, unknown>): Promise<ChristinaWorkerManager> {
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	// Exercise the real manager methods without spawning a child or loading a session file.
	return Object.assign(Object.create(ChristinaWorkerManager.prototype), {
		client: { alive: true, ...client },
		workerId: "w3",
		generation: 1,
		generationAbort: new AbortController(),
		activity: { status: "idle", activeTools: new Map() },
		meta: { sessionId: "deliberately-stale-cache" },
		approvals: { size: 0 },
		compaction: { pending: undefined },
		activeRequests: 0,
		mutations: new WorkerMutationQueue(),
		navigationReceipts: new NavigationReceiptStore(),
		hooks: { onStateChange() {} },
	});
}

test("navigation refuses a stale tree or outstanding RPC after preflight without dispatch", async () => {
	const callOrder: string[] = [];
	const worker = await managerFixture({
		sendWithTimeout: async () => { callOrder.push("state"); return { sessionId: newSession }; },
		getCommands: async () => {
			callOrder.push("commands");
			return { commands: [{ name: NAVIGATION_COMMAND, source: "extension", description: NAVIGATION_CAPABILITY }] };
		},
		hasOutstandingRemoteCommands() {
			if (!callOrder.includes("state")) return false;
			callOrder.push("outstanding");
			return true;
		},
		prompt() { assert.fail("navigation must not dispatch"); },
	});
	const stale = await worker.navigate({ targetId, expectedSessionId: oldSession, expectedInstanceId: instanceId });
	assert.equal(stale.outcome, "error");
	assert.match(stale.message ?? "", /session identity changed.*read the current tree again/);
	assert.deepEqual(callOrder, ["commands", "state"]);
	callOrder.length = 0;
	const fenced = await worker.navigate({ targetId, expectedSessionId: newSession, expectedInstanceId: instanceId });
	assert.equal(fenced.outcome, "busy");
	assert.match(fenced.message ?? "", /outstanding RPC commands/);
	assert.deepEqual(callOrder, ["commands", "state", "outstanding"]);
});

test("manager exposes a correlated receipt and expires it on a generation change", async () => {
	const result = { outcome: "noop", targetId, sessionId: newSession, editorText: "historical draft" } as const;
	const internals = (worker: ChristinaWorkerManager) => worker as unknown as {
		client: ChristinaRpcClient;
		handleUIRequest(client: ChristinaRpcClient, message: Record<string, unknown>, respond: () => Promise<boolean>): boolean;
		advanceGeneration(): void;
	};
	const worker = await managerFixture({
		getCommands: async () => ({ commands: [{ name: NAVIGATION_COMMAND, source: "extension", description: NAVIGATION_CAPABILITY }] }),
		sendWithTimeout: async () => ({ sessionId: newSession }),
		hasOutstandingRemoteCommands: () => false,
		async prompt(command: string) {
			const nonce = command.slice(command.indexOf(" ") + 1, command.indexOf(":"));
			const payload = Buffer.from(JSON.stringify(result)).toString("base64url");
			const { client } = internals(worker);
			assert.ok(internals(worker).handleUIRequest(client, {
				method: "notify", message: `${NAVIGATION_PREFIX}${nonce}:${payload}`,
			}, async () => false));
		},
	});
	const receipt = await worker.navigate({ targetId, expectedSessionId: newSession, expectedInstanceId: instanceId });
	assert.ok(receipt.receiptId);
	assert.deepEqual(worker.readNavigationReceipt(receipt.receiptId), result);
	internals(worker).advanceGeneration();
	assert.equal(worker.readNavigationReceipt(receipt.receiptId), undefined);
});

test("a legacy handler with the current command name never receives a v2 request or fences the slot", async () => {
	const worker = await managerFixture({
		getCommands: async () => ({ commands: [{ name: NAVIGATION_COMMAND, source: "extension", description: "legacy" }] }),
		sendWithTimeout: async () => ({ sessionId: newSession }),
		hasOutstandingRemoteCommands: () => false,
		prompt: () => assert.fail("no request may be written without the advertised receipt protocol"),
	});
	for (let i = 0; i < 2; i++) {
		const result = await worker.navigate({ targetId, expectedSessionId: newSession, expectedInstanceId: instanceId });
		assert.equal(result.outcome, "error");
		assert.match(result.message ?? "", /protocol|unavailable/i);
	}
});

test("dispatch pins the expected session and instance without changing the command name", async (t) => {
	let sent: string | undefined;
	const client = { prompt: async (message: string) => { sent = message; } } as unknown as ChristinaRpcClient;
	const op = new NavigationDispatch({ targetId }, newSession, instanceId, () => {}, () => {});
	t.after(() => op.retire());
	const pending = op.dispatch(client);
	assert.ok(sent !== undefined && sent.startsWith(`/${NAVIGATION_COMMAND} ${op.nonce}:`));
	const payload = JSON.parse(Buffer.from(sent.slice(sent.indexOf(":") + 1), "base64url").toString("utf8"));
	assert.deepEqual(payload, { version: 2, expectedSessionId: newSession, expectedInstanceId: instanceId, request: { targetId } });
	const result = { outcome: "noop", targetId, sessionId: newSession } as const;
	assert.ok(op.claim(client, op.nonce, result));
	op.finish(result);
	assert.deepEqual(await pending, result);
});

test("worker refuses legacy, missing, and stale provenance before reading or moving the target", async (t) => {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	type FixtureEvent = (event: unknown, ctx?: ExtensionCommandContext) => void | Promise<void>;
	const events = new Map<string, FixtureEvent>();
	const pi = {
		on(name: string, fn: FixtureEvent) { events.set(name, fn); },
		registerCommand(name: string, command: { handler: typeof handler }) {
			if (name === NAVIGATION_COMMAND) handler = command.handler;
		},
	} as unknown as ExtensionAPI;
	registerWorkerNavigation(pi);
	assert.ok(handler);
	const notices: string[] = [];
	let entryReads = 0;
	let moves = 0;
	let leaf: string | null = "other-leaf";
	let entry: { id: string; parentId: string | null } & (
		{ type: "message"; message: { role: "assistant" | "user"; content?: string } } |
		{ type: "custom_message"; content: string }
	) = { id: targetId, parentId: null, type: "message", message: { role: "assistant" } };
	const ctx = {
		ui: { notify: (message: string) => notices.push(message) },
		sessionManager: {
			getSessionId: () => newSession,
			getLeafId: () => leaf,
			getTree: () => [{ entry, children: [] }],
			getEntry: () => { entryReads++; return entry; },
			buildSessionProjection: () => ({ messages: [] }),
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		navigateTree: async (id: string) => {
			moves++;
			const oldLeafId = leaf;
			const restoresDraft = entry.type === "custom_message" || entry.message.role === "user";
			await events.get("session_before_tree")!({ preparation: { targetId: id, oldLeafId } }, ctx);
			leaf = restoresDraft ? entry.parentId : id;
			await events.get("session_tree")!({ oldLeafId, newLeafId: leaf }, ctx);
			return { cancelled: false };
		},
	} as unknown as ExtensionCommandContext;
	const shutdown = () => { events.get("session_shutdown")!(undefined); };
	t.after(shutdown);
	const start = async () => {
		await events.get("session_start")!(undefined, ctx);
		const capability = parseTreeChannel(notices.pop()!);
		assert.ok(capability);
		const tree = await readTreeChannel(capability);
		assert.ok(tree.instanceId);
		assert.notEqual(tree.instanceId, capability.token);
		return tree.instanceId;
	};
	const run = async (sessionId: string, provenance: string) => {
		await handler!(encodeNavigationCommand("nonce", { targetId }, sessionId, provenance).split(" ")[1]!, ctx);
		return decodeNavigationReceipt(notices.pop()!)?.result;
	};
	const first = await start();
	for (const version of [1, 2]) {
		const unbound = Buffer.from(JSON.stringify({ version, expectedSessionId: newSession, request: { targetId } })).toString("base64url");
		await handler(`nonce:${unbound}`, ctx);
		const refusal = decodeNavigationReceipt(notices.pop()!);
		assert.equal(refusal?.nonce, "nonce");
		assert.equal(refusal.result.outcome, "error");
		assert.match(refusal.result.message ?? "", /No navigation was performed/);
	}
	const staleSession = await run(oldSession, first);
	assert.equal(staleSession?.sessionId, oldSession);
	assert.match(staleSession.message ?? "", /session identity changed/);
	shutdown();
	assert.match((await run(newSession, first))?.message ?? "", /tree instance changed/);
	const current = await start();
	assert.notEqual(current, first);
	const staleInstance = await run(newSession, first);
	assert.equal(staleInstance?.outcome, "error");
	assert.equal(staleInstance.sessionId, newSession);
	assert.match(staleInstance.message ?? "", /tree instance changed/);
	assert.equal(entryReads, 0);
	assert.equal(moves, 0);
	assert.equal((await run(newSession, current))?.outcome, "navigated");
	assert.equal(entryReads, 1);
	assert.equal(moves, 1);

	await t.test("selected assistant leaf is a genuine no-op", async () => {
		const receipt = await run(newSession, current);
		assert.equal(receipt?.outcome, "noop");
		assert.equal(receipt.newLeafId, targetId);
		assert.equal(receipt.editorText, undefined);
		assert.equal(moves, 1);
	});
	await t.test("selected user leaf branches to its parent and returns the draft", async () => {
		entry = { id: targetId, parentId: "parent", type: "message", message: { role: "user", content: "user draft" } };
		const receipt = await run(newSession, current);
		assert.equal(receipt?.outcome, "navigated");
		assert.equal(receipt.oldLeafId, targetId);
		assert.equal(receipt.newLeafId, "parent");
		assert.equal(receipt.editorText, "user draft");
		assert.equal(moves, 2);
	});
	await t.test("selected root custom leaf resets the leaf and returns the draft", async () => {
		leaf = targetId;
		entry = { id: targetId, parentId: null, type: "custom_message", content: "custom draft" };
		const receipt = await run(newSession, current);
		assert.equal(receipt?.outcome, "navigated");
		assert.equal(receipt.oldLeafId, targetId);
		assert.equal(receipt.newLeafId, null);
		assert.equal(receipt.editorText, "custom draft");
		assert.equal(moves, 3);
	});
});

test("an abort acknowledgement or timeout during navigation does not prove cancellation", async () => {
	for (const timeout of [false, true]) {
		const worker = await managerFixture({
			abort: async () => { if (timeout) throw new Error("RPC timed out"); },
		});
		Reflect.set(worker, "navigation", { phase: "pending" });
		const text = await worker.control("abort");
		assert.match(text, timeout ? /Timed out waiting for abort acknowledgement/ : /Abort acknowledged/);
		assert.match(text, /best effort during tree navigation.*does not confirm the branch change was cancelled/);
		assert.match(text, /workerId: "w3"/);
	}
});
