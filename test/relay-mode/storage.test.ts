import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { RelayConfig } from "../../mpep/relay-mode/config.ts";
import { legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir } from "../../mpep/relay-mode/paths.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { cleanupPreservedEphemeralWorkerDir } from "../../mpep/relay-mode/worker/disposal.ts";
import { RelayLifecycleLock } from "../../mpep/relay-mode/worker/locks.ts";
import { RelayWorkerManager } from "../../mpep/relay-mode/worker/manager.ts";
import { RELEASE_COMMAND, RELEASE_PREFIX } from "../../mpep/relay-mode/worker/release-guard.ts";
import { LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR } from "../../mpep/relay-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-relay-storage-"));
	const originalAgent = process.env.PI_CODING_AGENT_DIR;
	const originalArgv = process.argv;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const sessionFile = path.join(root, "main.jsonl");
	const stores: RelayRosterStore[] = [];
	const managers: RelayWorkerManager[] = [];
	t.after(async () => {
		try {
			for (const manager of managers) await manager.disposeAsync({ preserveEphemeralDir: true });
			for (const store of stores) store.close();
		} finally {
			process.argv = originalArgv;
			if (originalAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = originalAgent;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return {
		root,
		sessionFile,
		open(key: string, legacyWindowsKey?: string, ephemeral = false) {
			const store = RelayRosterStore.open(key, root, {
				cwd: root,
				mainSessionFile: ephemeral ? undefined : sessionFile,
				legacyWindowsKey,
			});
			stores.push(store);
			return store;
		},
		manager(key: string, id: string, ephemeral = false) {
			const config: RelayConfig = { relayPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };
			const manager = new RelayWorkerManager(
				"main", key, root, root, config, undefined, "off", false, ephemeral,
				{ onWakeup() {}, onStateChange() {} },
				undefined, undefined, [], undefined, undefined, ephemeral ? undefined : sessionFile, id,
			);
			managers.push(manager);
			return manager;
		},
	};
}

function legacyHistory(dir: string, cwd: string, mainSessionFile?: string): void {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({ sessionId: "old", cwd, mainSessionFile }));
	fs.writeFileSync(path.join(dir, "old.jsonl"), `${JSON.stringify({ type: "session", id: "old", cwd })}\n`);
}

function fakePi(root: string): void {
	const entry = path.join(root, "fake-pi.cjs");
	fs.writeFileSync(entry, `
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const arg = (name) => { const at = process.argv.indexOf(name); return at < 0 ? undefined : process.argv[at + 1]; };
const dir = arg("--session-dir");
const sessionId = arg("--session-id") ?? JSON.parse(fs.readFileSync(arg("--session"), "utf8").split("\\n")[0]).id;
const sessionFile = arg("--session") ?? path.join(dir, sessionId + ".jsonl");
const put = (name) => fs.writeFileSync(path.join(dir, name), "");
const has = (name) => fs.existsSync(path.join(dir, name));
const emit = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
if (!fs.existsSync(sessionFile)) fs.writeFileSync(sessionFile, JSON.stringify({ type: "session", id: sessionId, cwd: process.cwd() }) + "\\n");
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
	const { type, id, message } = JSON.parse(line);
	if (!id) return;
	if (type === "abort") put("abort-observed");
	if (type === "prompt" && message.startsWith("/${RELEASE_COMMAND} ")) {
		const { nonce } = JSON.parse(Buffer.from(message.split(" ")[1], "base64url").toString("utf8"));
		put("release-observed");
		emit({ type: "extension_ui_request", id: "release-" + nonce, method: "notify", message: "${RELEASE_PREFIX}" + nonce + ":shutdown" });
		process.stdout.write("", () => process.exit(has("bad-exit") ? 7 : 0));
		return;
	}
	if (type === "prompt") put("prompt-observed");
	if (type === "get_state" && has("approval")) {
		const title = fs.readFileSync(path.join(dir, "approval"), "utf8");
		emit({ type: "extension_ui_request", id: "approval", method: "select", title, options: ["deny", "approve"] });
	}
	const data = type === "get_state" ? {
		sessionId, sessionFile, isStreaming: has("streaming"), isCompacting: false,
		pendingMessageCount: has("queued-remotely") ? 1 : 0,
	} : type === "get_messages" ? { messages: [] } : type === "get_commands" ? {
		commands: [{ name: "${RELEASE_COMMAND}", source: "extension" }],
	} : {};
	const response = () => emit({ type: "response", id, success: true, data });
	if (has("delay") && (type === "get_state" || type === "get_messages")) setTimeout(response, 60);
	else response();
});
input.on("close", () => { put("eof-observed"); process.exit(has("bad-exit") ? 7 : 0); });
`);
	process.argv = [process.execPath, entry];
}

test("adopts the old singleton as w1 and hydrates stable disk reservations", async (t) => {
	const f = fixture(t);
	const key = "saved-session";
	const legacy = legacyWorkerDir(key, f.root);
	legacyHistory(legacy, f.root, f.sessionFile);
	const store = f.open(key);
	assert.deepEqual(store.ids(), ["w1"]);
	const reloaded = await import(new URL("../../mpep/relay-mode/roster-store.ts?reload", import.meta.url).href);
	assert.equal(reloaded.RelayRosterStore.current(key, f.root), store);
	assert.throws(() => f.open(key), /claim relay roster/);
	assert.equal(fs.existsSync(path.join(legacy, "old.jsonl")), true);
	assert.equal(fs.existsSync(path.join(legacy, LEGACY_LOCK_FILE)), true);
	assert.equal(fs.existsSync(path.join(workerDir(key, "w1", f.root), "old.jsonl")), true);
	assert.equal(store.allocate(), "w2");
	store.close();
	assert.throws(() => store.allocate(), /closed/);

	// A reservation on disk is authoritative even if no manager ever opened it.
	fs.mkdirSync(workerDir(key, "w7", f.root));
	const reopened = f.open(key);
	assert.deepEqual(reopened.ids(), ["w1", "w2", "w7"]);
	assert.equal(reopened.allocate(), "w8");
});

test("blocks a live old Windows worker before migrating its verified history", (t) => {
	const f = fixture(t);
	const key = "current-windows-key";
	const alias = "legacy-windows-key";
	const legacy = legacyWorkerDir(alias, f.root);
	legacyHistory(legacy, f.root, f.sessionFile);
	const lockFile = path.join(legacy, LEGACY_LOCK_FILE);
	const live = { ownerId: "old", pid: -1, workerPid: process.pid, createdAt: Date.now() };
	fs.writeFileSync(lockFile, JSON.stringify(live));
	assert.throws(() => f.open(key, alias), /legacy Windows relay worker/);
	assert.deepEqual(JSON.parse(fs.readFileSync(lockFile, "utf8")), live);
	assert.equal(fs.existsSync(workerDir(key, "w1", f.root)), false);

	fs.writeFileSync(lockFile, JSON.stringify({ ...live, workerPid: undefined }));
	const store = f.open(key, alias);
	assert.deepEqual(store.ids(), ["w1"]);
	assert.equal(fs.existsSync(path.join(workerDir(key, "w1", f.root), "old.jsonl")), true);
	assert.equal(fs.existsSync(path.join(legacy, "old.jsonl")), true);
	assert.equal(fs.existsSync(lockFile), false);
});

test("resumes an interrupted adoption and leaves an unrelated Windows alias alone", (t) => {
	const f = fixture(t);
	const key = "resumable-adoption";
	const legacy = legacyWorkerDir(key, f.root);
	legacyHistory(legacy, f.root, f.sessionFile);
	const stage = path.join(path.dirname(workerDir(key, "w1", f.root)), ".adopting-w1");
	fs.mkdirSync(stage, { recursive: true });
	fs.renameSync(path.join(legacy, META_FILE), path.join(stage, META_FILE));

	const alias = "unrelated-alias";
	const aliasLegacy = legacyWorkerDir(alias, f.root);
	legacyHistory(aliasLegacy, f.root, path.join(f.root, "different.jsonl"));
	const store = f.open(key, alias);
	assert.deepEqual(store.ids(), ["w1"]);
	assert.equal(fs.existsSync(path.join(workerDir(key, "w1", f.root), "old.jsonl")), true);
	assert.equal(fs.existsSync(stage), false);
	assert.equal(fs.existsSync(path.join(legacy, META_FILE)), true);
	assert.equal(fs.existsSync(path.join(aliasLegacy, "old.jsonl")), true);
	store.close();
	assert.deepEqual(f.open(key, alias).ids(), ["w1"]);
});

test("retains a live old worker on the current key and safely cleans the entire closed ephemeral roster", (t) => {
	const f = fixture(t);
	const key = "ephemeral-cleanup";
	const legacy = legacyWorkerDir(key, f.root);
	legacyHistory(legacy, f.root);
	const legacyPrimary = path.join(mainSessionDir(key, f.root), LOCK_FILE);
	const old = { ownerId: "old", pid: process.pid, createdAt: Date.now() };
	fs.writeFileSync(legacyPrimary, JSON.stringify(old));
	assert.throws(() => f.open(key, undefined, true), /legacy relay worker/);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	assert.deepEqual(JSON.parse(fs.readFileSync(legacyPrimary, "utf8")), old);
	fs.writeFileSync(legacyPrimary, JSON.stringify({ ...old, pid: -1 }));
	const store = f.open(key, undefined, true);
	const second = store.allocate();
	const writer = new RelayLifecycleLock(path.join(workerDir(key, second, f.root), WORKER_LEASE_DIR));
	assert.equal(writer.acquireOwnership().ok, true);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	store.close();
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	assert.throws(() => f.open(key, undefined, true), /active writer/);
	assert.equal(writer.releaseOwnership(), true);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), true);
	assert.equal(fs.existsSync(mainSessionDir(key, f.root)), false);
});

test("serializes competing foregrounds, recovers a crashed lease and gates an unpublished worker", { timeout: 10_000 }, async (t) => {
	const f = fixture(t);
	const key = "crash-recovery";
	const script = `
		import { RelayRosterStore } from "./mpep/relay-mode/roster-store.ts";
		const [key, cwd] = process.argv.slice(1);
		let result = "blocked";
		try {
			const store = RelayRosterStore.open(key, cwd, { cwd });
			result = store.allocate();
		} catch (error) {
			if (!String(error).includes("claim relay roster")) throw error;
		}
		process.stdout.write(result);
		process.stdin.resume(); // Keep the lease live until both processes have attempted admission.
	`;
	const contenders = [1, 2].map(() => {
		const child = spawn(process.execPath, ["--input-type=module", "-e", script, key, f.root], { cwd: repo });
		const exited = once(child, "close");
		const result = Promise.race([
			once(child.stdout!, "data").then(([data]) => String(data)),
			exited.then(([code]) => { throw new Error(`Contender exited before reporting (${code}).`); }),
		]);
		return { child, exited, result };
	});
	try {
		const claims = await Promise.all(contenders.map(({ result }) => result));
		assert.deepEqual(claims.sort(), ["blocked", "w1"]);
		assert.throws(() => f.open(key), /claim relay roster/);
	} finally {
		// Exiting without close() leaves the winning on-disk lock stale.
		for (const { child } of contenders) child.stdin!.end();
		await Promise.all(contenders.map(({ exited }) => exited));
	}
	const store = f.open(key);
	assert.deepEqual(store.ids(), ["w1"]);
	const writer = new RelayLifecycleLock(path.join(workerDir(key, "w1", f.root), WORKER_LEASE_DIR));
	assert.equal(writer.acquireOwnership().ok, true);
	const gate = writer.workerStartupEnv();
	const child = spawn(process.execPath, ["-e", "process.stdout.write('entered Pi')"], { env: { ...process.env, ...gate } });
	let output = "";
	child.stdout!.on("data", (chunk) => { output += String(chunk); });
	assert.equal(writer.releaseOwnership(), true);
	assert.deepEqual(await once(child, "close"), [1, null]);
	assert.equal(output, "");
	assert.equal(new RelayLifecycleLock(rosterLockDir(key, f.root)).activePid(), process.pid);
});

test("starts, sleeps, wakes, and resets workers without touching a sibling archive", async (t) => {
	const f = fixture(t);
	fakePi(f.root);
	const key = "ephemeral-processes";
	const store = f.open(key, undefined, true);
	const w1 = f.manager(key, store.allocate(), true);
	const w2 = f.manager(key, store.allocate(), true);
	await Promise.all([w1.startReady(), w2.startReady()]);
	assert.equal(w1.hasLiveProcess(), true);
	assert.equal(w2.hasLiveProcess(), true);
	const initialW1 = w1.getSnapshot().sessionId;
	const initialW2 = w2.getSnapshot().sessionId;
	assert.notEqual(initialW1, initialW2);
	assert.notEqual(w1.dir, w2.dir);

	await w2.releaseIdle();
	assert.equal(w1.hasLiveProcess(), true);
	assert.equal(w2.hasLiveProcess(), false);
	assert.equal(fs.existsSync(path.join(w2.dir, "abort-observed")), false);
	assert.equal(fs.existsSync(path.join(w2.dir, "eof-observed")), false);
	assert.equal(fs.existsSync(path.join(w2.dir, "release-observed")), true);
	assert.equal(fs.existsSync(path.join(w2.dir, `${initialW2}.jsonl`)), true);

	const resumed = f.manager(key, "w2", true);
	await resumed.startReady();
	assert.equal(resumed.getSnapshot().sessionId, initialW2);
	await resumed.control("reset");
	assert.notEqual(resumed.getSnapshot().sessionId, initialW2);
	assert.equal(fs.existsSync(path.join(w2.dir, `${initialW2}.jsonl`)), false);
	assert.equal(fs.existsSync(path.join(w1.dir, `${initialW1}.jsonl`)), true);
	assert.equal(w1.getSnapshot().sessionId, initialW1);
	assert.deepEqual(store.ids(), ["w1", "w2"]);
});

test("idle release refuses local, remote and racing work, and retains the lock on an unclean exit", async (t) => {
	const f = fixture(t);
	fakePi(f.root);
	const key = "release-fencing";
	const store = f.open(key);
	const worker = f.manager(key, store.allocate());
	await worker.startReady();
	const mark = (name: string, value = "") => fs.writeFileSync(path.join(worker.dir, name), value);
	const clear = (name: string) => fs.unlinkSync(path.join(worker.dir, name));

	mark("delay");
	const inspection = worker.fetchMessages();
	await assert.rejects(worker.releaseIdle(), /active, queued, or pending.*Wait.*relay_control\(\{ workerId: "w1", action: "abort"/);
	await inspection;
	mark("queued-remotely");
	const release = worker.releaseIdle();
	await assert.rejects(worker.sendInstruction("not sent while sleeping", "prompt"), /idle release is in progress/);
	await assert.rejects(release, /became busy.*Wait.*relay_control\(\{ workerId: "w1", action: "abort"/);
	clear("queued-remotely");
	assert.equal(fs.existsSync(path.join(worker.dir, "prompt-observed")), false);

	mark("approval", encodeDeleteRequest({
		toolCallId: "test-approval", toolName: "bash", cwd: f.root, command: "test command",
		reasons: ["synthetic approval"], arguments: {},
	}));
	const approvalCall = /relay_approval\(\{ workerId: "w1", action: "list"/;
	await assert.rejects(worker.releaseIdle(), (error: Error) => {
		assert.match(error.message, /became busy/);
		assert.match(error.message, approvalCall);
		return true;
	});
	assert.equal(worker.listApprovals().length, 1);
	await assert.rejects(worker.releaseIdle(), (error: Error) => {
		assert.match(error.message, /active, queued, or pending/);
		assert.match(error.message, approvalCall);
		return true;
	});
	assert.equal(worker.hasLiveProcess(), true);
	assert.equal(fs.existsSync(path.join(worker.dir, "eof-observed")), false);
	await worker.disposeAsync();

	const unclean = f.manager(key, "w1");
	clear("approval");
	clear("delay");
	clear("abort-observed");
	await unclean.startReady();
	mark("bad-exit");
	await assert.rejects(unclean.releaseIdle(), /clean idle worker shutdown/);
	assert.equal(unclean.hasLiveProcess(), false);
	assert.equal(new RelayLifecycleLock(path.join(unclean.dir, WORKER_LEASE_DIR)).activePid(), process.pid);
	assert.equal(fs.existsSync(path.join(unclean.dir, "abort-observed")), false);
	await assert.rejects(unclean.startReady(), /shutdown is uncertain/);
});
