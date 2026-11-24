import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import {
	RelayRpcClient,
	RpcDeliveryUnknownError,
	type RpcEvent,
	type RpcUIResponder,
} from "../../mpep/relay-mode/rpc-client.ts";
import { WorkerApprovalBroker } from "../../mpep/relay-mode/worker/approvals.ts";
import { NAVIGATION_COMMAND, NAVIGATION_PREFIX, type NavigationResult } from "../../mpep/relay-mode/worker/navigation.ts";
import type { WorkerStatus } from "../../mpep/relay-mode/worker/types.ts";
import { DELETE_CANCEL_PREFIX, encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

type Write = {
	message: Record<string, unknown>;
	complete: (error?: Error) => void;
};

/** Use explicit JSONL and write completions so races do not depend on the OS scheduler. */
function transport() {
	const client = new RelayRpcClient(process.cwd(), []);
	const writes: Write[] = [];
	let refs = 0;
	const child = {
		exitCode: null as number | null,
		signalCode: null,
		stdin: {
			writable: true,
			write(line: string, complete: Write["complete"]) {
				writes.push({ message: JSON.parse(line), complete });
				return false; // Backpressure does not establish write failure or completion.
			},
		},
		stdout: {
			ref: () => { refs++; },
			unref: () => { refs--; },
		},
	};
	const rpc = client as unknown as {
		proc: typeof child;
		handleData(data: string): void;
		handleClose(code: number | null): void;
	};
	rpc.proc = child;
	client.alive = true;
	const inject = (...values: unknown[]) => rpc.handleData(values.map((value) => `${JSON.stringify(value)}\n`).join(""));
	const reply = (write: Write, data?: unknown) => inject({
		type: "response", id: write.message.id, command: write.message.type, success: true, data,
	});
	return { client, child, rpc, inject, reply, writes, refCalls: () => refs };
}

async function managed(t: TestContext) {
	const { RelayWorkerManager } = await import("../../mpep/relay-mode/worker/manager.ts");
	const wire = transport();
	const dir = mkdtempSync(join(tmpdir(), "relay-rpc-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	const wakeups: string[] = [];
	let worker: InstanceType<typeof RelayWorkerManager>;
	try {
		worker = new RelayWorkerManager("main", "main", dir, dir, {
			remindIntervalPercent: 0, stallTimeoutSeconds: 0, relayPrompt: "", remindPrompt: "", filePath: "",
		}, undefined, "off", undefined, true, {
			onWakeup: (message) => wakeups.push(message),
			onStateChange() {},
		});
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	const state = worker as unknown as {
		client: RelayRpcClient;
		status: WorkerStatus;
		handleRpcEvent(client: RelayRpcClient, event: RpcEvent): void;
		handleUIRequest(client: RelayRpcClient, request: Record<string, unknown>, respond: RpcUIResponder): boolean;
		confirmSettled(client: RelayRpcClient, attempt: number): Promise<void>;
		refreshStateFromRpc(): Promise<void>;
	};
	state.client = wire.client;
	state.status = "idle";
	wire.client.onEvent((event) => state.handleRpcEvent(wire.client, event));
	wire.client.onUIRequest((request, respond) => state.handleUIRequest(wire.client, request, respond));
	const approval = (id: string) => wire.inject({
		type: "extension_ui_request", id, method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({
			toolCallId: id, toolName: "test", cwd: dir, command: "fixture", reasons: ["fixture"], arguments: {},
		}),
	});
	return { ...wire, worker, state, wakeups, approval };
}

test("local cancellation releases the RPC waiter, not the remote mutation fence", async () => {
	const { client, inject, writes, refCalls } = transport();
	await assert.rejects(client.prompt("not written", undefined, AbortSignal.abort()), /aborted/i);
	assert.equal(writes.length, 0);
	assert.equal(client.hasOutstandingRemoteCommands(), false);

	const controller = new AbortController();
	const rejections: string[] = [];
	const pending = client.prompt("work", undefined, controller.signal, undefined, (error) => {
		assert.equal(client.hasOutstandingRemoteCommands(), false, "the correlated rejection releases the wire fence first");
		rejections.push(error.message);
	});
	const { id } = writes[0]!.message;
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	controller.abort();
	await assert.rejects(pending, RpcDeliveryUnknownError);
	assert.equal(refCalls(), 0);
	inject({ type: "response", id, success: "true" }, { type: "response", id, success: true },
		{ type: "response", id, command: "abort", success: true });
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	const late = { type: "response", id, command: "prompt", success: false, error: "rejected late" };
	inject(late, late);
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	assert.deepEqual(rejections, ["rejected late"]);
});

test("the late rejection callback is not called for timely errors or late success", async () => {
	const { client, inject, writes, reply } = transport();
	const unexpected: Error[] = [];
	const callback = (error: Error) => { unexpected.push(error); };
	const timely = assert.rejects(client.prompt("work", undefined, undefined, undefined, callback), /early error/);
	inject({ type: "response", id: writes[0]!.message.id, command: "prompt", success: false, error: "early error" });
	await timely;
	const stop = new AbortController();
	const unknown = assert.rejects(client.prompt("work", undefined, stop.signal, undefined, callback), RpcDeliveryUnknownError);
	stop.abort();
	await unknown;
	reply(writes[1]!, { disposition: "started" });
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	assert.deepEqual(unexpected, []);
});

test("JSON primitives and arrays cannot break the line reader; timed-out reads do not fence", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, child, rpc, inject, reply, writes } = transport();
	const probe = client.getState();
	const probeRejected = assert.rejects(probe, /timed out/);
	t.mock.timers.tick(5_000);
	await probeRejected;
	assert.equal(client.hasOutstandingRemoteCommands(), false);

	const abort = client.abort();
	const abortRejected = assert.rejects(abort, /timed out/);
	t.mock.timers.tick(5_000);
	await abortRejected;
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	const read = client.getState();
	inject(null, [], 42, "unrelated stdout");
	reply(writes[2]!, { sessionId: "valid" });
	assert.deepEqual(await read, { sessionId: "valid" });
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	rpc.handleClose(null);
	assert.equal(client.hasOutstandingRemoteCommands(), true, "pipe loss is not process death");
	child.exitCode = 0;
	rpc.handleClose(0);
	assert.equal(client.hasOutstandingRemoteCommands(), false);
});

test("healthy state probes do not extend a missing prompt ACK deadline", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, worker, reply, writes } = await managed(t);
	const rejected = assert.rejects(worker.sendInstruction("maybe executed", "prompt"), /delivery is unknown.*do not resend/i);
	await tick();
	assert.equal(writes[0]?.message.type, "prompt");
	const state = client.getState();
	reply(writes[1]!, { isStreaming: false });
	await state;
	t.mock.timers.tick(30_000);
	await rejected;
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	await assert.rejects(worker.sendInstruction("do not replay", "prompt"), /not reached a confirmed terminal response/);
	assert.equal(writes.length, 2);
	reply(writes[0]!, { disposition: "started" });
	assert.equal(client.hasOutstandingRemoteCommands(), false);
});

test("the manager wakes once when an unconfirmed prompt is later rejected", async (t) => {
	const { client, worker, inject, writes, wakeups } = await managed(t);
	const stop = new AbortController();
	const unknown = assert.rejects(worker.sendInstruction("private prompt", "prompt", stop.signal), /delivery is unknown.*do not resend/i);
	await tick();
	const prompt = writes[0]?.message;
	assert.equal(prompt?.type, "prompt");
	stop.abort();
	await unknown;
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	assert.deepEqual(wakeups, []);
	const failure = { type: "response", command: "prompt", id: prompt?.id, success: false, error: "preflight rejected" };
	inject(failure, failure);
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	assert.equal(wakeups.length, 1);
	assert.match(wakeups[0]!, /late prompt rejection.*preflight rejected/);
	assert.doesNotMatch(wakeups[0]!, /private prompt/);
});

test("a stale settlement probe cannot override a newer run or approval", async (t) => {
	const { client, worker, state, inject, reply, writes, wakeups, approval } = await managed(t);
	inject({ type: "agent_start" });
	const first = state.confirmSettled(client, 0);
	inject({ type: "agent_start" });
	reply(writes[0]!, {});
	await first;
	assert.equal(worker.getSnapshot().status, "running");
	assert.ok(worker.getSnapshot().runStartedAt);
	assert.equal(wakeups.length, 0);

	const second = state.confirmSettled(client, 0);
	approval("new-approval");
	reply(writes[1]!, {});
	await second;
	assert.equal(worker.getSnapshot().status, "waiting_approval");
	assert.equal(wakeups.length, 1);
	state.status = "running"; // An overlapping status event is not authoritative over the broker.
	await assert.rejects(worker.sendInstruction("blocked", "prompt"), /waiting for deletion approval/);
	assert.equal(writes.length, 2);
});

test("an approval waits for the local write and never claims worker acknowledgement", async (t) => {
	const { worker, approval, inject, writes } = await managed(t);
	approval("race");
	const requestId = worker.listApprovals()[0]!.requestId;
	await assert.rejects(worker.decideApproval(requestId, "deny", "cancelled", AbortSignal.abort()), /no decision was submitted/);
	assert.equal(writes.length, 0);
	const submission = worker.decideApproval(requestId, "approve", "authorized");
	const sentinel = Symbol("pending local write");
	assert.equal(await Promise.race([submission, Promise.resolve(sentinel)]), sentinel);
	assert.equal(writes[0]!.message.type, "extension_ui_response");
	await assert.rejects(worker.decideApproval(requestId, "deny", "duplicate"), /already being submitted/);
	inject({ type: "extension_ui_request", id: "cancel", method: "notify", message: `${DELETE_CANCEL_PREFIX}race` });
	assert.equal(writes.length, 1, "the cancellation must not send a second response");
	writes[0]!.complete();
	assert.equal((await submission).delivery, "submitted_not_acknowledged");

	approval("failed-write");
	const failed = worker.decideApproval(worker.listApprovals()[0]!.requestId, "deny", "failure");
	writes[1]!.complete(new Error("EPIPE"));
	await assert.rejects(failed, /unconfirmed; do not resend/);
	const deliveries = worker.listApprovalDeliveries();
	assert.equal(worker.getSnapshot().status, "waiting_approval");
	await assert.rejects(worker.sendInstruction("must not run", "prompt"), /waiting for deletion approval/);
	assert.deepEqual(deliveries.map((item: { delivery: string }) => item.delivery), ["submitted_not_acknowledged", "submission_unknown"]);
	assert.deepEqual(worker.listApprovals(), [], "unconfirmed delivery attempts are not retryable pending approvals");
});

test("the broker records unknown approval delivery separately from live approvals", async () => {
	const broker = new WorkerApprovalBroker();
	const request = broker.tryCaptureDeletePrompt({
		method: "select", options: ["deny", "approve"],
		title: encodeDeleteRequest({ toolCallId: "approval-test", toolName: "test", cwd: "/", command: "fixture", reasons: ["fixture"], arguments: {} }),
	}, async () => { throw new RpcDeliveryUnknownError("EPIPE"); });
	assert.ok(request);
	await assert.rejects(broker.decide(request.requestId, "deny", "test only", true), /unconfirmed; do not resend/);
	assert.deepEqual(broker.list(), []);
	assert.deepEqual(broker.listDeliveries(), [{
		requestId: request.requestId, decision: "deny", attemptedAt: broker.listDeliveries()[0]!.attemptedAt,
		delivery: "submission_unknown", awaitingWorker: true,
	}]);
	assert.equal(broker.size, 1, "the worker mutation gate stays closed");
	await assert.rejects(broker.decide(request.requestId, "approve", "duplicate", true), /do not resend/);
	assert.equal(broker.cancel("unrelated"), false);
	assert.equal(broker.cancel("approval-test"), true);
	assert.equal(broker.size, 0);
	assert.equal(broker.listDeliveries()[0]!.awaitingWorker, undefined);
});

test("a correlated late navigation receipt retains the actual draft and wakes the caller once", async (t) => {
	const { client, worker, state, inject, reply, writes, wakeups } = await managed(t);
	state.refreshStateFromRpc = async () => undefined;
	client.isProcessConfirmedDead = () => false;
	assert.equal(worker.getSnapshot().physicalAlive, true);
	const controller = new AbortController();
	const sessionId = worker.getSnapshot().sessionId;
	const waiting = worker.navigate({ targetId: "target", expectedSessionId: sessionId }, controller.signal);
	await tick();
	reply(writes.find(({ message }) => message.type === "get_commands")!, {
		commands: [{ name: NAVIGATION_COMMAND, source: "extension" }],
	});
	reply(writes.find(({ message }) => message.type === "get_state")!, { sessionId, pendingMessageCount: 0 });
	await tick();
	const prompt = writes.find(({ message }) => message.type === "prompt")!;
	const [, envelope] = String(prompt.message.message).split(" ");
	const nonce = envelope!.split(":")[0];
	controller.abort();
	assert.equal((await waiting).outcome, "unknown");
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	const result: NavigationResult = {
		outcome: "navigated", targetId: "target", sessionId, oldLeafId: "previous", newLeafId: "target",
		editorText: "original draft\nwith formatting", summary: { id: "summary", text: "branch summary" },
	};
	const notify = (id: string, token: string) => inject({
		type: "extension_ui_request", id, method: "notify",
		message: `${NAVIGATION_PREFIX}${token}:${Buffer.from(JSON.stringify(result)).toString("base64url")}`,
	});
	notify("wrong", "unmatched");
	assert.equal(worker.getSnapshot().lateNavigation, undefined);
	notify("late", nonce!);
	notify("duplicate", nonce!);
	reply(prompt, { disposition: "handled" });
	await tick();
	const snapshot = worker.getSnapshot();
	assert.equal(snapshot.navigation, undefined);
	assert.deepEqual(snapshot.lateNavigation?.result, result);
	assert.match(wakeups.join("\n"), /late navigation receipt.*navigated/);
	assert.equal(wakeups.length, 1);
	assert.ok(!wakeups[0]!.includes(result.editorText!));
});

test("extension errors deduplicate only per execution and full origin", async (t) => {
	const { inject, wakeups } = await managed(t);
	const error = (extensionPath: string, event = "tool_result") => inject({
		type: "extension_error", extensionPath, event, error: "same failure",
	});
	error("/one/helper.ts");
	error("/one/helper.ts");
	assert.equal(wakeups.length, 2, "separate idle events must not suppress one another");
	inject({ type: "agent_start" });
	error("/one/helper.ts");
	error("/one/helper.ts");
	error("/two/helper.ts");
	error("/one/helper.ts", "tool_call");
	assert.equal(wakeups.length, 5);
	inject({ type: "agent_start" });
	error("/one/helper.ts");
	assert.equal(wakeups.length, 6);
});
