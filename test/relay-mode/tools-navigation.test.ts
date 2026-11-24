import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import {
	decodeNavigationReceipt,
	encodeNavigationCommand,
	NAVIGATION_COMMAND,
	registerWorkerNavigation,
} from "../../mpep/relay-mode/worker/navigation.ts";
import { WorkerMutationQueue } from "../../mpep/relay-mode/worker/manager-queue.ts";

const targetId = "entry";
const oldSession = "old-session";
const newSession = "new-session";

async function managerFixture(client: Record<string, unknown>): Promise<RelayWorkerManager> {
	const { RelayWorkerManager } = await import("../../mpep/relay-mode/worker/manager.ts");
	// Exercise the real manager methods without spawning a child or loading a session file.
	return Object.assign(Object.create(RelayWorkerManager.prototype), {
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
		hooks: { onStateChange() {} },
	});
}

test("navigation refuses a stale tree or outstanding RPC after preflight without dispatch", async () => {
	const callOrder: string[] = [];
	const worker = await managerFixture({
		sendWithTimeout: async () => { callOrder.push("state"); return { sessionId: newSession }; },
		getCommands: async () => {
			callOrder.push("commands");
			return { commands: [{ name: NAVIGATION_COMMAND, source: "extension" }] };
		},
		hasOutstandingRemoteCommands() {
			if (!callOrder.includes("state")) return false;
			callOrder.push("outstanding");
			return true;
		},
		prompt() { assert.fail("navigation must not dispatch"); },
	});
	const stale = await worker.navigate({ targetId, expectedSessionId: oldSession });
	assert.equal(stale.outcome, "error");
	assert.match(stale.message ?? "", /session identity changed.*read the current tree again/);
	assert.deepEqual(callOrder, ["commands", "state"]);
	callOrder.length = 0;
	const fenced = await worker.navigate({ targetId, expectedSessionId: newSession });
	assert.equal(fenced.outcome, "busy");
	assert.match(fenced.message ?? "", /outstanding RPC commands/);
	assert.deepEqual(callOrder, ["commands", "state", "outstanding"]);
});

test("the worker helper independently rejects missing or stale expected session identity", async () => {
	let handler: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
	const pi = {
		on() {},
		registerCommand(name: string, command: { handler: typeof handler }) {
			if (name === NAVIGATION_COMMAND) handler = command.handler;
		}
	} as unknown as ExtensionAPI;
	registerWorkerNavigation(pi);
	assert.ok(handler);
	const notices: string[] = [];
	let entryReads = 0;
	const ctx = {
		ui: { notify: (message: string) => notices.push(message) },
		sessionManager: {
			getSessionId: () => newSession,
			getLeafId: () => targetId,
			getEntry: () => { entryReads++; return { id: targetId }; },
		},
		isIdle: () => true,
		hasPendingMessages: () => false,
		navigateTree: () => assert.fail("unexpected branch change"),
	} as unknown as ExtensionCommandContext;
	const run = (expected: string) => handler!(encodeNavigationCommand("nonce", { targetId }, expected).split(" ")[1]!, ctx);
	const unbound = Buffer.from(JSON.stringify({ version: 1, request: { targetId } })).toString("base64url");
	await handler(`nonce:${unbound}`, ctx);
	assert.match(notices.pop()!, /Invalid relay navigation command/);
	await run(oldSession);
	const stale = decodeNavigationReceipt(notices.pop()!)?.result;
	assert.equal(stale?.outcome, "error");
	assert.equal(stale?.sessionId, oldSession);
	assert.match(stale?.message ?? "", /No navigation was performed/);
	assert.equal(entryReads, 0);
	await run(newSession);
	assert.equal(decodeNavigationReceipt(notices.pop()!)?.result.outcome, "noop");
	assert.equal(entryReads, 1);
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
