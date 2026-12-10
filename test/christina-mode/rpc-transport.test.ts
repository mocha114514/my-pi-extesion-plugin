import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import {
	getPiInvocation,
	ChristinaRpcClient,
	RpcDeliveryUnknownError,
	setChristinaPiEntryForTest,
	type RpcEvent,
	type RpcUIResponder,
} from "../../mpep/christina-mode/rpc-client.ts";
import type { ChristinaProcessContainment } from "../../mpep/christina-mode/process-containment.ts";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { foregroundPiArgs, inspectPiRuntime } from "../../mpep/christina-mode/worker/pi-runtime.ts";
import { WorkerApprovalBroker } from "../../mpep/christina-mode/worker/approvals.ts";
import { requestGuardedRelease, type IdleReleaseAttempt } from "../../mpep/christina-mode/worker/manager-release.ts";
import { WorkerPrompt } from "../../mpep/christina-mode/worker/manager-prompt.ts";
import { NAVIGATION_CAPABILITY, NAVIGATION_COMMAND, NAVIGATION_PREFIX, type NavigationResult } from "../../mpep/christina-mode/worker/navigation.ts";
import type { WorkerStatus } from "../../mpep/christina-mode/worker/types.ts";
import { DELETE_CANCEL_PREFIX, encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

type Write = {
	message: Record<string, unknown>;
	complete: (error?: Error) => void;
};

/** Use explicit JSONL and write completions so races do not depend on the OS scheduler. */
function transport() {
	const client = new ChristinaRpcClient(process.cwd(), []);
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
	const { ChristinaWorkerManager } = await import("../../mpep/christina-mode/worker/manager.ts");
	const wire = transport();
	const dir = mkdtempSync(join(tmpdir(), "christina-rpc-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	const wakeups: ChristinaWorkerEventPayload[] = [];
	let worker: InstanceType<typeof ChristinaWorkerManager>;
	try {
		worker = new ChristinaWorkerManager("main", "main", dir, dir, {
			remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "",
		}, undefined, "off", undefined, true, {
			onWakeup: (event) => wakeups.push(event),
			onStateChange() {},
		});
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	}
	const state = worker as unknown as {
		client: ChristinaRpcClient;
		status: WorkerStatus;
		handleRpcEvent(client: ChristinaRpcClient, event: RpcEvent): void;
		handleUIRequest(client: ChristinaRpcClient, request: Record<string, unknown>, respond: RpcUIResponder): boolean;
		confirmSettled(client: ChristinaRpcClient, attempt: number): Promise<void>;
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

test("the writer uses the loaded Pi, not an embedded host script or asset override", () => {
	const entry = fileURLToPath(import.meta.url);
	const argv = process.argv;
	const assets = process.env.PI_PACKAGE_DIR;
	const args = ["--mode", "rpc"];
	process.argv = [process.execPath, entry];
	process.env.PI_PACKAGE_DIR = dirname(entry);
	try {
		const runtime = inspectPiRuntime();
		assert.equal(runtime.kind, "embedded-sdk");
		assert.match(runtime.diagnostic, /^embedded-sdk: worker via node-dist/);
		assert.deepEqual(foregroundPiArgs(runtime), []);
		const installed = getPiInvocation(args);
		assert.equal(installed.command, process.execPath);
		assert.match(installed.args[0]!, /[\\/]cli\.js$/);
		assert.deepEqual(installed.args.slice(1), args);
		assert.equal(process.env.PI_PACKAGE_DIR, dirname(entry));

		const restore = setChristinaPiEntryForTest(entry);
		try { assert.deepEqual(getPiInvocation(args).args, [entry, ...args]); }
		finally { restore(); }
		assert.deepEqual(getPiInvocation(args), installed);
	} finally {
		process.argv = argv;
		if (assets === undefined) delete process.env.PI_PACKAGE_DIR;
		else process.env.PI_PACKAGE_DIR = assets;
	}
});

test("a compiled Bun host cannot relaunch itself unless it is the standalone Pi CLI", () => {
	const argv = process.argv;
	const execPath = process.execPath;
	const assets = process.env.PI_PACKAGE_DIR;
	const cliMarker = process.env.PI_CODING_AGENT;
	const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
	const bunGlobal = Object.getOwnPropertyDescriptor(globalThis, "Bun");
	const args = ["--mode", "rpc"];
	try {
		delete process.env.PI_PACKAGE_DIR;
		Object.defineProperty(process.versions, "bun", { value: "fixture", configurable: true });
		const runtime = { main: "/$bunfs/root/host.js", isStandaloneExecutable: true };
		Object.defineProperty(globalThis, "Bun", { value: runtime, configurable: true });
		process.argv = [execPath, "/$bunfs/root/host.js"];
		assert.throws(() => getPiInvocation(args), /unverified Bun standalone host/);

		process.execPath = join(getPackageDir(), process.platform === "win32" ? "pi.exe" : "pi");
		assert.throws(() => getPiInvocation(args), /unverified Bun standalone host/);
		process.argv = [process.execPath, "/$bunfs/root/dist/bun/cli.js"];
		runtime.main = join(dirname(execPath), "host.js");
		assert.throws(() => getPiInvocation(args), /unverified Bun standalone host/, "the runtime entry overrides argv");
		process.env.PI_CODING_AGENT = "true";
		runtime.main = `B:\\~BUN\\root\\${process.platform === "win32" ? "pi.exe" : "pi"}`;
		assert.throws(() => getPiInvocation(args), /unverified Bun standalone host/, "a renamed app can inherit Pi's environment");
		assert.deepEqual(foregroundPiArgs(inspectPiRuntime()), []);
		runtime.main = "B:\\~BUN\\root\\dist\\bun\\cli.js";
		assert.deepEqual(getPiInvocation(args), { command: process.execPath, args });
	} finally {
		process.argv = argv;
		process.execPath = execPath;
		if (assets !== undefined) process.env.PI_PACKAGE_DIR = assets;
		if (cliMarker === undefined) delete process.env.PI_CODING_AGENT;
		else process.env.PI_CODING_AGENT = cliMarker;
		if (bun) Object.defineProperty(process.versions, "bun", bun);
		else Reflect.deleteProperty(process.versions, "bun");
		if (bunGlobal) Object.defineProperty(globalThis, "Bun", bunGlobal);
		else Reflect.deleteProperty(globalThis, "Bun");
	}
});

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
	assert.equal(client.hasUnconfirmedPrompt(), true);
	controller.abort();
	await assert.rejects(pending, RpcDeliveryUnknownError);
	assert.equal(refCalls(), 0);
	inject({ type: "response", id, success: "true" }, { type: "response", id, success: true },
		{ type: "response", id, command: "abort", success: true });
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	const late = { type: "response", id, command: "prompt", success: false, error: "rejected late" };
	inject(late, late);
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	assert.equal(client.hasUnconfirmedPrompt(), false);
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

test("a correlated prompt ACK with an invalid disposition is a protocol error, not unknown delivery", async () => {
	const { client, reply, writes } = transport();
	const prompt = new WorkerPrompt();
	const data = [undefined, { disposition: null }, { disposition: "accepted" }];
	for (const [index, payload] of data.entries()) {
		const waiting = assert.rejects(prompt.dispatch({
			client, trimmed: "/switch", mode: "prompt", signal: new AbortController().signal,
			isCurrent: () => true, statusCall: () => "status", lateRejection: () => assert.fail("not a late rejection"),
			refreshSession: async () => { assert.fail("invalid dispositions must not trigger a session refresh"); },
		}), (error: Error) => {
			assert.match(error.message, /RPC protocol error:.*missing or invalid disposition/i);
			assert.doesNotMatch(error.message, /delivery is unknown/i);
			return true;
		});
		reply(writes[index]!, payload);
		await waiting;
		assert.equal(client.hasUnconfirmedPrompt(), false);
		assert.equal(writes.length, index + 1);
	}
});

test("late handled slash prompts refresh only the current worker and never replay", async () => {
	const { client, inject, writes } = transport();
	const prompt = new WorkerPrompt();
	let refreshes = 0;
	const rejectLate = () => assert.fail("a successful prompt is not a late rejection");
	for (const [index, current, data] of [
		[0, true, { disposition: "handled" }],
		[1, true, undefined], // A malformed success is terminal but must not trigger a refresh.
		[2, false, { disposition: "handled" }],
		[3, true, { disposition: "queued" }],
	] as const) {
		const stop = new AbortController();
		const waiting = assert.rejects(prompt.dispatch({
			client, trimmed: "/switch", mode: "prompt", signal: stop.signal,
			isCurrent: () => current, statusCall: () => "status", lateRejection: rejectLate,
			refreshSession: async () => { refreshes++; },
		}), /delivery is unknown.*do not resend/i);
		stop.abort();
		await waiting;
		const ack = { type: "response", id: writes[index]!.message.id, command: "prompt", success: true, data };
		inject({ ...ack, command: "abort" }, ack, ack);
		assert.equal(client.hasUnconfirmedPrompt(), false);
		assert.equal(writes.length, index + 1);
	}
	assert.equal(refreshes, 1);
});

test("an ordinary JSONL response over 64 MiB is delivered intact", async () => {
	const { client, rpc, writes } = transport();
	const events: string[] = [];
	client.onEvent(event => events.push(event.type));
	const read = client.getState();
	const id = JSON.stringify(writes[0]!.message.id);
	rpc.handleData(`{"type":"response","id":${id},"command":"get_state","success":true,"data":{"payload":"`);
	const chunk = "x".repeat(1024 * 1024);
	for (let i = 0; i < 65; i++) rpc.handleData(chunk);
	rpc.handleData('路"}}\r\n{"type":"next-event"}\n');
	const data = await read as { payload: string };
	assert.equal(data.payload.length, 65 * chunk.length + 1);
	assert.equal(data.payload.at(-1), "路");
	assert.deepEqual(events, ["next-event"]);
	assert.equal(client.alive, true);
});

test("a guardian stop timeout leaves an unref'ed drain recheck until proof or unsubscribe", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, child, rpc } = transport();
	const watcher = rpc as typeof rpc & {
		containment: ChristinaProcessContainment;
		beginProcessDrain(containment: ChristinaProcessContainment): void;
	};
	let confirmed = false;
	let checks = 0;
	let stops = 0;
	const stopError = "fixture containment stop timed out";
	const containment: ChristinaProcessContainment = {
		proc: child as unknown as ChristinaProcessContainment["proc"],
		waitForWriter: async () => 1,
		authorizeWriter() {},
		force() { assert.fail("proof rechecks must not force-stop anything"); },
		confirmed() { checks++; return confirmed; },
		async stop() {
			stops++;
			await new Promise<void>(resolve => { setTimeout(resolve, 250); });
			throw new Error(stopError);
		},
	};
	watcher.containment = containment;
	let notices = 0;
	const unsubscribe = client.onProcessExit(() => { notices++; });
	const outstanding = assert.rejects(client.prompt("may have been delivered"), RpcDeliveryUnknownError);
	child.exitCode = 0;
	watcher.beginProcessDrain(containment);
	watcher.beginProcessDrain(containment); // Both guardian exit and pipe close can enter the drain path.
	rpc.handleClose(0);
	await outstanding;
	t.mock.timers.tick(250);
	await tick();
	assert.match(client.stderrText(), new RegExp(stopError));
	assert.equal(stops, 1);
	assert.equal(notices, 0);
	assert.equal(client.hasUnconfirmedPrompt(), true);

	let before = checks;
	t.mock.timers.tick(1_000);
	assert.equal(checks, before + 1, "one passive proof check per interval");
	unsubscribe();
	before = checks;
	t.mock.timers.tick(5_000);
	assert.equal(checks, before, "removing the last observer cancels the scheduled check");

	client.onProcessExit(() => { notices++; });
	confirmed = true;
	t.mock.timers.tick(1_000);
	assert.equal(notices, 1);
	assert.equal(client.hasUnconfirmedPrompt(), false);
	before = checks;
	t.mock.timers.tick(5_000);
	assert.equal(checks, before);
	assert.equal(notices, 1);
	assert.equal(stops, 1);
});

test("guarded release uses the writer's decoded exit code, including explicit null", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	for (const { helperCode, writerCode, outcome, linger } of [
		{ helperCode: 0x1337, writerCode: 0, outcome: "closed", linger: false },
		{ helperCode: 0, writerCode: null, outcome: "unknown", linger: true },
	] as const) {
		const client = new ChristinaRpcClient(process.cwd(), []);
		// Model the native helper's authenticated result without spawning a process.
		const proc = new ChildProcess();
		proc.stdin = new PassThrough();
		const stdout = new PassThrough();
		proc.stdout = stdout;
		proc.stderr = new PassThrough();
		let drained = false;
		const containment: ChristinaProcessContainment = {
			proc, waitForWriter: async () => 1, authorizeWriter() {},
			stop: async () => assert.fail("a confirmed drain does not need to stop again"),
			force: () => assert.fail("guarded release must not force-stop"),
			confirmed: () => drained,
			writerExitCode: code => {
				assert.equal(code, helperCode);
				return writerCode;
			},
		};
		const wire = client as unknown as {
			proc: ChildProcess;
			containment: ChristinaProcessContainment;
			watchProcess(containment: ChristinaProcessContainment): void;
			handleData(text: string): void;
		};
		wire.proc = proc;
		wire.containment = containment;
		wire.watchProcess(containment);
		client.alive = true;
		proc.stdout.on("data", (chunk: Buffer) => wire.handleData(chunk.toString()));

		const notices: (number | null)[] = [];
		const attempt = { nonce: "fixture", disturbed: false, shutdownConfirmed: false };
		client.onExit(code => notices.push(code));
		client.onUIRequest(message => {
			attempt.shutdownConfirmed = message.message === "shutdown receipt";
			return true;
		});
		const release = requestGuardedRelease(client, attempt, "/fixture-release");
		drained = true;
		proc.emit("exit", helperCode);
		// A final receipt can still be buffered when the guardian exits.
		stdout.write('{"type":"extension_ui_request","id":"receipt","method":"notify","message":"shutdown receipt"}\n');
		if (linger) t.mock.timers.tick(250);
		proc.emit("close", helperCode);
		assert.equal(await release, outcome);
		assert.deepEqual(notices, [writerCode]);
		proc.stdin.destroy();
	}
});

test("the Windows release RPC still accepts an explicit refusal after the worker scan budget", { skip: process.platform !== "win32" }, async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const { client, writes, reply } = transport();
	const attempt: IdleReleaseAttempt = { nonce: "fixture", disturbed: false, shutdownConfirmed: false };
	const release = requestGuardedRelease(client, attempt, "/fixture-release");
	t.mock.timers.tick(27_000);
	assert.ok(attempt.refuse, "the foreground deadline includes time to report a scan refusal");
	const refusal = { reason: "unverified" } as const;
	attempt.refuse(refusal);
	reply(writes[0]);
	assert.deepEqual(await release, refusal);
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
	let drained = false;
	client.isProcessConfirmedDead = () => drained;
	child.exitCode = 0;
	rpc.handleClose(0);
	assert.equal(client.hasOutstandingRemoteCommands(), true, "guardian exit does not prove containment drain");
	drained = true;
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
	assert.equal(wakeups.length, 0);
	const failure = { type: "response", command: "prompt", id: prompt?.id, success: false, error: "preflight rejected" };
	inject(failure, failure);
	assert.equal(client.hasOutstandingRemoteCommands(), false);
	assert.equal(wakeups.length, 1);
	const wakeup = wakeups[0];
	assert.equal(wakeup?.eventType, "worker_late_prompt_rejection");
	assert.equal(wakeup.untrustedError.text, "preflight rejected");
	assert.doesNotMatch(JSON.stringify(wakeups[0]), /private prompt/);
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
	const waiting = worker.navigate({
		targetId: "target", expectedSessionId: sessionId, expectedInstanceId: "fixture-writer",
	}, controller.signal);
	await tick();
	reply(writes.find(({ message }) => message.type === "get_commands")!, {
		commands: [{ name: NAVIGATION_COMMAND, source: "extension", description: NAVIGATION_CAPABILITY }],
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
	assert.equal(wakeups.length, 1);
	assert.equal(wakeups[0]?.eventType, "worker_late_navigation_receipt");
	assert.equal(wakeups[0]?.outcome, "navigated");
	assert.match(wakeups[0]!.summary, /late navigation receipt.*navigated/i);
	assert.ok(!JSON.stringify(wakeups[0]).includes(result.editorText!));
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
