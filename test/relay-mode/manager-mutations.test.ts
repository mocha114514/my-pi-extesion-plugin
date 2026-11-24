import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { RelayRpcClient, type RpcEvent, type RpcUIResponder } from "../../mpep/relay-mode/rpc-client.ts";
import type { WorkerActivity } from "../../mpep/relay-mode/worker/manager-activity.ts";
import { COMPACT_COMMAND, type WorkerCompaction } from "../../mpep/relay-mode/worker/manager-compact.ts";
import { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import { NAVIGATION_COMMAND } from "../../mpep/relay-mode/worker/navigation.ts";
import { MAX_SETTLE_RETRIES, RELAY_COMPACT_PREFIX, SETTLE_CONFIRM_MS } from "../../mpep/relay-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

function managed(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "relay-manager-mutation-"));
	const notices: string[] = [];
	const worker = new RelayWorkerManager("manager-mutation", "manager-mutation", dir, dir, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 0, relayPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", undefined, true, { onWakeup: message => notices.push(message), onStateChange() {} });
	const state = worker as unknown as {
		client: RelayRpcClient;
		activity: WorkerActivity;
		compaction: WorkerCompaction;
		status: string;
		startupPromise?: Promise<void>;
		spawnProcess(...args: unknown[]): Promise<boolean>;
		handleRpcEvent(client: RelayRpcClient, event: RpcEvent): void;
		handleUIRequest(client: RelayRpcClient, event: Record<string, unknown>, respond: RpcUIResponder): boolean;
		refreshStateFromRpc(): Promise<void>;
	};
	const client = new RelayRpcClient(dir, []);
	const requests: Record<string, unknown>[] = [];
	const wire = client as unknown as {
		proc: unknown;
		handleData(text: string): void;
		handleClose(code: number | null): void;
	};
	wire.proc = {
		exitCode: null, signalCode: null,
		stdin: { writable: true, write: (line: string) => { requests.push(JSON.parse(line)); } },
	};
	state.client = client;
	state.status = "idle";
	state.refreshStateFromRpc = async () => undefined;
	client.alive = true;
	client.onEvent(event => state.handleRpcEvent(client, event));
	client.onUIRequest((event, respond) => state.handleUIRequest(client, event, respond));
	const inject = (value: unknown) => wire.handleData(JSON.stringify(value) + "\n");
	const reply = (index: number, data: unknown, error?: string) => inject({
		type: "response", id: requests[index]?.id, command: requests[index]?.type, data, success: error === undefined, error,
	});
	t.after(() => {
		state.activity.clearTimers();
		wire.handleClose(null);
		rmSync(dir, { recursive: true, force: true });
	});
	return { worker, state, notices, requests, inject, reply };
}

const available = (name: string) => ({ commands: [{ name, source: "extension" }] });

test("cancellation removes a queued send without waiting for an unacknowledged prompt", async t => {
	const f = managed(t);
	const first = f.worker.sendInstruction("first", "prompt");
	await tick();
	const cancellation = new AbortController();
	const queued = f.worker.sendInstruction("cancel this", "prompt", cancellation.signal);
	cancellation.abort();
	await assert.rejects(queued, /abort/i);
	assert.equal(f.requests.length, 1);
	f.reply(0, { disposition: "started" });
	await first;
	await tick();
	assert.equal(f.requests.length, 1, "the cancelled item must not run once the queue advances");
});

test("navigation preflight cancels promptly without dispatching or retaining its mutation reservation", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const sessionId = f.worker.getSnapshot().sessionId;
	const pending = f.worker.navigate({
		targetId: "entry", expectedSessionId: sessionId, expectedInstanceId: "fixture-writer",
	}, cancellation.signal);
	await tick();
	assert.deepEqual(f.requests.map(request => request.type), ["get_commands", "get_state"]);
	cancellation.abort();
	assert.equal((await pending).outcome, "cancelled");
	assert.equal(f.worker.getSnapshot().navigation, undefined);
	f.reply(0, available(NAVIGATION_COMMAND));
	f.reply(1, { sessionId });
	await tick();
	assert.equal(f.requests.length, 2);
});

test("a cancelled compact fences mutations until both its ACK and correlated receipt arrive", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const compact = f.worker.control("compact", cancellation.signal);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	assert.equal(f.requests[1]?.type, "prompt");
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	cancellation.abort();
	await assert.rejects(compact, /outcome is unknown.*Do not retry/);
	assert.equal(f.state.compaction.snapshot().pending, true);
	await assert.rejects(f.worker.control("compact"), /outcome is unknown/);
	f.reply(1, {});
	await assert.rejects(f.worker.sendInstruction("must not write", "prompt"), /not reached a confirmed terminal response/);
	assert.equal((await f.worker.navigate({
		targetId: "entry", expectedSessionId: f.worker.getSnapshot().sessionId, expectedInstanceId: "fixture-writer",
	})).outcome, "busy");
	f.inject({ type: "extension_ui_request", id: "compact-done", method: "notify", message: `${RELAY_COMPACT_PREFIX}${nonce}:ok` });
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "ok" });
	const sent = f.worker.sendInstruction("allowed after proof", "prompt");
	await tick();
	assert.equal(f.requests[2]?.message, "allowed after proof");
	f.reply(2, { disposition: "started" });
	await sent;
});

test("compaction waits for the matching receipt and reports unknown on confirmed retirement", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const pending = f.state.compaction.dispatch(f.state.client, unknown);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, {});
	await tick();
	f.state.compaction.notify(f.state.client, `${RELAY_COMPACT_PREFIX}wrong:ok`);
	assert.equal(f.state.compaction.snapshot().pending, true);
	f.state.compaction.notify(f.state.client, `${RELAY_COMPACT_PREFIX}${nonce}:busy`);
	assert.equal(await pending, "busy");
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "busy" });

	const cancellation = new AbortController();
	const retired = assert.rejects(f.state.compaction.dispatch(f.state.client, unknown, cancellation.signal), /unknown compaction/);
	const secondNonce = String(f.requests[1]?.message).split(" ")[1];
	f.state.compaction.notify(f.state.client, `${RELAY_COMPACT_PREFIX}${secondNonce}:ok`);
	cancellation.abort();
	await retired;
	assert.equal(f.state.compaction.snapshot().pending, true, "a receipt without its ACK is not terminal");
	f.state.compaction.retire(); // The manager calls this only after confirming the writer has stopped.
	assert.equal(f.state.compaction.snapshot().pending, false);
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
	f.reply(1, {});
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
});

test("compaction preserves correlated outcomes when local cancellation races the evidence", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const first = new AbortController();
	const committed = f.state.compaction.dispatch(f.state.client, unknown, first.signal);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, {});
	first.abort();
	f.state.compaction.notify(f.state.client, `${RELAY_COMPACT_PREFIX}${nonce}:ok`);
	assert.equal(await committed, "ok");

	const second = new AbortController();
	const rejected = assert.rejects(f.state.compaction.dispatch(f.state.client, unknown, second.signal), /unknown compaction/);
	second.abort();
	await rejected;
	assert.equal(f.state.compaction.pending, true);
	f.reply(1, undefined, "late refusal");
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "err:late refusal" });
	assert.equal(f.requests.length, 2, "neither local cancellation replays the command");
});

test("heartbeat still probes an unconfirmed prompt after the local waiter is gone", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const rejected = assert.rejects(f.worker.sendInstruction("might be running", "prompt", cancellation.signal), /delivery is unknown/);
	await tick();
	cancellation.abort();
	await rejected;
	const activity = f.state.activity as unknown as { checkHeartbeat(): Promise<void>; lastProbeAt: number };
	const probe = activity.checkHeartbeat();
	assert.deepEqual(f.requests.map(request => request.type), ["prompt", "get_state"]);
	activity.lastProbeAt = 0;
	await activity.checkHeartbeat();
	assert.equal(f.requests.length, 2, "one health probe may be in flight");
	f.reply(1, { isStreaming: false });
	await probe;
	assert.equal(f.state.client.hasUnconfirmedPrompt(), true);
	f.reply(0, { disposition: "started" });
	await activity.checkHeartbeat();
	assert.equal(f.requests.length, 2, "an idle worker no longer needs probes after the ACK");
});

test("settlement recovers once an exhausted confirmation observes an idle heartbeat", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const activity = f.state.activity as unknown as { checkHeartbeat(): Promise<void>; lastProbeAt: number };
	f.inject({ type: "agent_start" });
	f.inject({ type: "agent_end", messages: [] });
	f.inject({ type: "agent_settled" });
	for (let i = 0; i <= MAX_SETTLE_RETRIES; i++) {
		t.mock.timers.tick(i === 0 ? SETTLE_CONFIRM_MS : 500);
		assert.equal(f.requests.at(-1)?.type, "get_state");
		f.reply(i, { pendingMessageCount: 1 });
		await tick();
	}
	const settledProbes = f.requests.length;
	t.mock.timers.tick(5_000);
	assert.equal(f.requests.length, settledProbes);
	assert.equal(f.state.status, "running");
	assert.equal(f.notices.length, 0);

	const stillBusy = activity.checkHeartbeat();
	f.reply(settledProbes, { isRetrying: true });
	await stillBusy;
	t.mock.timers.tick(500);
	assert.equal(f.requests.length, settledProbes + 1, "busy heartbeats do not restart the retry burst");

	activity.lastProbeAt = 0;
	const recovered = activity.checkHeartbeat();
	f.reply(settledProbes + 1, { pendingMessageCount: 0 });
	await recovered;
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(settledProbes + 2, { pendingMessageCount: 0 });
	await tick();
	assert.equal(f.state.status, "idle");
	assert.equal(f.notices.length, 1);
	assert.match(f.notices[0]!, /worker finished/i);
});

test("out-of-order session stats cannot replace a newer sample", async t => {
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, { isStreaming: false });
	await tick();
	assert.equal(f.requests[1]?.type, "get_session_stats");
	const second = activity.refreshStateFromRpc(client);
	f.reply(2, { isStreaming: false });
	await tick();
	assert.equal(f.requests[3]?.type, "get_session_stats");
	f.reply(3, { assistantMessages: 8, contextUsage: { tokens: 42 } });
	await second;
	f.reply(1, { assistantMessages: 1, contextUsage: { tokens: 2 } });
	await first;
	assert.equal(activity.turns, 8);
	assert.equal(activity.contextTokens, 42);
	assert.equal(activity.pendingStatsHydration, false);
});

test("an identity-only refresh leaves invalidated idle stats eligible for a coalesced retry", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, { isStreaming: false });
	await tick();
	const identity = activity.refreshStateFromRpc(client, { includeStats: false });
	f.reply(2, { isStreaming: false });
	await identity;
	f.reply(1, { assistantMessages: 1 });
	await first;
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_session_stats", "get_state"]);
	assert.equal(activity.turns, 0);
	assert.equal(activity.pendingStatsHydration, true);

	t.mock.timers.tick(250);
	f.reply(3, { isStreaming: false });
	await tick();
	f.reply(4, { assistantMessages: 5 });
	await tick();
	assert.deepEqual(f.requests.slice(3).map(request => request.type), ["get_state", "get_session_stats"]);
	assert.equal(activity.turns, 5);
	assert.equal(activity.pendingStatsHydration, false);
});

test("stats hydration limits background retries and can resume on a fresh observation", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const { activity, client } = f.state;
	const first = activity.refreshStateFromRpc(client);
	f.reply(0, undefined, "stats state unavailable");
	await first;
	const retryDelays = [250, 500, 1_000, 2_000, 4_000, 5_000];
	for (const [index, delay] of retryDelays.entries()) {
		t.mock.timers.tick(delay);
		assert.equal(f.requests[index + 1]?.type, "get_state");
		f.reply(index + 1, { isRetrying: true });
		await tick();
	}
	t.mock.timers.tick(60_000);
	assert.equal(f.requests.length, 1 + retryDelays.length);
	assert.equal(activity.pendingStatsHydration, true);

	const index = f.requests.length;
	const recovered = activity.refreshStateFromRpc(client);
	f.reply(index, { isStreaming: false });
	await tick();
	assert.equal(f.requests[index + 1]?.type, "get_session_stats");
	f.reply(index + 1, { assistantMessages: 4 });
	await recovered;
	assert.equal(activity.pendingStatsHydration, false);
	assert.equal(activity.turns, 4);
});

test("compaction uses a single state sample and refuses to override newer activity", async t => {
	const f = managed(t);
	const { activity } = f.state;
	f.inject({ type: "compaction_start" });
	f.inject({ type: "compaction_end" });
	f.reply(0, { isStreaming: false, isCompacting: false });
	await tick();
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_session_stats"]);
	assert.equal(f.state.status, "idle");
	f.reply(1, { assistantMessages: 3 });
	await tick();
	assert.equal(activity.turns, 3);

	f.inject({ type: "auto_compaction_start" });
	f.inject({ type: "auto_compaction_end" });
	f.inject({ type: "agent_start" });
	f.inject({ type: "auto_retry_start", attempt: 1 });
	f.reply(2, { isStreaming: true });
	await tick();
	assert.equal(f.requests.length, 3);
	assert.equal(f.state.status, "retrying");
	assert.equal(activity.pendingStatsHydration, true);
});

test("compaction status waits for Pi to clear its transient compacting flag", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	f.inject({ type: "compaction_start" });
	f.inject({ type: "compaction_end" });
	f.reply(0, { isCompacting: true });
	await tick();
	assert.equal(f.state.status, "compacting");
	assert.equal(f.requests.length, 1, "stats are not safe while Pi still reports compaction");
	t.mock.timers.tick(500);
	f.reply(1, { isCompacting: false });
	await tick();
	assert.equal(f.state.status, "idle");
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_state", "get_session_stats"]);
	f.reply(2, { assistantMessages: 0 });
	await tick();
});

test("a late rejected prompt emits one recovery notice without resending", async t => {
	const f = managed(t);
	const cancellation = new AbortController();
	const prompt = f.worker.sendInstruction("do not replay", "prompt", cancellation.signal);
	await tick();
	cancellation.abort();
	await assert.rejects(prompt, /delivery is unknown/);
	f.reply(0, undefined, "synthetic rejection");
	f.reply(0, undefined, "duplicate rejection");
	assert.equal(f.requests.length, 1);
	assert.equal(f.notices.length, 1);
	assert.match(f.notices[0]!, /late prompt rejection.*synthetic rejection/);
});

test("restart cancellation before commit skips work; after commit it reports the actual result", async t => {
	const f = managed(t);
	let releasePrior!: () => void;
	f.state.startupPromise = new Promise(resolve => { releasePrior = resolve; });
	let finish!: (ready: boolean) => void;
	let starts = 0;
	f.state.spawnProcess = async () => {
		starts++;
		return new Promise(resolve => { finish = resolve; });
	};
	const before = new AbortController();
	const cancelled = f.worker.control("restart", before.signal);
	before.abort();
	await assert.rejects(cancelled, /abort/i);
	releasePrior();
	await tick();
	assert.equal(starts, 0);

	const after = new AbortController();
	const committed = f.worker.control("restart", after.signal);
	await tick();
	assert.equal(starts, 1);
	after.abort();
	finish(false);
	await assert.rejects(committed, /restart could be confirmed/);
});

test("overlapping run events cannot clear waiting while the approval broker holds the request", async t => {
	const f = managed(t);
	let complete!: (written: boolean) => void;
	assert.equal(f.state.handleUIRequest(f.state.client, {
		method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({
			toolCallId: "approval", toolName: "fixture", cwd: f.worker.dir,
			command: "fixture", reasons: ["fixture"], arguments: {},
		}),
	}, () => new Promise(resolve => { complete = resolve; })), true);
	const requestId = f.worker.listApprovals()[0]!.requestId;
	const deciding = f.worker.decideApproval(requestId, "deny", "fixture");
	f.inject({ type: "auto_retry_start", attempt: 1 });
	assert.equal(f.worker.getSnapshot().status, "waiting_approval");
	complete(true);
	await deciding;
});

test("loading a new MCP observer module does not wrap native spawn again", async () => {
	const source = new URL("../../mpep/relay-mode/worker/release-mcp.ts", import.meta.url);
	const first = await import(source.href);
	first.installMcpOwnership(process.cwd());
	const installed = ChildProcess.prototype as ChildProcess & { spawn: unknown };
	const wrapper = installed.spawn;
	source.searchParams.set("reload", "second-module");
	const second = await import(source.href);
	assert.notEqual(first, second);
	assert.equal(second.installMcpOwnership(process.cwd())(process.pid), false);
	assert.equal(installed.spawn, wrapper);
});
