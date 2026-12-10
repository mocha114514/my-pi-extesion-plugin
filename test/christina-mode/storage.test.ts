import assert from "node:assert/strict";
import { setChristinaPiEntryForTest } from "../../mpep/christina-mode/rpc-client.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ChristinaConfig } from "../../mpep/christina-mode/config.ts";
import { legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir } from "../../mpep/christina-mode/paths.ts";
import type { ChristinaWorkerEventPayload } from "../../mpep/christina-mode/protocol.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { cleanupPreservedEphemeralWorkerDir } from "../../mpep/christina-mode/worker/disposal.ts";
import { ChristinaLifecycleLock } from "../../mpep/christina-mode/worker/locks.ts";
import { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import { RELEASE_CAPABILITY, RELEASE_COMMAND, RELEASE_PREFIX } from "../../mpep/christina-mode/worker/release-guard.ts";
import { REBASE_COMPLETE_FILE } from "../../mpep/christina-mode/worker/session-files.ts";
import { isSamePath, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR } from "../../mpep/christina-mode/worker/types.ts";
import { encodeDeleteRequest } from "../../mpep/shared/delete-approval.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-storage-"));
	const originalAgent = process.env.PI_CODING_AGENT_DIR;
	const originalArgv = process.argv;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const sessionFile = path.join(root, "main.jsonl");
	const stores: ChristinaRosterStore[] = [];
	const managers: ChristinaWorkerManager[] = [];
	const wakeups: ChristinaWorkerEventPayload[] = [];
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
		wakeups,
		open(key: string, legacyWindowsKey?: string, ephemeral = false) {
			const store = ChristinaRosterStore.open(key, root, {
				cwd: root,
				mainSessionFile: ephemeral ? undefined : sessionFile,
				legacyWindowsKey,
			});
			stores.push(store);
			return store;
		},
		manager(key: string, id: string, ephemeral = false, model?: string) {
			const config: ChristinaConfig = { christinaPrompt: "", remindPrompt: "", filePath: "", remindIntervalPercent: 0, stallTimeoutSeconds: 0 };
			const manager = new ChristinaWorkerManager(
				"main", key, root, root, config, model, "off", false, ephemeral,
				{ onWakeup(message) { wakeups.push(message); }, onStateChange() {} },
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

function fakePi(t: TestContext, root: string): void {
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
fs.writeFileSync(path.join(dir, "opened-session"), sessionFile);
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
		commands: [{ name: "${RELEASE_COMMAND}", source: "extension", description: ${JSON.stringify(RELEASE_CAPABILITY)} }],
	} : {};
	const response = () => emit({ type: "response", id, command: type, success: true, data });
	if (has("delay") && (type === "get_state" || type === "get_messages")) setTimeout(response, 60);
	else response();
});
input.on("close", () => { put("eof-observed"); process.exit(has("bad-exit") ? 7 : 0); });
`);
	process.argv = [process.execPath, entry];
	t.after(setChristinaPiEntryForTest(entry));
}

test("adopts the old singleton as w1 and hydrates stable disk reservations", async (t) => {
	const f = fixture(t);
	const key = "saved-session";
	const legacy = legacyWorkerDir(key, f.root);
	legacyHistory(legacy, f.root, f.sessionFile);
	const store = f.open(key);
	assert.deepEqual(store.ids(), ["w1"]);
	const reloaded = await import(new URL("../../mpep/christina-mode/roster-store.ts?reload", import.meta.url).href);
	assert.equal(reloaded.ChristinaRosterStore.current(key, f.root), store);
	assert.throws(() => f.open(key), /claim christina roster/);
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

test("named reservations survive reopen while older slots remain unnamed", t => {
	const f = fixture(t);
	const store = f.open("named-reservations");
	assert.equal(store.allocate(), "w1");
	const name = "前端 · RÉVIEW [Σ]";
	assert.equal(store.allocate(`  ${name}  `), "w2");
	assert.throws(() => store.allocate("前端 · re\u0301view [ς]"), /already in use/);
	assert.deepEqual(store.ids(), ["w1", "w2"]);
	const dir = workerDir("named-reservations", "w2", f.root);
	assert.deepEqual(fs.readdirSync(dir), ["slot.json"], "a named slot does not initialize a worker archive");
	assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, "slot.json"), "utf8")), { name });
	assert.equal(store.close(), true);

	const reopened = f.open("named-reservations");
	assert.equal(reopened.nameOf("w1"), undefined);
	assert.equal(reopened.nameOf("w2"), name);
	assert.throws(() => reopened.allocate(name.toLowerCase()), /already in use/);
	assert.equal(reopened.allocate("🧪".repeat(40)), "w3");
	assert.equal(f.open("another-roster").allocate(name), "w1");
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
	assert.throws(() => f.open(key, alias), /legacy Windows christina worker/);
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
	assert.throws(() => f.open(key, undefined, true), /legacy christina worker/);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	assert.deepEqual(JSON.parse(fs.readFileSync(legacyPrimary, "utf8")), old);
	fs.writeFileSync(legacyPrimary, JSON.stringify({ ...old, pid: -1 }));
	const store = f.open(key, undefined, true);
	const second = store.allocate();
	const writer = new ChristinaLifecycleLock(path.join(workerDir(key, second, f.root), WORKER_LEASE_DIR));
	assert.equal(writer.acquireOwnership().ok, true);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	store.close();
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), false);
	assert.throws(() => f.open(key, undefined, true), /active writer/);
	assert.equal(writer.releaseOwnership(), true);
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), true);
	assert.ok(fs.existsSync(mainSessionDir(key, f.root)), "the obsolete cleanup must spare the reopened roster");
	// A fresh request can now collect this closed generation.
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.root), true);
	assert.equal(fs.existsSync(mainSessionDir(key, f.root)), false);
});

test("serializes competing foregrounds, recovers a crashed lease and gates an unpublished worker", { timeout: 10_000 }, async (t) => {
	const f = fixture(t);
	const key = "crash-recovery";
	const script = `
		import { ChristinaRosterStore } from "./mpep/christina-mode/roster-store.ts";
		const [key, cwd] = process.argv.slice(1);
		let result = "blocked";
		try {
			const store = ChristinaRosterStore.open(key, cwd, { cwd });
			result = store.allocate();
		} catch (error) {
			if (!String(error).includes("claim christina roster")) throw error;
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
		assert.throws(() => f.open(key), /claim christina roster/);
	} finally {
		// Exiting without close() leaves the winning on-disk lock stale.
		for (const { child } of contenders) child.stdin!.end();
		await Promise.all(contenders.map(({ exited }) => exited));
	}
	const store = f.open(key);
	assert.deepEqual(store.ids(), ["w1"]);
	const writer = new ChristinaLifecycleLock(path.join(workerDir(key, "w1", f.root), WORKER_LEASE_DIR));
	assert.equal(writer.acquireOwnership().ok, true);
	const gate = writer.workerStartupEnv();
	const child = spawn(process.execPath, ["-e", "process.stdout.write('entered Pi')"], { env: { ...process.env, ...gate } });
	let output = "";
	child.stdout!.on("data", (chunk) => { output += String(chunk); });
	assert.equal(writer.releaseOwnership(), true);
	assert.deepEqual(await once(child, "close"), [1, null]);
	assert.equal(output, "");
	assert.equal(new ChristinaLifecycleLock(rosterLockDir(key, f.root)).activePid(), process.pid);
});

test("starts, sleeps, wakes, and resets workers without touching a sibling archive", async (t) => {
	const f = fixture(t);
	fakePi(t, f.root);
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

test("wake uses the saved exact transcript and refuses another same-ID copy when it is missing", async (t) => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "exact-wake";
	const store = f.open(key);
	const id = store.allocate();
	const dir = workerDir(key, id, f.root);
	const saved = path.join(dir, "older_abc.jsonl");
	const copy = path.join(dir, "newer_abc.jsonl");
	legacyHistory(dir, f.root, f.sessionFile);
	const header = `${JSON.stringify({ type: "session", id: "abc", cwd: f.root })}\n`;
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({ sessionId: "abc", sessionFile: saved, cwd: f.root, mainSessionFile: f.sessionFile }));
	fs.writeFileSync(copy, header);
	const manager = f.manager(key, id);
	await assert.rejects(manager.startReady(), /exact path/);
	assert.equal(fs.existsSync(path.join(dir, "opened-session")), false);
	assert.equal(fs.readFileSync(copy, "utf8"), header);

	fs.writeFileSync(saved, header);
	const past = new Date("2020-01-01T00:00:00Z");
	fs.utimesSync(saved, past, past);
	await manager.startReady();
	assert.equal(fs.readFileSync(path.join(dir, "opened-session"), "utf8"), saved);
});

test("legacy relocation uses the recorded cwd, never the requested launch cwd as evidence", async t => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "verified-legacy-cwd";
	const store = f.open(key);
	for (const recorded of [undefined, path.join(f.root, "previous")] as const) {
		const slot = store.allocate();
		const dir = workerDir(key, slot, f.root);
		fs.mkdirSync(dir, { recursive: true });
		const saved = path.join(dir, "abc.jsonl");
		const timestamp = "2026-01-01T00:00:01.000Z";
		const fork = path.join(dir, `${timestamp.replace(/[:.]/g, "-")}_abc.jsonl`);
		const header = { type: "session", version: 3, id: "abc", cwd: recorded ?? f.root, timestamp, parentSession: saved };
		const history = JSON.stringify({ type: "custom", id: "e1", parentId: null });
		fs.writeFileSync(fork, `${JSON.stringify(header)}\n${history}\n`);
		fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({
			sessionId: "abc", sessionFile: saved, cwd: recorded, mainSessionFile: f.sessionFile,
			createdAt: Date.parse(timestamp) - 1_000, updatedAt: Date.parse(timestamp) + 1,
		}));
		const worker = f.manager(key, slot);
		if (!recorded) {
			await assert.rejects(worker.startReady(), /exact path/);
			assert.equal(fs.existsSync(path.join(dir, "opened-session")), false);
			continue;
		}
		await worker.startReady();
		assert.equal(fs.readFileSync(path.join(dir, "opened-session"), "utf8"), fork);
		assert.equal(JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8")).pinFormat, "exact-v1");
	}
});

test("wake publishes an interrupted old fork, pins B, and opens its active history in real Pi", { timeout: 25_000 }, async (t) => {
	const f = fixture(t);
	const offline = process.env.PI_OFFLINE;
	process.env.PI_OFFLINE = "1";
	t.after(() => {
		if (offline === undefined) delete process.env.PI_OFFLINE;
		else process.env.PI_OFFLINE = offline;
	});
	const agent = path.join(f.root, "agent");
	fs.mkdirSync(agent, { recursive: true });
	fs.writeFileSync(path.join(agent, "models.json"), JSON.stringify({ providers: {
		fixture: {
			baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "christina-local-fixture",
			models: [{ id: "offline", name: "Offline fixture", contextWindow: 8192, maxTokens: 1024 }],
		},
	} }));
	const cli = path.join(repo, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
	t.after(setChristinaPiEntryForTest(cli));
	process.argv = [process.execPath, cli, "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files"];
	const key = "legacy-interrupted-fork";
	const id = f.open(key).allocate();
	const dir = workerDir(key, id, f.root);
	fs.mkdirSync(dir, { recursive: true });
	const saved = path.join(dir, "abc.jsonl");
	const previousCwd = path.join(f.root, "previous");
	const timestamp = new Date().toISOString();
	const message = { role: "user", content: "offline history from A", timestamp: Date.parse(timestamp) };
	const original = [
		{ type: "session", version: 3, id: "abc", cwd: previousCwd, timestamp },
		{ type: "message", id: "e1", parentId: null, timestamp, message },
	].map(entry => JSON.stringify(entry)).join("\n") + "\n";
	fs.writeFileSync(saved, original);
	const stageDir = path.join(dir, ".rebase-" + process.pid + "-" + Date.now());
	const staged = SessionManager.forkFrom(saved, f.root, stageDir, { id: "abc" }).getSessionFile()!;
	const file = path.join(dir, path.basename(staged));
	const backup = saved + ".rebased-" + Date.now() + ".bak";
	fs.writeFileSync(path.join(stageDir, REBASE_COMPLETE_FILE), JSON.stringify({ target: path.basename(file), entries: 1 }));
	const metaPath = path.join(dir, META_FILE);
	const oldMeta = JSON.stringify({
		sessionId: "abc", sessionFile: saved, cwd: previousCwd, mainSessionFile: f.sessionFile,
		createdAt: Date.parse(timestamp), updatedAt: Date.parse(timestamp),
	});
	fs.writeFileSync(metaPath, oldMeta);
	fs.renameSync(saved, backup);

	const worker = f.manager(key, id, false, "fixture/offline");
	assert.equal(fs.readFileSync(metaPath, "utf8"), oldMeta);
	assert.equal(fs.existsSync(file), false);
	await worker.startReady();
	assert.deepEqual((await worker.fetchMessages())[0], message);
	const pin = JSON.parse(fs.readFileSync(metaPath, "utf8"));
	assert.ok(isSamePath(pin.sessionFile, file));
	assert.equal(pin.pinFormat, "exact-v1");
	assert.equal(fs.existsSync(saved), false);
	assert.equal(fs.existsSync(staged), false);
	assert.equal(fs.readFileSync(backup, "utf8"), original);
});

test("wake warns, preserves a torn transcript, and pins the valid prefix before starting Pi", async (t) => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "torn-wake";
	const store = f.open(key);
	const id = store.allocate();
	const dir = workerDir(key, id, f.root);
	const saved = path.join(dir, "abc.jsonl");
	const prefix = `${JSON.stringify({ type: "session", version: 3, id: "abc", cwd: f.root })}\n`;
	const torn = prefix + '{"type":"message","id":';
	const backup = saved + ".rebased-1.bak";
	fs.writeFileSync(backup, prefix);
	fs.writeFileSync(saved, torn);
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({ sessionId: "abc", sessionFile: saved, cwd: f.root, mainSessionFile: f.sessionFile }));
	const manager = f.manager(key, id);
	await manager.startReady();
	const recovered = fs.readFileSync(path.join(dir, "opened-session"), "utf8");
	assert.notEqual(recovered, saved);
	assert.equal(path.dirname(recovered), dir);
	assert.equal(fs.readFileSync(saved, "utf8"), torn);
	assert.equal(fs.readFileSync(recovered, "utf8"), prefix);
	assert.equal(fs.readFileSync(backup, "utf8"), prefix);
	assert.equal(JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8")).sessionFile, recovered);
	assert.ok(f.wakeups.some((event) =>
		event.eventType === "worker_transcript_recovery" &&
		event.summary.includes(saved) &&
		event.summary.includes("preserved the original unchanged"),
	));
	await manager.control("restart");
	assert.equal(fs.readFileSync(path.join(dir, "opened-session"), "utf8"), recovered);
	assert.equal(
		f.wakeups.filter((event) =>
			event.eventType === "worker_transcript_recovery" &&
			event.summary.includes("Incomplete final record"),
		).length,
		1,
	);
	// The preserved original must not make release of the verified prefix ambiguous.
	await manager.releaseIdle();
	const again = f.manager(key, id);
	await again.startReady();
	assert.equal(fs.readFileSync(path.join(dir, "opened-session"), "utf8"), recovered);
	assert.equal(fs.readFileSync(saved, "utf8"), torn);
});

test("exact foreground identity permits legacy adoption from a consistent vanished cwd", async (t) => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "moved-legacy-cwd";
	const oldCwd = path.join(f.root, "vanished project");
	const legacy = legacyWorkerDir(key, f.root);
	legacyHistory(legacy, oldCwd, f.sessionFile);
	const timestamp = "2026-01-01T00:00:00Z";
	const entries = [
		{ type: "custom", id: "first", parentId: null, timestamp, customType: "archive-test", data: 1 },
		{ type: "custom", id: "left", parentId: "first", timestamp, customType: "archive-test", data: 2 },
		{ type: "custom", id: "right", parentId: "first", timestamp, customType: "archive-test", data: 3 },
	];
	const original = [ { type: "session", version: 3, id: "old", cwd: oldCwd, timestamp }, ...entries ]
		.map((entry) => JSON.stringify(entry) + "\n").join("");
	fs.writeFileSync(path.join(legacy, "old.jsonl"), original);
	const store = f.open(key);
	assert.deepEqual(store.ids(), ["w1"]);
	const manager = f.manager(key, "w1");
	await manager.startReady();
	const resumed = fs.readFileSync(path.join(manager.dir, "opened-session"), "utf8");
	assert.equal(resumed, path.join(manager.dir, "old.jsonl"));
	const [header, ...rebasedEntries] = fs.readFileSync(resumed, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
	assert.ok(isSamePath(header.cwd, f.root), "the rebased header uses the current project directory");
	assert.deepEqual(rebasedEntries, entries);
	assert.equal(fs.readFileSync(path.join(legacy, "old.jsonl"), "utf8"), original);
});

test("idle release refuses local, remote and racing work, and retains the lock on an unclean exit", async (t) => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "release-fencing";
	const store = f.open(key);
	const worker = f.manager(key, store.allocate());
	await worker.startReady();
	const mark = (name: string, value = "") => fs.writeFileSync(path.join(worker.dir, name), value);
	const clear = (name: string) => fs.unlinkSync(path.join(worker.dir, name));

	mark("delay");
	const inspection = worker.fetchMessages();
	await assert.rejects(worker.releaseIdle(), /active, queued, or pending.*Wait.*christina_control\(\{ workerId: "w1", action: "abort"/);
	await inspection;
	mark("queued-remotely");
	const release = worker.releaseIdle();
	await assert.rejects(worker.sendInstruction("not sent while sleeping", "prompt"), /idle release is in progress/);
	await assert.rejects(release, /became busy.*Wait.*christina_control\(\{ workerId: "w1", action: "abort"/);
	clear("queued-remotely");
	assert.equal(fs.existsSync(path.join(worker.dir, "prompt-observed")), false);

	mark("approval", encodeDeleteRequest({
		toolCallId: "test-approval", toolName: "bash", cwd: f.root, command: "test command",
		reasons: ["synthetic approval"], arguments: {},
	}));
	const approvalCall = /christina_approval\(\{ workerId: "w1", action: "list"/;
	await assert.rejects(worker.releaseIdle(), (error: Error) => {
		assert.match(error.message, /became busy|state changed before release/);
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
	assert.equal(new ChristinaLifecycleLock(path.join(unclean.dir, WORKER_LEASE_DIR)).activePid(), process.pid);
	assert.equal(fs.existsSync(path.join(unclean.dir, "abort-observed")), false);
	await assert.rejects(unclean.startReady(), /shutdown is uncertain/);
});

test("a verified reset clears a cached transcript conflict and creates an exact new archive", async t => {
	const f = fixture(t);
	fakePi(t, f.root);
	const key = "reset-cached-conflict";
	const store = f.open(key);
	const slot = store.allocate();
	const dir = workerDir(key, slot, f.root);
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({
		sessionId: "old", sessionFile: 33, cwd: f.root, mainSessionFile: f.sessionFile,
	}));
	const manager = f.manager(key, slot);
	await assert.rejects(manager.startReady(), /no verifiable file and session ID pair/);
	assert.match(await manager.control("reset"), /history reset; started fresh session/);
	const persisted = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8"));
	assert.notEqual(persisted.sessionId, "old");
	assert.equal(persisted.sessionFile, fs.readFileSync(path.join(dir, "opened-session"), "utf8"));
});
