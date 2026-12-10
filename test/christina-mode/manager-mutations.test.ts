import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
	attachWorkerId,
	type ChristinaNoticeEvent,
	type ChristinaWorkerEventPayload,
} from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRpcClient, type RpcEvent, type RpcUIResponder } from "../../mpep/christina-mode/rpc-client.ts";
import { workerDir } from "../../mpep/christina-mode/paths.ts";
import { WORKER_SLOT_FILE } from "../../mpep/christina-mode/worker-name.ts";
import { FleetSession } from "../../mpep/christina-mode/fleet-session.ts";
import { ChristinaUnreadEvents } from "../../mpep/christina-mode/unread-events.ts";
import type { WorkerActivity } from "../../mpep/christina-mode/worker/manager-activity.ts";
import { COMPACT_COMMAND, type WorkerCompaction } from "../../mpep/christina-mode/worker/manager-compact.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { NAVIGATION_CAPABILITY, NAVIGATION_COMMAND, NAVIGATION_PREFIX } from "../../mpep/christina-mode/worker/navigation.ts";
import { TASK_BOUNDARY_PREFIX } from "../../mpep/christina-mode/worker/task-boundaries.ts";
import { MAX_SETTLE_RETRIES, CHRISTINA_COMPACT_PREFIX, SETTLE_CONFIRM_MS, type ChristinaWorkerHooks } from "../../mpep/christina-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

function managed(t: TestContext, hooks?: ChristinaWorkerHooks, storageKey = "manager-mutation") {
	const dir = mkdtempSync(join(tmpdir(), "christina-manager-mutation-"));
	const isolateAgentDir = storageKey === "manager-mutation";
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	if (isolateAgentDir) process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	const notices: ChristinaWorkerEventPayload[] = [];
	const worker = new ChristinaWorkerManager("manager-mutation", storageKey, dir, dir, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", undefined, true, hooks ?? { onWakeup: event => notices.push(event), onStateChange() {} });
	const state = worker as unknown as {
		client: ChristinaRpcClient;
		activity: WorkerActivity;
		compaction: WorkerCompaction;
		status: string;
		startupPromise?: Promise<void>;
		spawnProcess(...args: unknown[]): Promise<boolean>;
		acquireOwnership(): { ok: boolean };
		dirLock: { releaseOwnership(): boolean };
		detachListeners: Array<() => void>;
		handleRpcEvent(client: ChristinaRpcClient, event: RpcEvent): void;
		handleRpcExit(client: ChristinaRpcClient, code: number | null): void;
		handleUIRequest(client: ChristinaRpcClient, event: Record<string, unknown>, respond: RpcUIResponder): boolean;
	};
	const client = new ChristinaRpcClient(dir, []);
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
	client.alive = true;
	state.detachListeners.push(
		client.onEvent(event => state.handleRpcEvent(client, event)),
		client.onExit(code => state.handleRpcExit(client, code)),
		client.onUIRequest((event, respond) => state.handleUIRequest(client, event, respond)),
	);
	const inject = (value: unknown) => wire.handleData(JSON.stringify(value) + "\n");
	const reply = (index: number, data: unknown, error?: string) => inject({
		type: "response", id: requests[index]?.id, command: requests[index]?.type, data, success: error === undefined, error,
	});
	t.after(() => {
		state.activity.clearTimers();
		for (const detach of state.detachListeners) detach();
		wire.handleClose(null);
		state.dirLock.releaseOwnership();
		if (isolateAgentDir) {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		}
		rmSync(dir, { recursive: true, force: true });
	});
	return { worker, state, notices, requests, inject, reply, disconnect: () => wire.handleClose(null) };
}

const available = (name: string) => ({ commands: [{ name, source: "extension",
	description: name === NAVIGATION_COMMAND ? NAVIGATION_CAPABILITY : undefined }] });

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
	f.reply(1, { disposition: "handled" });
	await assert.rejects(f.worker.sendInstruction("must not write", "prompt"), /not reached a confirmed terminal response/);
	assert.equal((await f.worker.navigate({
		targetId: "entry", expectedSessionId: f.worker.getSnapshot().sessionId, expectedInstanceId: "fixture-writer",
	})).outcome, "busy");
	f.inject({ type: "extension_ui_request", id: "compact-done", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "ok" });
	const sent = f.worker.sendInstruction("allowed after proof", "prompt");
	await tick();
	assert.equal(f.requests[2]?.type, "get_state", "a late successful disposition independently schedules a stats read");
	assert.equal(f.requests[3]?.message, "allowed after proof");
	f.reply(3, { disposition: "started" });
	f.reply(2, { isStreaming: true });
	await sent;
});

test("compaction waits for the matching receipt and reports unknown on confirmed retirement", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const pending = f.state.compaction.dispatch(f.state.client, unknown);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, { disposition: "handled" });
	await tick();
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}wrong:ok`);
	assert.equal(f.state.compaction.snapshot().pending, true);
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${nonce}:busy`);
	assert.equal(await pending, "busy");
	assert.deepEqual(f.state.compaction.snapshot(), { pending: false, lastOutcome: "busy" });

	const cancellation = new AbortController();
	const retired = assert.rejects(f.state.compaction.dispatch(f.state.client, unknown, cancellation.signal), /unknown compaction/);
	const secondNonce = String(f.requests[1]?.message).split(" ")[1];
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${secondNonce}:ok`);
	cancellation.abort();
	await retired;
	assert.equal(f.state.compaction.snapshot().pending, true, "a receipt without its ACK is not terminal");
	f.state.compaction.retire(); // The manager calls this only after confirming the writer has stopped.
	assert.equal(f.state.compaction.snapshot().pending, false);
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
	f.reply(1, { disposition: "handled" });
	assert.match(f.state.compaction.snapshot().lastOutcome!, /^unknown:/);
});

test("compaction preserves correlated outcomes when local cancellation races the evidence", async t => {
	const f = managed(t);
	const unknown = () => new Error("unknown compaction");
	const first = new AbortController();
	const committed = f.state.compaction.dispatch(f.state.client, unknown, first.signal);
	const nonce = String(f.requests[0]?.message).split(" ")[1];
	f.reply(0, { disposition: "handled" });
	first.abort();
	f.state.compaction.notify(f.state.client, `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok`);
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

test("compaction accepts its old writer's matching receipt and ACK during retirement", async t => {
	const f = managed(t);
	const enteredStop = Promise.withResolvers<void>();
	const finishStop = Promise.withResolvers<void>();
	f.state.client.isProcessConfirmedDead = () => false;
	f.state.client.gracefulStop = async () => { enteredStop.resolve(); await finishStop.promise; };
	const compact = assert.rejects(f.worker.control("compact"), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];

	const restart = assert.rejects(f.worker.control("restart"), /refusing to spawn a second writer/);
	await enteredStop.promise;
	try {
		await compact;
		f.inject({ type: "extension_ui_request", id: "retiring-noise", method: "notify", message: "old worker chatter" });
		f.inject({ type: "extension_ui_request", id: "wrong-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}wrong:ok` });
		f.reply(1, { disposition: "handled" });
		assert.deepEqual(f.worker.getSnapshot().compaction, { pending: true });
		f.inject({ type: "extension_ui_request", id: "retiring-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
		assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "ok" });
		assert.equal(f.requests.length, 2, "a retiring writer cannot hydrate the current session");
		assert.ok(!f.worker.getSnapshot().recentItems.some(item => item.text.includes("chatter")));
	} finally {
		finishStop.resolve();
		await restart;
	}
});

test("pipe loss after compact ACK ends only the local receipt wait", async t => {
	const f = managed(t);
	f.state.client.isProcessConfirmedDead = () => false;
	const compact = assert.rejects(f.worker.control("compact"), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	f.reply(1, { disposition: "handled" });
	await tick();
	f.disconnect();
	const ended = await Promise.race([compact.then(() => true), tick().then(() => false)]);
	assert.equal(ended, true, "no outstanding prompt promise remains to interrupt the receipt wait");
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: true });
	assert.equal(f.worker.getSnapshot().physicalAlive, true);
});

test("late compact ACK restarts stats hydration after compaction_end could not read them", async t => {
	const f = managed(t);
	const cancel = new AbortController();
	const compact = assert.rejects(f.worker.control("compact", cancel.signal), /compaction outcome is unknown/);
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	cancel.abort();
	await compact;
	f.inject({ type: "compaction_start" });
	f.inject({ type: "compaction_end" });
	f.reply(2, { isCompacting: false });
	await tick();
	assert.equal(f.requests.length, 3, "the unconfirmed prompt blocks the first stats sample");
	f.inject({ type: "extension_ui_request", id: "late-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:ok` });
	assert.equal(f.requests.length, 3, "the receipt is not sufficient on its own");
	f.reply(1, { disposition: "handled" });
	assert.equal(f.requests[3]?.type, "get_state");
	f.reply(3, { isCompacting: false });
	await tick();
	assert.equal(f.requests[4]?.type, "get_session_stats");
	f.reply(4, { assistantMessages: 4, contextUsage: { tokens: 37 } });
	await tick();
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "ok" });
	assert.equal(f.worker.getSnapshot().turns, 4);
	assert.equal(f.worker.getSnapshot().contextTokens, 37);
});

test("successful reset does not expose the old session's compact outcome", async t => {
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const original = f.worker.getSnapshot().sessionId;
	const compact = f.worker.control("compact");
	await tick();
	f.reply(0, available(COMPACT_COMMAND));
	await tick();
	const nonce = String(f.requests[1]?.message).split(" ")[1];
	f.inject({ type: "extension_ui_request", id: "busy-compact", method: "notify", message: `${CHRISTINA_COMPACT_PREFIX}${nonce}:busy` });
	f.reply(1, { disposition: "handled" });
	await assert.rejects(compact, /became busy/);
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false, lastOutcome: "busy" });

	// Keep reset ownership, old-writer teardown and fresh metadata real; replace only process launch.
	f.state.client.gracefulStop = async () => f.disconnect();
	f.state.spawnProcess = async () => true;
	assert.match(await f.worker.control("reset"), /started fresh session/);
	assert.notEqual(f.worker.getSnapshot().sessionId, original);
	assert.deepEqual(f.worker.getSnapshot().compaction, { pending: false });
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
	f.reply(settledProbes, { isStreaming: true });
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
	assert.equal(f.notices[0]?.eventType, "worker_finished");
	assert.match(f.notices[0]!.summary, /worker finished/i);
});

function endRun(f: ReturnType<typeof managed>, text: string) {
	f.inject({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text }] }] });
	f.inject({ type: "agent_settled" });
}

test("each terminal run is recorded once even when a follow-up outruns the idle probe", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const root = mkdtempSync(join(tmpdir(), "christina-fleet-settle-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	const notified: ChristinaNoticeEvent[] = [];
	let f!: ReturnType<typeof managed>;
	let workerHooks!: ChristinaWorkerHooks;
	const fleet = FleetSession.open("settle", false, root, { cwd: root }, {
		make(_id, hooks) {
			workerHooks = hooks;
			f = managed(t, hooks, "settle");
			// The real parser is attached to an in-memory wire, not an OS process.
			t.mock.method(f.worker, "startReady", async () => {});
			t.mock.method(f.worker, "hasLiveProcess", () => true);
			return f.worker;
		},
		changed() {}, wake: event => notified.push(event),
	});
	t.after(() => {
		fleet.retire(); fleet.store.close();
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	fleet.commitBinding();
	const empty = await fleet.roster.manage("list");
	assert.equal(empty.aliveCount, 0);
	assert.deepEqual(empty.workers, []);
	const name = "Run reporter";
	assert.equal((await fleet.roster.manage("create", undefined, undefined, undefined, name)).workerId, "w1");
	const slotFile = join(workerDir(fleet.key, "w1", root), WORKER_SLOT_FILE);
	const originalSlot = readFileSync(slotFile, "utf8");
	assert.deepEqual(JSON.parse(originalSlot), { name });
	// Read through a separate storage handle rather than the fleet's retry queue.
	const saved = () => ChristinaUnreadEvents.open(fleet.store).list("w1").map(event => event.message);
	f.inject({ type: "agent_start" });
	endRun(f, "first result");
	f.inject({ type: "agent_settled" });
	assert.equal(saved().length, 1);
	const firstEvent = JSON.parse(saved()[0]!);
	assert.equal(firstEvent.name, name);
	const firstId = firstEvent.outputId;
	assert.equal(fleet.getOutput("w1", firstId)?.text, "first result");
	assert.doesNotMatch(saved()[0]!, /first result/);
	assert.deepEqual(notified, []);
	assert.equal(f.worker.getSnapshot().status, "running");

	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[0]?.type, "get_state");
	f.inject({ type: "agent_start" });
	f.reply(0, {});
	await tick();
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.deepEqual(notified, []);

	endRun(f, "second result");
	const recorded = saved();
	assert.equal(recorded.length, 2);
	const secondId = JSON.parse(recorded[1]!).outputId;
	assert.notEqual(secondId, firstId);
	assert.equal(fleet.getOutput("w1", secondId)?.text, "second result");
	assert.doesNotMatch(recorded[1]!, /second result/);
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	f.reply(1, {});
	await tick();
	f.inject({ type: "agent_settled" });
	assert.deepEqual(notified, recorded.map(message => JSON.parse(message)));
	assert.deepEqual(saved(), recorded, "late delivery must not record the same run again");
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(f.worker.getSnapshot().finalOutput, "second result");
	assert.equal(fleet.getLatestOutput("w1")?.outputId, secondId);

	f.state.client.gracefulStop = async () => f.disconnect();
	f.state.spawnProcess = async () => true;
	assert.match(await f.worker.control("reset"), /started fresh session/);
	assert.equal(readFileSync(slotFile, "utf8"), originalSlot, "reset must preserve the exact slot metadata");
	assert.equal(fleet.store.nameOf("w1"), name);
	assert.equal(fleet.getOutput("w1", firstId), undefined);
	assert.equal(fleet.getOutput("w1", secondId), undefined);
	assert.equal(fleet.getLatestOutput("w1"), undefined);
	assert.deepEqual(saved(), recorded, "reset still leaves the unread history intact");

	// A retained pre-upgrade manager only supplies the old event, not its full report.
	const retiredReport = {
		eventType: "worker_finished" as const, hasTextOutput: true, elapsedSeconds: 1, summary: "Read the full report",
		untrustedPreview: { text: "retired report preview" }, nextActions: [],
	};
	workerHooks.onRunCompletion?.(retiredReport)?.();
	const legacy = JSON.parse(saved().at(-1)!);
	assert.equal(legacy.outputId, undefined);
	assert.equal(legacy.untrustedPreview, undefined);
	assert.match(legacy.summary, /no full report is available/i);
	assert.equal(fleet.getLatestOutput("w1"), undefined);
});

test("follow-up boundaries persist separate results within one agent_settled, without giving steers or failed tasks IDs", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const recorded: Array<{ event: ChristinaWorkerEventPayload; text?: string; sessionId?: string }> = [];
	const f = managed(t, {
		onStateChange() {}, onWakeup() {},
		onRunCompletion(event, output) { recorded.push({ event, text: output?.text, sessionId: output?.sessionId }); },
	});
	const sessionId = f.worker.getSnapshot().sessionId;
	const boundary = (kind: "start" | "followUp", id: string) => f.inject({
		type: "extension_ui_request", id, method: "notify", message: TASK_BOUNDARY_PREFIX + JSON.stringify({ kind, sessionId }),
	});
	const assistant = (text: string, stopReason = "stop", errorMessage?: string) => ({
		role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage,
	});
	const first = assistant("First draft");
	const afterSteer = assistant("First final\n🔬");
	const empty = assistant("");
	const errored = assistant("Unfinished but nonempty", "error", "provider failed");
	f.inject({ type: "agent_start" });
	boundary("start", "initial");
	f.inject({ type: "turn_end", message: first });
	f.inject({ type: "message_start", message: { role: "user", content: "steer" } });
	f.inject({ type: "turn_end", message: afterSteer });
	assert.equal(recorded.length, 0);
	boundary("followUp", "empty");
	assert.equal(recorded[0]?.text, "First final\n🔬");
	assert.equal(recorded[0]?.sessionId, sessionId);
	f.inject({ type: "turn_end", message: { role: "assistant", stopReason: "toolUse", content: [
		{ type: "text", text: "intermediate narration must not be archived" }, { type: "toolCall", id: "fixture" },
	] } });
	f.inject({ type: "turn_end", message: empty });
	boundary("followUp", "failed");
	f.inject({ type: "turn_end", message: errored });
	f.inject({ type: "agent_end", messages: [first, afterSteer, empty, errored] });
	f.inject({ type: "agent_settled" });
	f.inject({ type: "agent_settled" });
	assert.deepEqual(recorded.map(({ event, text }) => [event.eventType, text]), [
		["worker_finished", "First final\n🔬"], ["worker_finished", undefined], ["worker_stopped_with_error", undefined],
	]);
	assert.equal(recorded[1]?.event.eventType === "worker_finished" && recorded[1].event.hasTextOutput, false);

	f.inject({ type: "agent_start" });
	boundary("start", "abort");
	const partial = assistant("partial");
	f.inject({ type: "turn_end", message: partial });
	f.inject({ type: "agent_end", messages: [partial] });
	f.inject({ type: "agent_settled", aborted: true });
	assert.equal(recorded.at(-1)?.event.eventType, "worker_aborted");
	assert.equal(recorded.at(-1)?.text, undefined);
});

test("a navigation receipt re-arms settlement of a target hook run already ended", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	const sessionId = f.worker.getSnapshot().sessionId;
	const targetId = "target-entry";
	const navigation = f.worker.navigate({ targetId, expectedSessionId: sessionId, expectedInstanceId: "fixture-writer" });
	await tick();
	f.reply(0, available(NAVIGATION_COMMAND));
	f.reply(1, { sessionId });
	await tick();
	assert.equal(f.requests[2]?.type, "prompt");
	const nonce = String(f.requests[2]?.message).split(" ")[1]!.split(":")[0];
	const result = { outcome: "navigated", targetId, sessionId, oldLeafId: "old-entry", newLeafId: targetId };
	const encoded = Buffer.from(JSON.stringify(result)).toString("base64url");

	f.inject({ type: "agent_start" });
	endRun(f, "target branch result");
	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[3]?.type, "get_state");
	f.inject({ type: "extension_ui_request", id: "nav", method: "notify", message: `${NAVIGATION_PREFIX}${nonce}:${encoded}` });
	f.reply(2, { disposition: "handled" });
	f.reply(3, {});
	f.reply(4, {});
	const { receiptId, ...received } = await navigation;
	assert.ok(receiptId);
	assert.deepEqual(received, result);
	assert.equal(f.worker.getSnapshot().status, "running", "the pre-receipt sample is stale");

	t.mock.timers.tick(SETTLE_CONFIRM_MS);
	assert.equal(f.requests[5]?.type, "get_state", "the target run still owns a settlement");
	f.reply(5, {});
	await tick();
	assert.equal(f.worker.getSnapshot().status, "idle");
	assert.equal(f.worker.getSnapshot().finalOutput, "target branch result");
	assert.equal(f.notices.filter(event => event.eventType === "worker_finished" && event.hasTextOutput).length, 1);
	assert.doesNotMatch(JSON.stringify(f.notices), /target branch result/);
});

test("a slash identity read crossed by new run activity re-reads on the same writer", { timeout: 5_000 }, async t => {
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const original = f.worker.getSnapshot().sessionId;
	const stateFor = (sessionId: string) => ({ sessionId, sessionFile: join(f.worker.dir, `${sessionId}.jsonl`) });
	const readStarted = Promise.withResolvers<void>();
	const getState = f.state.client.getState.bind(f.state.client);
	t.mock.method(f.state.client, "getState", () => {
		readStarted.resolve();
		return getState();
	});
	const slash = f.worker.sendInstruction("/switch", "prompt");
	await tick();
	assert.equal(f.requests[0]?.type, "prompt");
	f.reply(0, { disposition: "handled" });
	await readStarted.promise;
	assert.equal(f.requests[1]?.type, "get_state");
	f.inject({ type: "agent_start" });
	f.reply(1, stateFor("obsolete"));
	await tick();
	assert.equal(f.worker.getSnapshot().sessionId, original);
	assert.equal(f.requests[2]?.type, "get_state");
	f.reply(2, { ...stateFor("selected"), isStreaming: true });
	assert.match(await slash, /Handled/);
	assert.equal(f.worker.getSnapshot().sessionId, "selected");
	assert.equal(f.worker.getSnapshot().status, "running");
	assert.equal(f.state.activity.pendingStatsHydration, true);
});

test("a newer slash acknowledgement and its identity result are not blocked by a detached read", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const f = managed(t);
	assert.equal(f.state.acquireOwnership().ok, true);
	const stateFor = (sessionId: string) => ({ sessionId, sessionFile: join(f.worker.dir, `${sessionId}.jsonl`) });
	const abort = new AbortController();
	const older = assert.rejects(f.worker.sendInstruction("/older", "prompt", abort.signal), /delivery is unknown/i);
	await tick();
	abort.abort();
	await older;
	f.reply(0, { disposition: "handled" });
	assert.equal(f.requests[1]?.type, "get_state");

	const newer = f.worker.sendInstruction("/newer", "prompt");
	await tick();
	f.reply(2, { disposition: "handled" });
	await tick();
	t.mock.timers.tick(25);
	await tick();
	assert.equal(f.requests[3]?.type, "get_state");
	f.reply(3, stateFor("newer"));
	await newer;
	f.reply(1, stateFor("older"));
	await tick();
	assert.equal(f.worker.getSnapshot().sessionId, "newer");
	assert.equal(f.requests.length, 4, "the obsolete ACK cannot repin or start a competing retry");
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
		f.reply(index + 1, { isStreaming: true });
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
	f.inject({ type: "compaction_start", reason: "manual" });
	f.inject({ type: "compaction_end", reason: "manual", aborted: false, willRetry: false });
	f.reply(0, { isStreaming: false, isCompacting: false });
	await tick();
	assert.deepEqual(f.requests.map(request => request.type), ["get_state", "get_session_stats"]);
	assert.equal(f.state.status, "idle");
	f.reply(1, { assistantMessages: 3 });
	await tick();
	assert.equal(activity.turns, 3);

	f.inject({ type: "compaction_start", reason: "threshold" });
	f.inject({ type: "compaction_end", reason: "threshold", aborted: false, willRetry: false });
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
	f.inject({ type: "compaction_start", reason: "overflow" });
	f.inject({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true });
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
	assert.equal(f.notices[0]?.eventType, "worker_late_prompt_rejection");
	assert.equal(f.notices[0]?.untrustedError.text, "synthetic rejection");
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
	const source = new URL("../../mpep/christina-mode/worker/release-mcp.ts", import.meta.url);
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
