import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { RelayConfig } from "../../mpep/relay-mode/config.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { RelayRoster } from "../../mpep/relay-mode/roster.ts";
import { registerRelayTools } from "../../mpep/relay-mode/tools.ts";
import { RelayLifecycleLock } from "../../mpep/relay-mode/worker/locks.ts";
import { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import { META_FILE, WORKER_LEASE_DIR } from "../../mpep/relay-mode/worker/types.ts";

// Simulate Pi's transport and command context, but run the actual release guard
// in its own process so the child-process check sees real OS processes.
const guard = new URL("../../mpep/relay-mode/worker/release-guard.ts", import.meta.url).href;
const worker = `
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { registerWorkerReleaseGuard, RELEASE_COMMAND } from ${JSON.stringify(guard)};
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const dir = arg("--session-dir");
const saved = arg("--session");
const id = saved ? JSON.parse(fs.readFileSync(saved, "utf8").split("\\n")[0]).id : arg("--session-id");
const file = saved ?? path.join(dir, id + ".jsonl");
const header = { type: "session", version: 3, id, cwd: process.cwd(), timestamp: "2026-11-20T00:00:00.000Z" };
const entries = saved ? fs.readFileSync(saved, "utf8").trim().split("\\n").slice(1).map(JSON.parse) : [
	{ type: "model_change", id: "model", parentId: null, provider: "fixture", modelId: "worker" },
	{ type: "thinking_level_change", id: "thinking", parentId: "model", thinkingLevel: "low" },
];
const inside = name => path.join(dir, name);
const has = name => fs.existsSync(inside(name));
const put = (name, value = "") => fs.writeFileSync(inside(name), value);
const send = (msg, callback) => process.stdout.write(JSON.stringify(msg) + "\\n", callback);
let seq = 0;
let child;
let shutdown;
const handlers = new Map();
const commands = new Map();
registerWorkerReleaseGuard({ on: (name, cb) => handlers.set(name, cb), registerCommand: (name, command) => commands.set(name, command.handler) });
const ctx = {
	isIdle: () => true, hasPendingMessages: () => has("work-after-sample"),
	sessionManager: {
		getSessionDir: () => dir, getSessionId: () => id, getSessionFile: () => file,
		getHeader: () => header, getEntries: () => entries,
		getLeafId: () => has("uncheckpointable") ? null : (entries.at(-1)?.id ?? null),
	},
	ui: { notify: message => send({ type: "extension_ui_request", id: "notify-" + (++seq), method: "notify", message }) },
	shutdown: () => {
		if (has("shutdown-fails")) throw new Error("synthetic shutdown error");
		shutdown = true;
	},
};
createInterface({ input: process.stdin }).on("line", async line => {
	const req = JSON.parse(line);
	if (!req.id) return;
	const reply = (data, success = true) => send({ type: "response", id: req.id, success, data });
	if (req.type === "get_state") {
		const override = has("state.json") ? JSON.parse(fs.readFileSync(inside("state.json"), "utf8")) : {};
		return reply({ sessionId: id, sessionFile: file, isStreaming: false, isCompacting: false, pendingMessageCount: 0, ...override });
	}
	if (req.type === "get_commands") return reply({ commands: has("hide-guard") ? [] : [{ name: RELEASE_COMMAND, source: "extension" }] });
	if (req.type === "get_messages") return reply({ messages: entries });
	if (req.type === "abort") return reply({});
	if (req.type !== "prompt" || !req.message.startsWith("/" + RELEASE_COMMAND + " ")) return reply({});
	put("commit-seen");
	put("meta-at-commit", fs.readFileSync(inside(${JSON.stringify(META_FILE)}), "utf8"));
	if (has("uncertain")) {
		setInterval(() => { if (has("crash-now")) process.exit(7); }, 20).unref();
		return reply({}, false); // Cannot confirm whether the requested shutdown started.
	}
	if (has("resident-child") && !child) {
		child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], detached: true });
		put("resident-pid", String(child.pid));
	}
	if (!has("resident-child") && child) {
		const prior = child;
		child = undefined;
		const exited = new Promise(resolve => prior.once("exit", resolve));
		prior.stdin.end();
		await exited;
	}
	await commands.get(RELEASE_COMMAND)(req.message.slice(RELEASE_COMMAND.length + 2), ctx);
	reply({});
	if (shutdown) {
		handlers.get("session_shutdown")({ reason: "quit" }, ctx);
		process.stdout.write("", () => process.exit(0));
	}
}).on("close", () => { put("stdin-eof"); child?.stdin.end(); process.exit(0); });
`;

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-relay-release-"));
	const previousArgv = process.argv;
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const entry = path.join(root, "worker.mjs");
	fs.writeFileSync(entry, worker);
	process.argv = [process.execPath, entry];
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const mainSessionFile = path.join(root, "main.jsonl");
	const store = RelayRosterStore.open("release-safety", root, { cwd: root, mainSessionFile });
	const managers: RelayWorkerManager[] = [];
	const notices: string[] = [];
	const config: RelayConfig = { relayPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };
	const make = (id: string) => {
		const manager = new RelayWorkerManager(
			"main", "release-safety", root, root, config, undefined, "off", false, false,
			{ onWakeup: message => notices.push(message), onStateChange() {} },
			undefined, undefined, [], undefined, undefined, mainSessionFile, id,
		);
		managers.push(manager);
		return manager;
	};
	t.after(async () => {
		try {
			await Promise.all(managers.map(manager => manager.disposeAsync({ preserveEphemeralDir: true })));
			store.close();
		} finally {
			process.argv = previousArgv;
			if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgent;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	const workerFile = (manager: RelayWorkerManager, name: string) => path.join(manager.dir, name);
	return {
		store, make, notices,
		mark: (manager: RelayWorkerManager, name: string, data = "") => fs.writeFileSync(workerFile(manager, name), data),
		clear: (manager: RelayWorkerManager, name: string) => fs.unlinkSync(workerFile(manager, name)),
	};
}

const file = (manager: RelayWorkerManager, name: string) => path.join(manager.dir, name);
const exists = (manager: RelayWorkerManager, name: string) => fs.existsSync(file(manager, name));
const read = (manager: RelayWorkerManager, name: string) => fs.readFileSync(file(manager, name), "utf8");

async function eventually(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 100 && !condition(); i++) await delay(20);
	assert.ok(condition());
}

test("worker checks late pending work and a live resident child before publishing a lazy checkpoint", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const id = manager.getSnapshot().sessionId;
	const transcript = id + ".jsonl";
	assert.equal(exists(manager, transcript), false);

	f.mark(manager, "work-after-sample");
	await assert.rejects(manager.releaseIdle(), /has pending messages/);
	f.clear(manager, "work-after-sample");
	f.mark(manager, "resident-child");
	await assert.rejects(manager.releaseIdle(), /live child processes.*resident subagents/);
	assert.doesNotThrow(() => process.kill(Number(read(manager, "resident-pid")), 0));
	assert.equal(exists(manager, transcript), false);
	assert.equal(exists(manager, "stdin-eof"), false);
	assert.equal(manager.getSnapshot().shutdownUncertain, undefined);
	f.clear(manager, "resident-child");

	f.mark(manager, "uncheckpointable");
	await assert.rejects(manager.releaseIdle(), /could not save a checkpoint/);
	assert.equal(exists(manager, transcript), false);
	f.clear(manager, "uncheckpointable");
	f.mark(manager, "shutdown-fails");
	await assert.rejects(manager.releaseIdle(), /could not initiate graceful shutdown/);
	assert.equal(exists(manager, transcript), false, "failed shutdown must not leave a file Pi still considers unflushed");
	assert.equal(manager.hasLiveProcess(), true);
	f.clear(manager, "shutdown-fails");

	await manager.releaseIdle();
	assert.equal(exists(manager, "stdin-eof"), false);
	const checkpoint = read(manager, transcript).trim().split("\n").map(line => JSON.parse(line));
	assert.deepEqual(checkpoint.map(entry => entry.type), ["session", "model_change", "thinking_level_change"]);
	const resumed = f.make(manager.workerId);
	await resumed.startReady();
	assert.equal(resumed.getSnapshot().sessionId, id);
	assert.deepEqual(await resumed.fetchMessages(), checkpoint.slice(1));
});

test("release validates an in-slot archive, persists both identity parts, and refuses unknown capability or write failure", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const id = manager.getSnapshot().sessionId;
	f.mark(manager, "hide-guard");
	assert.equal((await manager.fetchMessages()).length, 2);
	await assert.rejects(manager.releaseIdle(), /does not expose the idle-release guard/);
	f.clear(manager, "hide-guard");

	const drift = randomUUID();
	const transcript = drift + ".jsonl";
	f.mark(manager, "state.json", JSON.stringify({ sessionId: drift, sessionFile: path.join(manager.dir, "..", transcript) }));
	await assert.rejects(manager.releaseIdle(), /not safely archived in its slot/);
	f.mark(manager, "state.json", JSON.stringify({ sessionId: drift, sessionFile: file(manager, transcript) }));
	f.mark(manager, transcript, JSON.stringify({ type: "session", id }) + "\n");
	await assert.rejects(manager.releaseIdle(), /not safely archived in its slot/);
	f.mark(manager, transcript, JSON.stringify({ type: "session", id: drift }) + "\n");
	const blocker = file(manager, META_FILE + "." + process.pid + ".tmp");
	fs.mkdirSync(blocker);
	await assert.rejects(manager.releaseIdle(), /could not persist/i);
	assert.equal(manager.getSnapshot().sessionId, id);
	assert.equal(exists(manager, "commit-seen"), false);
	assert.equal(exists(manager, "stdin-eof"), false);
	fs.rmdirSync(blocker);

	// The manager persists the fresh, verified state before dispatch; the actual
	// worker then vetoes the commit because its in-memory session did not switch.
	await assert.rejects(manager.releaseIdle(), /session changed/);
	const meta = JSON.parse(read(manager, "meta-at-commit"));
	assert.equal(meta.sessionId, drift);
	assert.equal(meta.sessionFile, file(manager, transcript));
	assert.equal(manager.hasLiveProcess(), true);
});

test("uncertain shutdown counts toward capacity but is not a healthy peer, and a later crash stays visible", async t => {
	const f = fixture(t);
	const roster = new RelayRoster(f.store, f.make, () => {});
	await roster.restore();
	await roster.manage("create");
	const worker = roster.getWorker("w1");
	f.mark(worker, "uncertain");
	await assert.rejects(roster.manage("release", "w1"), /writer ownership was not released.*relay_control/);
	assert.equal(roster.row("w1").snapshot?.shutdownUncertain, true);
	assert.ok(new RelayLifecycleLock(file(worker, WORKER_LEASE_DIR)).activePid());
	assert.deepEqual(roster.liveIds(), ["w2"]);
	assert.equal((await roster.manage("list")).aliveCount, 2);
	await assert.rejects(roster.manage("release", "w2"), /at least one live relay worker must remain/);

	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
	const capture: Pick<ExtensionAPI, "registerTool"> = {
		registerTool(tool) { tools.set(tool.name, tool as never); },
	};
	registerRelayTools(capture as ExtensionAPI, {
		isActive: () => true,
		getRow: (_ctx, id) => roster.row(id),
		useWorker: (_ctx, id, op) => roster.useWorker(id, op),
		recover: (_ctx, id, action, signal) => roster.recover(id, action, signal),
		manage: (_ctx, action, id) => roster.manage(action, id),
	});
	const list = await tools.get("relay_worker")!.execute("call", { action: "list" }, undefined, undefined, {});
	assert.match(list.content[0]!.text, /w1: shutdown uncertain.*counts toward the limit.*relay_control\(\{ action: "restart", workerId: "w1"/);
	for (let i = 0; i < 4; i++) await roster.manage("create");
	await assert.rejects(roster.manage("create"), /process limit \(6\)/);

	f.mark(worker, "crash-now");
	await eventually(() => !worker.hasLiveProcess() && f.notices.some(notice => notice.includes("exited unexpectedly (code 7)")));
	assert.match(worker.getSnapshot().lastError ?? "", /exited unexpectedly \(code 7\)/);
	assert.equal(new RelayLifecycleLock(file(worker, WORKER_LEASE_DIR)).activePid(), process.pid);
	assert.equal((await roster.manage("list")).aliveCount, 5);
});
