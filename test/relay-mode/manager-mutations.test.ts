import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { RelayRpcClient, type RpcEvent, type RpcUIResponder } from "../../mpep/relay-mode/rpc-client.ts";
import { COMPACT_COMMAND } from "../../mpep/relay-mode/worker/manager-compact.ts";
import { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import { NAVIGATION_COMMAND } from "../../mpep/relay-mode/worker/navigation.ts";
import { RELAY_COMPACT_PREFIX } from "../../mpep/relay-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

function managed(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "relay-manager-mutation-"));
	const notices: string[] = [];
	const worker = new RelayWorkerManager("manager-mutation", "manager-mutation", dir, dir, {
		remindIntervalPercent: 0, stallTimeoutSeconds: 0, relayPrompt: "", remindPrompt: "", filePath: "",
	}, undefined, "off", undefined, true, { onWakeup: message => notices.push(message), onStateChange() {} });
	const state = worker as unknown as {
		client: RelayRpcClient;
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
	const pending = f.worker.navigate({ targetId: "entry", expectedSessionId: sessionId }, cancellation.signal);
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
	await assert.rejects(f.worker.control("compact"), /outcome is unknown/);
	f.reply(1, {});
	await assert.rejects(f.worker.sendInstruction("must not write", "prompt"), /not reached a confirmed terminal response/);
	assert.equal((await f.worker.navigate({ targetId: "entry", expectedSessionId: f.worker.getSnapshot().sessionId })).outcome, "busy");
	f.inject({ type: "extension_ui_request", id: "compact-done", method: "notify", message: `${RELAY_COMPACT_PREFIX}${nonce}:ok` });
	const sent = f.worker.sendInstruction("allowed after proof", "prompt");
	await tick();
	assert.equal(f.requests[2]?.message, "allowed after proof");
	f.reply(2, { disposition: "started" });
	await sent;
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
