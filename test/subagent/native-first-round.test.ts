import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { getPiInvocation, RpcPromptUnconfirmedError, RpcSessionMismatchError, RpcSubprocess } from "../../mpep/subagent/client.ts";
import { CHILD_CAPABILITY_ENV } from "../../mpep/subagent/extension-guard.ts";
import { resolveSpawnExtensions } from "../../mpep/subagent/extensions.ts";
import { resolveShell } from "../../mpep/subagent/macos-bash-group.cjs";

const busyState = { isStreaming: true, isCompacting: false, pendingMessageCount: 0 };

// Substitute only the I/O boundary; use the actual request IDs, event parser,
// startup handshake and prompt watchdog.
function rpcFixture(t: TestContext) {
	const client = new RpcSubprocess(process.cwd(), [], undefined, undefined, { id: "child" });
	const wire = client as unknown as {
		proc: ChildProcess;
		handshake(proc: ChildProcess, signal: AbortSignal): Promise<void>;
		handleLine(line: string): void;
		sendWithTimeout(command: unknown): Promise<unknown>;
	};
	const requests: Array<{ id: string; type: string }> = [];
	wire.proc = {
		stdin: { write(line: string) { requests.push(JSON.parse(line)); } },
		unref() {},
	} as unknown as ChildProcess;
	client.alive = true;
	const state = t.mock.method(wire, "sendWithTimeout", async () => ({ sessionId: "child", ...busyState }));
	const event = (data: object) => wire.handleLine(JSON.stringify(data));
	return { client, wire, requests, state, event };
}

function mockPromptClock(t: TestContext) {
	let time = 0;
	t.mock.method(performance, "now", () => time);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	return async (ms: number) => {
		time += ms;
		t.mock.timers.tick(ms);
		await Promise.resolve();
	};
}

test("startup rejects the first wrong ID without retry, and warm reuse checks the history path too", async t => {
	const { client, wire, state } = rpcFixture(t);
	const signal = new AbortController().signal;
	state.mock.mockImplementationOnce(async () => ({ sessionId: "unrelated", ...busyState }));
	await assert.rejects(wire.handshake(wire.proc, signal), RpcSessionMismatchError);
	assert.equal(state.mock.callCount(), 1);

	await wire.handshake(wire.proc, signal);
	const expectedFile = path.join(process.cwd(), "child.jsonl");
	state.mock.mockImplementationOnce(async () => ({ sessionId: "child", sessionFile: path.join(process.cwd(), "copy.jsonl"), ...busyState }));
	await assert.rejects(client.verifySession({ id: "child", file: expectedFile }, signal), /sessionFile mismatch/);
	state.mock.mockImplementationOnce(async () => ({ sessionId: "child", sessionFile: expectedFile, ...busyState }));
	await client.verifySession({ id: "child", file: expectedFile }, signal);
});

test("RPC state requires all three Pi 1.8 busy fields", async t => {
	const { client, wire, state } = rpcFixture(t);
	const signal = new AbortController().signal;
	state.mock.mockImplementationOnce(async () => ({ sessionId: "child", isStreaming: false }));
	await assert.rejects(wire.handshake(wire.proc, signal), /Invalid RPC state response/);
	for (const invalid of [
		{ ...busyState, isStreaming: undefined },
		{ ...busyState, isCompacting: "false" },
		{ ...busyState, pendingMessageCount: undefined },
		{ ...busyState, pendingMessageCount: -1 },
		{ ...busyState, pendingMessageCount: 1.5 },
	]) {
		state.mock.mockImplementationOnce(async () => ({ sessionId: "child", ...invalid }));
		await assert.rejects(client.getState(), /Invalid RPC state response/);
	}
});

test("RPC prompt replies require the matching command and a known disposition", async t => {
	const { client, requests, event } = rpcFixture(t);
	for (const [fields, error] of [
		[{ command: undefined, data: { disposition: "started" } }, /matching command/],
		[{ command: "get_state", data: { disposition: "started" } }, /matching command/],
		[{ command: "prompt" }, /prompt disposition/],
		[{ command: "prompt", data: { disposition: "unknown" } }, /prompt disposition/],
	] as const) {
		const reply = client.prompt("task");
		event({ type: "response", id: requests.at(-1)!.id, success: true, ...fields });
		await assert.rejects(reply, error);
	}
	for (const disposition of ["started", "queued", "handled"]) {
		const reply = client.prompt("task");
		event({ type: "response", id: requests.at(-1)!.id, command: "prompt", success: true, data: { disposition } });
		assert.deepEqual(await reply, { disposition });
	}
});

test("busy replies and diagnostic/UI chatter cannot renew an unstarted preflight", async t => {
	const tick = mockPromptClock(t);
	const { client, event } = rpcFixture(t);
	const rejection = assert.rejects(client.prompt("task"), RpcPromptUnconfirmedError);
	await tick(30_000);
	for (let elapsed = 35_000; elapsed <= 120_000; elapsed += 5_000) {
		event({ type: "extension_error" });
		event({ type: "extension_ui_request", id: `noise-${elapsed}`, method: "notify", message: "noise" });
		await tick(5_000);
	}
	await rejection;
});

test("a forward event extends preflight; real run start disarms its watchdog without fabricating acceptance", async t => {
	const tick = mockPromptClock(t);
	const { client, event, requests, state } = rpcFixture(t);
	let accepted = false;
	const prompt = client.prompt("task").then(() => { accepted = true; });
	await tick(30_000);
	for (let elapsed = 35_000; elapsed < 120_000; elapsed += 5_000) await tick(5_000);
	event({ type: "compaction_end" });
	await tick(5_000);
	assert.equal(accepted, false);
	const preflightProbes = state.mock.callCount();
	event({ type: "agent_start" });
	await tick(240_000);
	assert.equal(state.mock.callCount(), preflightProbes);
	assert.equal(accepted, false);
	event({ type: "response", command: "prompt", id: requests[0].id, success: true, data: { disposition: "started" } });
	await prompt;
	assert.equal(accepted, true);
});

test("macOS shell search does not inherit the parent PATH for an explicit environment", t => {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-path-test-"));
	t.after(() => fs.rmSync(root, { recursive: true }));
	const custom = path.join(root, "mpep-custom-test-shell");
	fs.writeFileSync(custom, "", { mode: 0o700 });
	const previous = process.env.PATH;
	process.env.PATH = root;
	t.after(() => {
		if (previous === undefined) delete process.env.PATH;
		else process.env.PATH = previous;
	});
	assert.equal(resolveShell(path.basename(custom), { cwd: root }), custom);
	assert.throws(() => resolveShell(path.basename(custom), { cwd: root, env: {} }), /Cannot resolve/);
	assert.equal(resolveShell(path.basename(custom), { cwd: root, env: { PATH: "" } }), custom);
});

test("macOS Node, Bun script and standalone Pi select the per-session adapter, not a process-wide spawn hook", t => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const bun = Object.getOwnPropertyDescriptor(process.versions, "bun");
	const bunGlobal = Object.getOwnPropertyDescriptor(globalThis, "Bun");
	const executable = Object.getOwnPropertyDescriptor(process, "execPath")!;
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-standalone-cli-"));
	Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
	Reflect.deleteProperty(process.versions, "bun");
	t.after(() => {
		Object.defineProperty(process, "platform", platform);
		if (bun) Object.defineProperty(process.versions, "bun", bun);
		else Reflect.deleteProperty(process.versions, "bun");
		if (bunGlobal) Object.defineProperty(globalThis, "Bun", bunGlobal);
		else Reflect.deleteProperty(globalThis, "Bun");
		Object.defineProperty(process, "execPath", executable);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const extra = ["--mode", "rpc", "--no-extensions"];
	const rpcEntry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
	const adapter = fileURLToPath(new URL("../../mpep/subagent/macos-bash-extension.ts", import.meta.url));
	assert.deepEqual(getPiInvocation(extra), {
		command: process.execPath, args: [rpcEntry, "-e", adapter, ...extra], requiresBashAdapter: true,
	});
	Object.defineProperty(process.versions, "bun", { value: "1.3.3", configurable: true });
	const config = fileURLToPath(new URL("../../mpep/subagent/rpc.bunfig.toml", import.meta.url));
	assert.deepEqual(getPiInvocation(extra), {
		command: process.execPath, controlledBun: true, requiresBashAdapter: true,
		args: ["run", `--config=${config}`, "--no-env-file", "--no-install", rpcEntry, "-e", adapter, ...extra],
	});
	// An embedded entry and the adjacent Pi manifest identify the standalone build, not argv[1].
	const binary = path.join(root, "pi");
	fs.writeFileSync(binary, "");
	fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", bin: { pi: "dist/bundle/cli.js" } }));
	Object.defineProperty(process, "execPath", { ...executable, value: binary });
	Object.defineProperty(globalThis, "Bun", { configurable: true, value: { main: "/$bunfs/root/dist/bun/cli.js" } });
	assert.deepEqual(getPiInvocation(extra), {
		command: process.execPath, args: ["-e", adapter, ...extra], requiresBashAdapter: true,
	});
});

test("Pi retires before serving RPC when its local Bash adapter has no executable helper", { timeout: 15_000 }, async t => {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-adapter-test-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	const entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"));
	const adapter = fileURLToPath(new URL("../../mpep/subagent/macos-bash-extension.ts", import.meta.url));
	const guard = fileURLToPath(new URL("../../mpep/delete-guard/index.ts", import.meta.url));
	const { finalGuard } = await resolveSpawnExtensions([], { cwd: root, projectTrusted: false, instanceDir: root, guard });
	const token = "mac:test-binding";
	const child = spawn(process.execPath, [entry, "--mode", "rpc", "--no-extensions", "--no-session", "--no-approve",
		"-e", adapter, "--extension", finalGuard], {
		cwd: root,
		env: {
			...process.env, PI_CODING_AGENT_DIR: root, MPEP_DELETE_GUARD_CHILD: finalGuard,
			[CHILD_CAPABILITY_ENV]: token, MPEP_POSIX_BASH_ADAPTER_TOKEN: token,
			MPEP_POSIX_GROUP_EXECUTABLE: path.join(root, "missing-native-helper"),
		},
	});
	const closed = once(child, "close");
	t.after(async () => { if (child.exitCode === null) child.kill(); await closed; });
	let stderr = "";
	child.stderr.on("data", chunk => { stderr += chunk; });
	child.stdin.on("error", () => { /* The child is expected to close its RPC inlet. */ });
	child.stdin.write(JSON.stringify({ id: "ready", type: "get_state" }) + "\n");
	const replies = [];
	for await (const line of createInterface({ input: child.stdout })) {
		try { replies.push(JSON.parse(line)); } catch { /* Diagnostics may not be JSON. */ }
	}
	assert.equal((await closed)[0], 1, stderr);
	assert.match(stderr, /missing-native-helper/);
	assert.ok(!replies.some(row => row.type === "response" && row.id === "ready"));
});
