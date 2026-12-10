import assert from "node:assert/strict";
import { setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { randomUUID } from "node:crypto";
import fsMutable, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { ChristinaConfig } from "../../mpep/christina-mode/config.ts";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { ChristinaRoster } from "../../mpep/christina-mode/roster.ts";
import type { ChristinaRpcClient } from "../../mpep/christina-mode/rpc-client.ts";
import { registerChristinaTools } from "../../mpep/christina-mode/tools.ts";
import { ChristinaLifecycleLock } from "../../mpep/christina-mode/worker/locks.ts";
import {
	finishReleaseArchive, isReservedReleaseCommand, registerWorkerReleaseGuard, releaseCommand, RELEASE_CAPABILITY, RELEASE_COMMAND,
	RELEASE_IDENTITY_FENCE, releaseIdentityUnresolved, setReleaseIdentityUnresolved,
} from "../../mpep/christina-mode/worker/release-guard.ts";
import { newReleaseAuthority, RELEASE_PUBLIC_KEY_ENV } from "../../mpep/christina-mode/worker/release-authority.ts";
import type { WorkerActivity } from "../../mpep/christina-mode/worker/manager-activity.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { META_FILE, WORKER_LEASE_DIR } from "../../mpep/christina-mode/worker/types.ts";

test("legacy v1 release requests are handled with a matching refusal only", async t => {
	const inheritedKey = process.env[RELEASE_PUBLIC_KEY_ENV];
	// Registering the guard must not bind the test process to the host's release key.
	delete process.env[RELEASE_PUBLIC_KEY_ENV];
	t.after(() => {
		if (inheritedKey === undefined) delete process.env[RELEASE_PUBLIC_KEY_ENV];
		else process.env[RELEASE_PUBLIC_KEY_ENV] = inheritedKey;
	});

	type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
	const commands = new Map<string, Command>();
	const pi = {
		on() {},
		registerCommand(name: string, command: Command) { commands.set(name, command); },
	} as unknown as ExtensionAPI;
	registerWorkerReleaseGuard(pi, {
		pendingNextTurn: () => assert.fail("legacy release must not probe the worker"),
		ownsMcpChild: () => assert.fail("legacy release must not probe children"),
	});
	const oldCommand = "mpep-christina-release-idle";
	const nonce = randomUUID();
	const args = Buffer.from(JSON.stringify({
		nonce, sessionId: "old", sessionFile: path.join(tmpdir(), "old.jsonl"), empty: true,
	})).toString("base64url");
	const notices: string[] = [];
	const ctx = {
		get sessionManager() { return assert.fail("legacy release must not touch the session"); },
		ui: { notify(message: string) { notices.push(message); } },
		shutdown() { assert.fail("legacy release must not shut down"); },
	} as unknown as ExtensionCommandContext;
	assert.notEqual(RELEASE_COMMAND, oldCommand);
	assert.equal(commands.get(RELEASE_COMMAND)?.description, RELEASE_CAPABILITY);
	assert.notEqual(commands.get(oldCommand)?.description, RELEASE_CAPABILITY);
	assert.equal(isReservedReleaseCommand(`/${oldCommand}`), true);
	assert.equal(isReservedReleaseCommand(`/${RELEASE_COMMAND}`), true);
	// A normal handler return is what Pi ACKs as a handled RPC prompt.
	assert.equal(await commands.get(oldCommand)!.handler(args, ctx), undefined);
	assert.deepEqual(notices, [`mpep-christina-release:v1:${nonce}:unverified`]);
});

test("clearing the release identity fence restores the fence on sync failure, including after ENOENT", t => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-release-fence-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	setReleaseIdentityUnresolved(dir, true);
	assert.equal(releaseIdentityUnresolved(dir), true);
	if (process.platform !== "win32") {
		const sync = t.mock.method(fsMutable, "fsyncSync", () => {
			throw Object.assign(new Error("sync failed"), { code: "EIO" });
		});
		syncBuiltinESMExports();
		try {
			assert.throws(() => setReleaseIdentityUnresolved(dir, false), /durably clear/);
			assert.equal(releaseIdentityUnresolved(dir), true, "unconfirmed removal must leave a visible fence");
			fs.unlinkSync(path.join(dir, RELEASE_IDENTITY_FENCE));
			assert.throws(() => setReleaseIdentityUnresolved(dir, false), /durably clear/);
			assert.equal(releaseIdentityUnresolved(dir), true, "an ENOENT retry still needs a durable directory sync");
		} finally {
			sync.mock.restore();
			syncBuiltinESMExports();
		}
	}
	setReleaseIdentityUnresolved(dir, false);
	assert.equal(releaseIdentityUnresolved(dir), false);
});

test("release admission is bound to the launching manager, exact request, and one attempt across reload", async t => {
	const issuer = newReleaseAuthority();
	const other = newReleaseAuthority();
	const old = process.env[RELEASE_PUBLIC_KEY_ENV];
	process.env[RELEASE_PUBLIC_KEY_ENV] = issuer.publicKey;
	t.after(() => {
		if (old === undefined) delete process.env[RELEASE_PUBLIC_KEY_ENV];
		else process.env[RELEASE_PUBLIC_KEY_ENV] = old;
	});
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-admission-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const identity = { sessionId: "abc", sessionFile: path.join(dir, "abc.jsonl"), empty: true };
	const nonce = randomUUID();
	const signed = issuer.authorize(nonce, identity);
	const notices: string[] = [];
	const ctx = {
		sessionManager: { getSessionDir: () => dir, getSessionId: () => "abc", getSessionFile: () => identity.sessionFile },
		ui: { notify: (message: string) => notices.push(message) }, isIdle: () => false,
		shutdown: () => assert.fail("no request may close this worker"),
	} as unknown as ExtensionCommandContext;
	function loadGuard() {
		const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
		registerWorkerReleaseGuard({ on() {}, registerCommand: commands.set.bind(commands) } as unknown as ExtensionAPI,
			{ pendingNextTurn: () => false, ownsMcpChild: () => false });
		return commands.get(RELEASE_COMMAND)!.handler;
	}
	const args = (command: string) => command.slice(command.indexOf(" ") + 1);
	const handle = loadGuard();
	await handle(Buffer.from(JSON.stringify({ nonce, ...identity })).toString("base64url"), ctx);
	await handle(args(releaseCommand(nonce, identity, other.authorize(nonce, identity))), ctx);
	await handle(args(releaseCommand(nonce, { ...identity, empty: false }, signed)), ctx);
	await handle(args(releaseCommand(nonce, identity, signed)), ctx);
	await loadGuard()(args(releaseCommand(nonce, identity, signed)), ctx);
	assert.deepEqual(notices.map(notice => notice.split(":").at(-1)), ["admission", "admission", "admission", "busy", "admission"]);
});

test("a final process refusal rolls back a verified lazy checkpoint before returning to Pi", t => {
	const dir = fs.mkdtempSync(path.join(tmpdir(), "mpep-final-probe-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const file = path.join(dir, "abc.jsonl");
	const header = { type: "session", version: 3, id: "abc", cwd: dir, timestamp: new Date().toISOString() };
	const session = { getHeader: () => header, getSessionDir: () => dir, getEntries: () => [], getLeafId: () => null };
	const result = finishReleaseArchive(session as Parameters<typeof finishReleaseArchive>[0],
		{ sessionId: "abc", sessionFile: file, empty: true }, () => assert.fail("managed work must not be stopped"), () => {
			assert.equal(fs.existsSync(file), true, "the final process check runs after archive publication");
			return "children";
		});
	assert.equal(result, "children");
	assert.equal(fs.existsSync(file), false, "Pi still owns a lazy, unpublished filename on refusal");
});

// Simulate Pi's transport and command context, but run the actual release guard
// in its own process so the child-process check sees real OS processes.
const guard = new URL("../../mpep/christina-mode/worker/release-guard.ts", import.meta.url).href;
const childProbe = new URL("../../mpep/christina-mode/worker/release-children.ts", import.meta.url).href;
const worker = `
import { spawn } from "node:child_process";
import fsMutable, * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { childStatus } from ${JSON.stringify(childProbe)};
import { registerWorkerReleaseGuard, RELEASE_COMMAND, RELEASE_CAPABILITY } from ${JSON.stringify(guard)};
const arg = name => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
const dir = arg("--session-dir");
const saved = arg("--session");
let id = saved ? JSON.parse(fs.readFileSync(saved, "utf8").split("\\n")[0]).id : arg("--session-id");
let file = saved ?? path.join(dir, id + ".jsonl");
let header = { type: "session", version: 3, id, cwd: process.cwd(), timestamp: "2026-11-20T00:00:00.000Z" };
const defaults = [
	{ type: "model_change", id: "model", parentId: null, provider: "fixture", modelId: "worker" },
	{ type: "thinking_level_change", id: "thinking", parentId: "model", thinkingLevel: "low" },
];
let entries = saved ? fs.readFileSync(saved, "utf8").trim().split("\\n").slice(1).map(JSON.parse) : defaults;
if (saved && !entries.length && !fs.existsSync(path.join(dir, "no-entries"))) {
	entries = defaults;
	fs.appendFileSync(saved, defaults.map(entry => JSON.stringify(entry)).join("\\n") + "\\n");
}
const inside = name => path.join(dir, name);
const has = name => fs.existsSync(inside(name));
const put = (name, value = "") => fs.writeFileSync(inside(name), value);
const unlink = fs.unlinkSync;
fsMutable.unlinkSync = target => {
	if (has("hold-checkpoint-link") && /^\\.release-.*\\.tmp$/.test(path.basename(String(target)))) {
		throw Object.assign(new Error("failed to remove staging link"), { code: "EIO" });
	}
	return unlink(target);
};
syncBuiltinESMExports();
const send = (msg, callback) => process.stdout.write(JSON.stringify(msg) + "\\n", callback);
let seq = 0;
let child;
let shutdown;
const handlers = new Map();
const commands = new Map();
registerWorkerReleaseGuard({ on: (name, cb) => handlers.set(name, cb), registerCommand: (name, command) => commands.set(name, command.handler) }, {
	pendingNextTurn: () => has("next-turn-unknown") ? undefined : has("next-turn"),
	ownsMcpChild: () => false,
});
const ctx = {
	isIdle: () => true, hasPendingMessages: () => has("work-after-sample"),
	sessionManager: {
		getSessionDir: () => dir, getSessionId: () => id, getSessionFile: () => file,
		getHeader: () => header, getEntries: () => has("no-entries") ? [] : entries,
		getLeafId: () => has("no-entries") || has("leaf-root") ? null : has("leaf-first") ? entries[0]?.id : (entries.at(-1)?.id ?? null),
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
	const reply = (data) => send({ type: "response", id: req.id, command: req.type, success: true, data });
	const reject = (error) => send({ type: "response", id: req.id, command: req.type, success: false, error });
	if (req.type === "get_state") {
		if (has("crash-without-release")) return process.exit(7);
		const override = has("state.json") && !(has("refresh-actual") && has("commit-seen"))
			? JSON.parse(fs.readFileSync(inside("state.json"), "utf8")) : {};
		return reply({ sessionId: id, sessionFile: file, isStreaming: false, isCompacting: false, pendingMessageCount: 0, ...override });
	}
	if (req.type === "get_commands") {
		if (has("compact-end-in-preflight")) send({ type: "compaction_end" });
		put("commands-seen");
		if (has("hold-commands")) return setTimeout(() => reply({ commands: [] }), 150);
		return reply({ commands: has("hide-guard") ? [] : [{ name: RELEASE_COMMAND, source: "extension", description: RELEASE_CAPABILITY }] });
	}
	if (req.type === "get_session_stats" && has("slow-stats")) {
		fs.appendFileSync(inside("stats-start"), "request\\n");
		return setTimeout(() => { put("stats-end"); reply({}); }, 250);
	}
	if (req.type === "get_messages") return reply({ messages: entries });
	if (req.type === "abort") return reply();
	if (req.type === "prompt" && req.message.startsWith("/fixture-lazy ")) {
		id = req.message.split(" ")[1];
		file = path.join(dir, id + ".jsonl");
		header = { ...header, id };
		entries = defaults;
		return reply({ disposition: "handled" });
	}
	if (req.type === "prompt" && req.message === "/fixture-log-tip") {
		const tip = { type: "custom", id: "tip", parentId: entries.at(-1).id };
		entries = [...entries, tip];
		fs.appendFileSync(file, JSON.stringify(tip) + "\\n");
		return reply({ disposition: "handled" });
	}
	if (req.type === "prompt" && req.message === "/fixture-stop-resident") {
		const prior = child;
		child = undefined;
		const closed = new Promise(resolve => prior.once("close", resolve));
		prior.stdin.end();
		await closed;
		// OS process-list notifications can lag behind the child's close event.
		for (let i = 0; i < 8; i++) {
			if (childStatus(() => false) === "clear") return reply({ drained: true });
			await delay(50);
		}
		return reply({ drained: false });
	}
	if (req.type === "prompt" && req.message === "/hold-remote") {
		put("remote-seen");
		return setTimeout(() => reply({ disposition: "handled" }), 350);
	}
	if (req.type !== "prompt" || !req.message.startsWith("/" + RELEASE_COMMAND + " ")) return reply({});
	put("commit-seen");
	if (has("slow-stats") && !has("stats-end")) return reject("Earlier stats request is still active");
	put("meta-at-commit", fs.readFileSync(inside(${JSON.stringify(META_FILE)}), "utf8"));
	if (has(${JSON.stringify(RELEASE_IDENTITY_FENCE)})) put("fence-at-commit");
	if (has("uncertain")) {
		setInterval(() => { if (has("crash-now")) process.exit(7); }, 20).unref();
		return reject("Synthetic release failure"); // Cannot confirm whether shutdown started.
	}
	if (has("resident-child") && !child) {
		child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
			stdio: ["pipe", "ignore", "ignore"], detached: process.platform !== "win32", windowsHide: true,
		});
		put("resident-pid", String(child.pid));
	}
	await commands.get(RELEASE_COMMAND)(req.message.slice(RELEASE_COMMAND.length + 2), ctx);
	reply({ disposition: "handled" });
	if (shutdown) {
		if (has("damage-at-quit")) fs.appendFileSync(file, "{broken}\\n");
		handlers.get("session_shutdown")({ reason: "quit" }, ctx);
		process.stdout.write("", () => process.exit(0));
	}
}).on("close", () => { put("stdin-eof"); child?.stdin.end(); process.exit(0); });
`;

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-release-"));
	const previousArgv = process.argv;
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const entry = path.join(root, "worker.mjs");
	fs.writeFileSync(entry, worker);
	process.argv = [process.execPath, entry];
	t.after(setChristinaPiEntryForTest(entry));
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const mainSessionFile = path.join(root, "main.jsonl");
	const store = ChristinaRosterStore.open("release-safety", root, { cwd: root, mainSessionFile });
	const managers: ChristinaWorkerManager[] = [];
	const notices: ChristinaWorkerEventPayload[] = [];
	const config: ChristinaConfig = { christinaPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };
	const make = (id: string) => {
		const manager = new ChristinaWorkerManager(
			"main", "release-safety", root, root, config, undefined, "off", false, false,
			{ onWakeup: event => notices.push(event), onStateChange() {} },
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
	const workerFile = (manager: ChristinaWorkerManager, name: string) => path.join(manager.dir, name);
	return {
		store, make, notices,
		mark: (manager: ChristinaWorkerManager, name: string, data = "") => fs.writeFileSync(workerFile(manager, name), data),
		clear: (manager: ChristinaWorkerManager, name: string) => fs.unlinkSync(workerFile(manager, name)),
	};
}

const file = (manager: ChristinaWorkerManager, name: string) => path.join(manager.dir, name);
const clientOf = (manager: ChristinaWorkerManager) => (manager as unknown as { client: ChristinaRpcClient }).client;
const exists = (manager: ChristinaWorkerManager, name: string) => fs.existsSync(file(manager, name));
const read = (manager: ChristinaWorkerManager, name: string) => fs.readFileSync(file(manager, name), "utf8");

async function eventually(condition: () => boolean): Promise<void> {
	for (let i = 0; i < 100 && !condition(); i++) await delay(20);
	assert.ok(condition());
}

test("worker checks late pending work and a live resident child before publishing a lazy checkpoint", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const id = randomUUID();
	await manager.sendInstruction(`/fixture-lazy ${id}`, "prompt");
	const transcript = id + ".jsonl";
	assert.equal(exists(manager, transcript), false);

	f.mark(manager, "work-after-sample");
	await assert.rejects(manager.releaseIdle(), /has pending messages/);
	f.clear(manager, "work-after-sample");
	f.mark(manager, "resident-child");
	await assert.rejects(manager.releaseIdle(), /live child processes.*resident subagents/);
	assert.doesNotThrow(() => process.kill(Number(read(manager, "resident-pid")), 0));
	assert.equal(exists(manager, transcript), false);
	assert.equal(JSON.parse(read(manager, META_FILE)).sessionFile, undefined, "a refusal must never pin a lazy filename");
	assert.equal(exists(manager, "stdin-eof"), false);
	assert.equal(manager.getSnapshot().shutdownUncertain, undefined);
	f.clear(manager, "resident-child");
	assert.deepEqual(await clientOf(manager).prompt("/fixture-stop-resident", undefined, undefined, 15_000), { drained: true });

	f.mark(manager, "next-turn");
	await assert.rejects(manager.releaseIdle(), /pending extension messages for the next turn/);
	f.clear(manager, "next-turn");
	f.mark(manager, "next-turn-unknown");
	await assert.rejects(manager.releaseIdle(), /could not verify whether extension messages/);
	f.clear(manager, "next-turn-unknown");
	f.mark(manager, "leaf-root");
	await assert.rejects(manager.releaseIdle(), /active session leaf would not be restored/);
	assert.equal(exists(manager, transcript), false);
	f.clear(manager, "leaf-root");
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
	for (const marker of ["leaf-first", "leaf-root"]) {
		f.mark(resumed, marker);
		await assert.rejects(resumed.releaseIdle(), /active session leaf would not be restored/);
		f.clear(resumed, marker);
		assert.equal(resumed.hasLiveProcess(), true);
	}
	// The live in-memory tip is now correct, but a different persisted tip
	// would still make Pi reopen the wrong branch.
	const clean = read(resumed, transcript);
	f.mark(resumed, transcript, clean + JSON.stringify({ type: "custom", id: "other-branch", parentId: "model" }) + "\n");
	await assert.rejects(resumed.releaseIdle(), /active session leaf would not be restored/);
	f.mark(resumed, transcript, clean);
	await resumed.releaseIdle();
});

test("release keeps Pi running if the active chain is broken or a lazy checkpoint is still hardlinked", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const saved = manager.getSnapshot().sessionId + ".jsonl";
	await manager.sendInstruction("/fixture-log-tip", "prompt");
	const complete = read(manager, saved);
	const rows = complete.trimEnd().split("\n");
	assert.equal(rows.length, 4);
	f.mark(manager, saved, [rows[0], rows[1], rows[3]].join("\n") + "\n");
	await assert.rejects(manager.releaseIdle(), /active session leaf would not be restored/);
	assert.equal(manager.hasLiveProcess(), true);
	f.mark(manager, saved, complete);

	const lazy = randomUUID();
	await manager.sendInstruction(`/fixture-lazy ${lazy}`, "prompt");
	f.mark(manager, "hold-checkpoint-link");
	await assert.rejects(manager.releaseIdle(), /could not save a checkpoint/);
	assert.equal(manager.hasLiveProcess(), true);
	assert.equal(exists(manager, lazy + ".jsonl"), false);
	assert.equal(exists(manager, "stdin-eof"), false);
	f.clear(manager, "hold-checkpoint-link");
	await manager.releaseIdle();
});

test("release accepts null when both lazy and saved sessions really have no leaf", async t => {
	const f = fixture(t);
	const worker = f.make(f.store.allocate());
	await worker.startReady();
	await worker.sendInstruction(`/fixture-lazy ${randomUUID()}`, "prompt");
	f.mark(worker, "no-entries");
	await worker.releaseIdle();
	const transcript = worker.getSnapshot().sessionId + ".jsonl";
	assert.equal(read(worker, transcript).trim().split("\n").length, 1);
	const resumed = f.make(worker.workerId);
	await resumed.startReady();
	await resumed.releaseIdle();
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
	assert.equal(manager.getSnapshot().sessionId, id);
	await assert.rejects(manager.control("restart"), /refusing to reopen an unverified archive/);

	f.clear(manager, "commit-seen");
	f.mark(manager, "refresh-actual");
	await assert.rejects(manager.releaseIdle(), /session changed/);
	const reconciled = JSON.parse(read(manager, META_FILE));
	assert.equal(reconciled.sessionId, id);
	assert.equal(reconciled.sessionFile, file(manager, id + ".jsonl"));
	await manager.releaseIdle();
});

test("cancelled preflight and locally cancelled remote work do not dispatch release", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const { client } = manager as unknown as { client: ChristinaRpcClient };
	const signal = new AbortController();
	f.mark(manager, "hold-commands");
	const release = manager.releaseIdle(signal.signal);
	await eventually(() => exists(manager, "commands-seen"));
	signal.abort();
	await assert.rejects(release, /aborted/i);
	assert.equal(exists(manager, "commit-seen"), false);
	f.clear(manager, "hold-commands");

	const cancellation = new AbortController();
	const prompt = client.prompt("/hold-remote", undefined, cancellation.signal);
	await eventually(() => exists(manager, "remote-seen"));
	cancellation.abort();
	await assert.rejects(prompt, /aborted/i);
	assert.equal(client.hasOutstandingRemoteCommands(), true);
	await assert.rejects(manager.releaseIdle(), /active, queued, or pending work/);
	assert.equal(exists(manager, "commit-seen"), false);
	await eventually(() => !client.hasOutstandingRemoteCommands());
	await manager.releaseIdle();
});

test("release drains in-progress stats without launching another background request", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const internal = manager as unknown as {
		client: ChristinaRpcClient;
		activity: Pick<WorkerActivity, "pendingStatsHydration" | "schedulePendingStatsHydration">;
		refreshStateFromRpc(client: ChristinaRpcClient): Promise<void>;
	};
	f.mark(manager, "slow-stats");
	const refresh = internal.refreshStateFromRpc(internal.client);
	await eventually(() => exists(manager, "stats-start"));
	internal.activity.pendingStatsHydration = true;
	internal.activity.schedulePendingStatsHydration(internal.client);
	assert.ok(Reflect.get(internal.activity, "statsHydrationTimer"), "release must drain with a retry pending");
	await manager.releaseIdle();
	await refresh;
	assert.equal(exists(manager, "stats-end"), true);
	assert.equal(read(manager, "stats-start"), "request\n");
	assert.equal(exists(manager, "stdin-eof"), false);
});

test("release drops the lease of a confirmed-dead crashed worker without respawning", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	f.mark(manager, "crash-without-release");
	const { client } = manager as unknown as { client: ChristinaRpcClient };
	await assert.rejects(client.getState(), /exited/);
	assert.equal(manager.getSnapshot().status, "crashed");
	assert.equal(new ChristinaLifecycleLock(file(manager, WORKER_LEASE_DIR)).activePid(), process.pid);
	await manager.releaseIdle();
	assert.equal(new ChristinaLifecycleLock(file(manager, WORKER_LEASE_DIR)).activePid(), undefined);
	assert.equal(exists(manager, "commands-seen"), false);
	assert.equal(exists(manager, "commit-seen"), false);
});

test("uncertain shutdown blocks its own release and consumes capacity without blocking a peer's release", async t => {
	const f = fixture(t);
	const roster = new ChristinaRoster(f.store, f.make, () => {});
	await roster.manage("create", undefined, undefined, undefined, "Shutdown recovery worker");
	await roster.manage("create", undefined, undefined, undefined, "Independent release peer");
	const worker = roster.getWorker("w1");
	f.mark(worker, "uncertain");
	await assert.rejects(roster.manage("release", "w1"), /writer ownership was not released.*christina_control/);
	assert.equal(roster.row("w1").snapshot?.shutdownUncertain, true);
	assert.ok(new ChristinaLifecycleLock(file(worker, WORKER_LEASE_DIR)).activePid());
	assert.deepEqual(roster.liveIds(), ["w2"]);
	assert.equal((await roster.manage("list")).aliveCount, 2);
	assert.equal((await roster.manage("release", "w2")).aliveCount, 1);
	assert.equal(roster.row("w2").state, "released");
	assert.deepEqual(roster.liveIds(), []);
	await assert.rejects(roster.manage("release", "w1"), /shutdown is uncertain/);

	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
	const capture: Pick<ExtensionAPI, "registerTool"> = {
		registerTool(tool) { tools.set(tool.name, tool as never); },
	};
	registerChristinaTools(capture as ExtensionAPI, {
		isActive: () => true,
		getRow: (_ctx, id) => roster.row(id),
		useWorker: (_ctx, id, op) => roster.useWorker(id, op),
		recover: (_ctx, id, action, signal) => roster.recover(id, action, signal),
		manage: (_ctx, action, id, signal, launchOverrides, name) => {
			if (action === "create") {
				assert.ok(name !== undefined);
				return roster.manage(action, undefined, signal, launchOverrides, name);
			}
			return roster.manage(action, id, signal);
		},
	});
	const list = await tools.get("christina_worker")!.execute("call", { action: "list" }, undefined, undefined, {});
	const listJson = JSON.parse(list.content[0]!.text) as {
		data: { workers: Array<{ workerId: string; shutdownUncertain?: boolean; guidance?: string; nextAction?: unknown }> };
	};
	assert.equal(listJson.data.workers[0]?.workerId, "w1");
	assert.equal(listJson.data.workers[0]?.shutdownUncertain, true);
	assert.match(listJson.data.workers[0]?.guidance ?? "", /counts toward the limit/);
	assert.deepEqual(listJson.data.workers[0]?.nextAction, {
		tool: "christina_control", args: { action: "restart", workerId: "w1" },
	});
	for (let i = 0; i < 5; i++) {
		await roster.manage("create", undefined, undefined, undefined, `Capacity worker ${i + 1}`);
	}
	await assert.rejects(
		roster.manage("create", undefined, undefined, undefined, "Overflow worker"),
		/process limit \(6\)/,
	);

	f.mark(worker, "crash-now");
	await eventually(() => !worker.hasLiveProcess() && f.notices.some(event =>
		event.eventType === "worker_crashed" &&
		event.exitCode === 7 &&
		event.untrustedError.text.includes("exited unexpectedly (code 7)"),
	));
	assert.match(worker.getSnapshot().lastError ?? "", /exited unexpectedly \(code 7\)/);
	assert.equal(new ChristinaLifecycleLock(file(worker, WORKER_LEASE_DIR)).activePid(), process.pid);
	assert.equal((await roster.manage("list")).aliveCount, 5);
});

test("an idle or cold-start worker with an archive fence reports manual recovery instead of restart", async t => {
	const f = fixture(t);
	const idleId = f.store.allocate();
	const coldId = f.store.allocate();
	const cold = f.make(coldId);
	setReleaseIdentityUnresolved(cold.dir, true);
	const roster = new ChristinaRoster(f.store, id => id === coldId ? cold : f.make(id), () => {});
	await roster.manage("wake", idleId);
	const idle = roster.getWorker(idleId);
	assert.equal(idle.getSnapshot().archiveRecoveryBlocked, undefined);
	setReleaseIdentityUnresolved(idle.dir, true);
	assert.equal(idle.getSnapshot().status, "idle");
	assert.equal(idle.getSnapshot().archiveRecoveryBlocked, true);

	await assert.rejects(roster.manage("wake", coldId), /refusing to reopen an unverified archive/);
	const failed = roster.row(coldId);
	assert.equal(failed.state, "crashed");
	assert.equal(failed.snapshot?.archiveRecoveryBlocked, true);
	assert.equal(failed.snapshot?.physicalAlive, false);

	const tools = new Map<string, { execute: (...args: unknown[]) => Promise<{ content: Array<{ text: string }> }> }>();
	const capture: Pick<ExtensionAPI, "registerTool"> = {
		registerTool(tool) { tools.set(tool.name, tool as never); },
	};
	registerChristinaTools(capture as ExtensionAPI, {
		isActive: () => true,
		getRow: (_ctx, id) => roster.row(id),
		useWorker: (_ctx, id, op) => roster.useWorker(id, op),
		recover: (_ctx, id, action, signal) => roster.recover(id, action, signal),
		manage: (_ctx, action, id, signal, launchOverrides, name) => {
			if (action === "create") {
				assert.ok(name !== undefined);
				return roster.manage(action, undefined, signal, launchOverrides, name);
			}
			return roster.manage(action, id, signal);
		},
	});
	for (const workerId of [idleId, coldId]) {
		const summary = await tools.get("christina_status")!.execute("call", { workerId, view: "summary" }, undefined, undefined, {});
		const text = summary.content[0]!.text;
		const parsed = JSON.parse(text) as {
			data: { guidance?: string; nextAction?: unknown };
		};
		assert.match(parsed.data.guidance ?? "", /Archive recovery is blocked\. Preserve the archive for recovery/);
		assert.match(parsed.data.guidance ?? "", /only if the user explicitly authorizes discarding worker history/);
		assert.deepEqual(parsed.data.nextAction, {
			tool: "christina_control", args: { action: "reset", workerId },
		});
		assert.doesNotMatch(text, /"restart"/);
	}
});

test("release refuses malformed archive bytes and leaves the original untouched", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const transcript = `${manager.getSnapshot().sessionId}.jsonl`;
	const [header, ...entries] = read(manager, transcript).trimEnd().split("\n");
	const corrupt = [header, "{broken}", ...entries, ""].join("\n");
	f.mark(manager, transcript, corrupt);
	await assert.rejects(manager.releaseIdle(), /not safely archived/);
	assert.equal(read(manager, transcript), corrupt);
	assert.equal(exists(manager, "commit-seen"), false);
});

test("release keeps ownership if either process-tree drain or final archive integrity is unproved", async t => {
	const f = fixture(t);
	const undrained = f.make(f.store.allocate());
	await undrained.startReady();
	const client = clientOf(undrained);
	const original = client.isProcessConfirmedDead;
	client.isProcessConfirmedDead = () => false;
	try {
		await assert.rejects(undrained.releaseIdle(), /writer ownership was not released/);
		assert.equal(new ChristinaLifecycleLock(file(undrained, WORKER_LEASE_DIR)).activePid(), process.pid);
	} finally {
		client.isProcessConfirmedDead = original;
	}

	const damaged = f.make(f.store.allocate());
	await damaged.startReady();
	const newId = randomUUID();
	await damaged.sendInstruction(`/fixture-lazy ${newId}`, "prompt");
	f.mark(damaged, "damage-at-quit");
	await assert.rejects(damaged.releaseIdle(), /writer ownership was not released.*action: "reset"/);
	assert.equal(damaged.hasLiveProcess(), false);
	assert.equal(exists(damaged, RELEASE_IDENTITY_FENCE), true);
	assert.equal(JSON.parse(read(damaged, META_FILE)).sessionFile, undefined);
	assert.equal(new ChristinaLifecycleLock(file(damaged, WORKER_LEASE_DIR)).activePid(), process.pid);
});

test("the first provisional path is fenced even when its session ID did not change", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const newId = randomUUID();
	await manager.sendInstruction(`/fixture-lazy ${newId}`, "prompt");
	assert.equal(JSON.parse(read(manager, META_FILE)).sessionFile, undefined);
	f.mark(manager, "work-after-sample");
	await assert.rejects(manager.releaseIdle(), /has pending messages/);
	assert.equal(exists(manager, "fence-at-commit"), true);
	assert.equal(exists(manager, RELEASE_IDENTITY_FENCE), false);
	assert.equal(JSON.parse(read(manager, META_FILE)).sessionFile, undefined);
	assert.match(await manager.control("restart"), /resumed|started without a saved transcript/);
});

test("preserved disposal saves an exact changed path even when its ID is unchanged", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	const { sessionId } = manager.getSnapshot();
	const previous = JSON.parse(read(manager, META_FILE)).sessionFile;
	const target = file(manager, "alternate-preserved.jsonl");
	fs.copyFileSync(previous, target);
	f.mark(manager, "state.json", JSON.stringify({ sessionId, sessionFile: target }));
	await manager.disposeAsync({ preserveEphemeralDir: true });
	assert.equal(JSON.parse(read(manager, META_FILE)).sessionFile, target);
});

test("refusing release re-arms compaction reconciliation deferred during preflight", async t => {
	const f = fixture(t);
	const manager = f.make(f.store.allocate());
	await manager.startReady();
	f.mark(manager, "hide-guard");
	f.mark(manager, "compact-end-in-preflight");
	f.mark(manager, "slow-stats");
	await assert.rejects(manager.releaseIdle(), /does not expose the idle-release guard/);
	await eventually(() => exists(manager, "stats-end"));
	assert.equal(read(manager, "stats-start"), "request\n");
});
