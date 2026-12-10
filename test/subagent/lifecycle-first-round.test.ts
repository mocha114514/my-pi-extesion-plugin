import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager } from "@earendil-works/pi-coding-agent";
import extension from "../../mpep/subagent/index.ts";
import { finishReleaseArchive } from "../../mpep/christina-mode/worker/release-guard.ts";
import { RpcSubprocess, type RpcEvent } from "../../mpep/subagent/client.ts";
import { agentsDir, instanceDir, legacyV2MainSessionKey, mainSessionIdentity, mainSessionStorageKey } from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool } from "../../mpep/subagent/pool.ts";

import { sandbox } from "./helpers/lifecycle-runner.ts";

test("reload and SDK runners keep independent ownership; 429 does not consume a recovery projection", async t => {
	const { root, runner } = sandbox(t);
	const original = runner();
	const identity = mainSessionIdentity(undefined, root, original.id);
	const writeMailbox = (key: string, id: string, mainSession?: unknown) => {
		const dir = instanceDir(key, id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ id, agent: "test", task: "", sessionId: randomUUID(),
			cwd: root, status: "recovered", createdAt: 1, updatedAt: 1, mainSession }));
	};
	const legacy = legacyV2MainSessionKey(identity);
	const key = mainSessionStorageKey(identity);
	writeMailbox(legacy, "test-proven", identity);
	writeMailbox(legacy, "test-unknown");
	writeMailbox(key, "wrong-parent", { ...identity, sessionId: "other" });
	await original.emit("session_start");
	const other = runner();
	await other.emit("session_start");
	const list = await original.call("subagent_list", {});
	assert.match(list.content[0].text, /test-proven/);
	assert.doesNotMatch(list.content[0].text, /test-unknown|wrong-parent/);
	assert.ok(fs.existsSync(instanceDir(legacy, "test-unknown")));
	assert.ok(!fs.existsSync(instanceDir(legacy, "test-proven")));
	const projected = async (r: typeof original) => (await r.emit("context", { messages: [] }))?.messages?.map((m: { content: string }) => m.content).join("") ?? "";
	assert.match(await projected(original), /test-proven/);
	await original.emit("message_end", { message: { role: "assistant", stopReason: "error", errorMessage: "429" } });
	assert.match(await projected(original), /test-proven/);
	await original.emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
	assert.doesNotMatch(await projected(original), /test-proven/);
	assert.equal(await projected(other), "");

	fs.writeFileSync(path.join(agentsDir(), "added.md"), "---\nname: added-test-role\ndescription: test role\n---\nTest.");
	assert.doesNotMatch(original.tools.get("subagent")!.description, /added-test-role/);
	await original.call("subagent_list", {});
	assert.doesNotMatch(original.tools.get("subagent")!.description, /added-test-role/);
	const recovered = await original.call("subagent_check", { instance: "test-proven" });
	assert.equal(recovered.isError, true);
	assert.match(recovered.content[0].text, /interrupted and has no result/);
	const dir = instanceDir(key, "test-proven");
	const { sessionId } = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
	fs.writeFileSync(path.join(dir, `2026-11-24T00-00-00_${sessionId}.jsonl`), JSON.stringify({
		type: "session", version: 3, id: sessionId, timestamp: "2026-11-24T00:00:00.000Z", cwd: root,
	}) + "\n");
	const kept = await original.call("subagent_decide", { instance: "test-proven", decision: "keep" });
	assert.equal(kept.details.history, "resumable");
	assert.equal(kept.details.continuation, "unavailable"); // History exists; its role definition does not.
	assert.match(kept.content[0].text, /definition is unavailable/);
	await original.call("subagent_decide", { instance: "test-proven", decision: "drop" });
	await original.shutdown();
	assert.match((await other.call("subagent_list", {})).content[0].text, /none/i);
	const reloaded = runner(original.id);
	await reloaded.emit("session_start");
	assert.match(reloaded.tools.get("subagent")!.description, /added-test-role/);
});

test("two real Pi SDK sessions retain separate extension runners across reload", async t => {
	const { root } = sandbox(t);
	const sessions: Awaited<ReturnType<typeof createAgentSession>>["session"][] = [];
	const errors: string[] = [];
	async function open() {
		const agentDir = process.env.PI_CODING_AGENT_DIR!;
		const resourceLoader = new DefaultResourceLoader({ cwd: root, agentDir,
			extensionFactories: [extension], noExtensions: true, noSkills: true,
			noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader,
			sessionManager: SessionManager.inMemory(root), noTools: "builtin",
		});
		sessions.push(session);
		await session.bindExtensions({ mode: "rpc", onError: e => errors.push(e.error) });
		return session;
	}
	const list = async (s: typeof sessions[number]) => s.getToolDefinition("subagent_list")!.execute(
		"test", {}, undefined, undefined, s.extensionRunner.createToolContext("test", undefined),
	);
	try {
		const a = await open();
		const b = await open();
		assert.notEqual(a.sessionId, b.sessionId);
		assert.match(JSON.stringify(await list(a)), /Instances: none/);
		fs.writeFileSync(path.join(agentsDir(), "sdk-role.md"), "---\nname: sdk-role\ndescription: test\n---\nTest.");
		await a.reload();
		assert.match(a.getToolDefinition("subagent")!.description, /sdk-role/);
		assert.doesNotMatch(b.getToolDefinition("subagent")!.description, /sdk-role/);
		assert.match(JSON.stringify(await list(b)), /Instances: none/);
		assert.deepEqual(errors, []);
	} finally {
		for (const s of sessions.reverse()) {
			await s.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			s.dispose();
		}
	}
});



test("the Pi 1.8 child reports a registered local command as handled without a model turn", { timeout: 30_000 }, async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	const add = t.mock.method(InstancePool.prototype, "add");
	const command = path.join(root, "local-command.mjs");
	fs.writeFileSync(command, 'export default pi => pi.registerCommand("local-receipt", { description: "test", handler() {} });');
	fs.writeFileSync(path.join(agentsDir(), "local-sdk.md"), [
		"---", "name: local-sdk", "description: test", "extensions:", `  - ${JSON.stringify(command)}`, "---", "Test.",
	].join("\n"));
	await r.emit("session_start");
	try {
		await r.call("subagent", { agent: "local-sdk", name: "receipt", task: "/local-receipt" });
		const instance = add.mock.calls.at(-1)!.arguments[0];
		await instance.runPromise;
		const result = await r.call("subagent_check", { instance: instance.meta.id });
		assert.equal(result.isError, false);
		assert.match(result.content[0].text, /no model turn started/);
	} finally {
		const instance = add.mock.calls.at(-1)?.arguments[0];
		if (instance && fs.existsSync(instance.dir)) await r.call("subagent_decide", { instance: instance.meta.id, decision: "drop" });
	}
});

test("subagent results stay unchanged as a child runs and keep the Pi archive releasable", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	fs.writeFileSync(path.join(agentsDir(), "snapshot.md"), "---\nname: snapshot\ndescription: fixture\n---\nTest.");
	await r.emit("session_start");

	// Keep the real extension, dispatcher and mailbox; feed deterministic child RPC events.
	const listeners = new Set<(event: RpcEvent) => void>();
	const emit = (event: RpcEvent) => { for (const listener of listeners) listener(event); };
	t.mock.method(RpcSubprocess.prototype, "onEvent", (listener: (event: RpcEvent) => void) => {
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	});
	t.mock.method(RpcSubprocess.prototype, "start", async function (this: RpcSubprocess) { this.alive = true; });
	t.mock.method(RpcSubprocess.prototype, "stopAndConfirm", async function (this: RpcSubprocess) { this.alive = false; });
	t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "started" }));
	let busy = true;
	t.mock.method(RpcSubprocess.prototype, "getState", async () => ({
		sessionId: "child", isStreaming: busy, isCompacting: false, pendingMessageCount: 0,
	}));
	const add = t.mock.method(InstancePool.prototype, "add");

	const result = await r.call("subagent", { agent: "snapshot", name: "test", task: "fixture" });
	const instance = add.mock.calls.at(-1)!.arguments[0];
	const archiveDir = path.join(root, "worker-archive");
	const manager = SessionManager.create(root, archiveDir);
	manager.appendMessage({ role: "user", content: "Run the fixture", timestamp: Date.now() });
	manager.appendMessage({ role: "toolResult", toolCallId: "call", toolName: "subagent",
		content: result.content, details: result.details, isError: false, timestamp: Date.now() });
	const sessionFile = manager.getSessionFile()!;
	const saved = fs.readFileSync(sessionFile, "utf8");

	const stream = (delta: string) => emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });
	stream("first");
	const runningCheck = await r.call("subagent_check", { instance: instance.meta.id });
	assert.equal(runningCheck.details.status, "running");
	stream(" second");
	emit({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop", usage: { input: 12, output: 1 },
		content: [{ type: "text", text: "done" }] }] });
	busy = false;
	emit({ type: "agent_settled", aborted: false });
	await instance.runPromise;

	assert.deepEqual(instance.displayItems, [{ type: "text", text: "first second" }]);
	assert.equal(instance.usage.input, 12);
	assert.deepEqual(result.details.displayItems, []);
	assert.deepEqual(result.details.usage, emptyUsage());
	assert.deepEqual(runningCheck.details.displayItems, [{ type: "text", text: "first" }]);
	assert.deepEqual(runningCheck.details.usage, emptyUsage());

	const finishedCheck = await r.call("subagent_check", { instance: instance.meta.id });
	assert.equal(finishedCheck.details.usage.input, 12);
	assert.notEqual(finishedCheck.details.usage, instance.usage);
	assert.notEqual(finishedCheck.details.displayItems, instance.displayItems);
	assert.notEqual(finishedCheck.details.displayItems[0], instance.displayItems[0]);

	let released = false;
	assert.equal(finishReleaseArchive(manager, { sessionFile, sessionId: manager.getSessionId(), empty: false }, () => {
		released = true;
	}), undefined);
	assert.equal(released, true);
	assert.equal(fs.readFileSync(sessionFile, "utf8"), saved);
});

test("aborting a fresh startup waits for its owner; a resumed turn flushes a held delivery", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	fs.writeFileSync(path.join(agentsDir(), "plain.md"), "---\nname: plain\ndescription: no provider needed\n---\nTest.");
	await r.emit("session_start");
	let entered!: () => void;
	const ready = new Promise<void>(resolve => { entered = resolve; });
	const start = t.mock.method(RpcSubprocess.prototype, "start", async function (signal: AbortSignal) {
		entered();
		await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
	});
	const dispatch = r.call("subagent", { agent: "plain", name: "first", task: "task" });
	const rejected = assert.rejects(dispatch, /aborted/i);
	await Promise.race([ready, dispatch]);
	const check = await r.call("subagent_check", { instance: "plain-first" });
	assert.equal(check.details.status, "starting");
	assert.match(check.content[0].text, /not been dispatched/i);
	await r.call("subagent_abort", { instance: "plain-first" });
	await rejected;
	assert.match((await r.call("subagent_list", {})).content[0].text, /none/i);
	const key = mainSessionStorageKey(mainSessionIdentity(undefined, root, r.id));
	assert.ok(!fs.existsSync(instanceDir(key, "plain-first")));

	// A concurrent explicit drop owns deletion, but must not remove the directory
	// before the original startup reports that its installer has drained.
	const began = Promise.withResolvers<void>();
	const cancelled = Promise.withResolvers<void>();
	const drain = Promise.withResolvers<void>();
	start.mock.mockImplementation(async function (signal: AbortSignal) {
		began.resolve();
		await new Promise<void>(resolve => signal.addEventListener("abort", () => {
			cancelled.resolve(); resolve();
		}, { once: true }));
		await drain.promise;
		throw signal.reason;
	});
	const pending = r.call("subagent", { agent: "plain", name: "drop", task: "task" });
	const stopped = assert.rejects(pending, /dropped during startup/i);
	await Promise.race([began.promise, pending]);
	const dropping = r.call("subagent_decide", { instance: "plain-drop", decision: "drop" });
	try {
		await Promise.race([cancelled.promise, dropping]);
		assert.ok(fs.existsSync(instanceDir(key, "plain-drop")));
	} finally { drain.resolve(); }
	await Promise.all([dropping, stopped]);
	assert.ok(!fs.existsSync(instanceDir(key, "plain-drop")));

	// No OS child is launched in this test. Use the ordinary dispatcher and real mailbox for delivery.
	start.mock.mockImplementation(async function (this: RpcSubprocess) { this.alive = true; });
	t.mock.method(RpcSubprocess.prototype, "prompt", async () => ({ disposition: "handled" }));
	t.mock.method(RpcSubprocess.prototype, "getState", async () => ({ sessionId: "child", isStreaming: false, isCompacting: false, pendingMessageCount: 0 }));
	const add = t.mock.method(InstancePool.prototype, "add");
	await r.emit("session_before_compact");
	await r.call("subagent", { agent: "plain", name: "second", task: "local command" });
	await add.mock.calls.at(-1)!.arguments[0].runPromise;
	assert.equal(r.notices.length, 0);
	await r.emit("session_compact");
	await r.emit("turn_start");
	assert.match(r.notices.join(""), /no model turn started/);
	await r.call("subagent_decide", { instance: "plain-second", decision: "drop" });
});
