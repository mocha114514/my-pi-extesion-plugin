import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { buildLegacyWindowsWorkerSessionKey, buildWorkerSessionKey, legacyWorkerSessionKeys, legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir } from "../../mpep/christina-mode/paths.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { WORKER_SLOT_FILE } from "../../mpep/christina-mode/worker-name.ts";
import { ChristinaLifecycleLock, WorkerDirectoryLock } from "../../mpep/christina-mode/worker/locks.ts";
import { loadWorkerMeta } from "../../mpep/christina-mode/worker/manager-meta.ts";
import { findExistingSessionFile, REBASE_COMPLETE_FILE } from "../../mpep/christina-mode/worker/session-files.ts";
import { isPidAlive, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR } from "../../mpep/christina-mode/worker/types.ts";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-migration-"));
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const mainSessionFile = path.join(root, "main.jsonl");
	const stores: ChristinaRosterStore[] = [];
	t.after(() => {
		for (const store of stores.reverse()) store.close();
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
		fs.rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		mainSessionFile,
		open(key: string, overrides?: Partial<Parameters<typeof ChristinaRosterStore.open>[2]>) {
			const store = ChristinaRosterStore.open(key, root, { cwd: root, mainSessionFile, ...overrides });
			stores.push(store);
			return store;
		},
	};
}

function writeLegacy(dir: string, cwd: string, mainSessionFile?: string, headerCwd = cwd): string {
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({ sessionId: "legacy", cwd, mainSessionFile }));
	const transcript = path.join(dir, "legacy.jsonl");
	fs.writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "legacy", cwd: headerCwd })}\n`);
	return transcript;
}

function writeStaleLock(file: string, ownerId: string): void {
	fs.writeFileSync(file, JSON.stringify({ ownerId, pid: -1, createdAt: 0 }));
}

test("local adoption checks the foreground file and all known cwd evidence", (t) => {
	const f = fixture(t);
	const foreignKey = "same-lower-key";
	const foreign = legacyWorkerDir(foreignKey, f.root);
	const foreignMain = path.join(f.root, "Main.jsonl");
	const foreignTranscript = writeLegacy(foreign, f.root, foreignMain);
	const original = fs.readFileSync(foreignTranscript, "utf8");
	if (process.platform === "win32") {
		assert.throws(() => f.open(foreignKey), /Windows legacy singleton/);
		assert.equal(fs.existsSync(workerDir(foreignKey, "w1", f.root)), false);
		// Even a roster from an older build must not reopen without a fence.
		fs.mkdirSync(workerDir(foreignKey, "w1", f.root), { recursive: true });
		assert.throws(() => f.open(foreignKey), /Windows legacy singleton/);
	} else {
		const independent = f.open(foreignKey);
		assert.deepEqual(independent.ids(), []);
		assert.equal(independent.allocate(), "w1");
	}
	assert.equal(fs.readFileSync(foreignTranscript, "utf8"), original);
	assert.equal(fs.existsSync(path.join(foreign, LEGACY_LOCK_FILE)), false);

	const wrongCwdKey = "wrong-header-cwd";
	const wrongCwd = legacyWorkerDir(wrongCwdKey, f.root);
	const orphan = writeLegacy(wrongCwd, f.root, f.mainSessionFile, path.join(f.root, "unrelated-cwd"));
	if (process.platform === "win32") assert.throws(() => f.open(wrongCwdKey), /Windows legacy singleton/);
	else assert.deepEqual(f.open(wrongCwdKey).ids(), []);
	assert.equal(fs.existsSync(orphan), true);
});

test("ambiguous legacy history at the local lowercased key is not adopted", { skip: process.platform !== "win32" }, (t) => {
	const f = fixture(t);
	const key = "canonical-also-old-lowercase";
	const old = legacyWorkerDir(key, f.root);
	writeLegacy(old, f.root);
	const readDir = fs.readdirSync;
	// Simulate an NTFS directory with per-directory case sensitivity enabled.
	const listing = t.mock.method(fs, "readdirSync", (...args: unknown[]) => {
		if (args[0] === f.root && args.length === 1) return ["main.jsonl", "Main.jsonl"];
		return Reflect.apply(readDir, fs, args);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => f.open(key), /Windows legacy singleton/);
		assert.equal(fs.existsSync(path.join(old, "legacy.jsonl")), true);
		assert.equal(fs.existsSync(workerDir(key, "w1", f.root)), false);

		writeLegacy(old, f.root, f.mainSessionFile);
		assert.deepEqual(f.open(key).ids(), ["w1"]);
	} finally {
		listing.mock.restore();
		syncBuiltinESMExports();
	}
});

test("empty and unrelated Windows aliases do not reserve either lock namespace", (t) => {
	const f = fixture(t);
	const aliasKey = "independent-lowercase";
	const owner = f.open("current-key", { legacyWindowsKey: aliasKey });
	assert.equal(fs.existsSync(mainSessionDir(aliasKey, f.root)), false);
	assert.equal(fs.existsSync(rosterLockDir(aliasKey, f.root)), false);
	assert.equal(owner.allocate(), "w1");

	const legacy = legacyWorkerDir(aliasKey, f.root);
	const foreignMain = path.join(f.root, "other.jsonl");
	const transcript = writeLegacy(legacy, f.root, foreignMain);
	const independent = f.open(aliasKey, { mainSessionFile: foreignMain });
	assert.deepEqual(independent.ids(), ["w1"]);
	assert.deepEqual(f.open("second-case-preserving-key", { legacyWindowsKey: aliasKey }).ids(), []);
	assert.deepEqual(independent.ids(), ["w1"]);
	assert.ok(independent.close());
	const aliasLease = rosterLockDir(aliasKey, f.root);
	const epochs = fs.readdirSync(aliasLease);
	assert.deepEqual(f.open("third-case-preserving-key", { legacyWindowsKey: aliasKey }).ids(), []);
	assert.deepEqual(fs.readdirSync(aliasLease), epochs);
	assert.equal(fs.existsSync(path.join(mainSessionDir(aliasKey, f.root), LOCK_FILE)), false);
	assert.equal(fs.existsSync(path.join(legacy, LEGACY_LOCK_FILE)), false);
	assert.equal(fs.existsSync(transcript), true);
});

test("an empty alias with a closed slot lease needs no fences, but an active writer blocks adoption", (t) => {
	const f = fixture(t);
	const alias = "reserved-alias";
	const key = "exact-reserved-alias";
	const slot = workerDir(alias, "w1", f.root);
	const writer = new ChristinaLifecycleLock(path.join(slot, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try {
		assert.throws(() => f.open(key, { legacyWindowsKey: alias }), /active writer/);
		assert.equal(fs.existsSync(rosterLockDir(alias, f.root)), false);
		assert.equal(fs.existsSync(path.join(mainSessionDir(alias, f.root), LOCK_FILE)), false);
	} finally {
		assert.ok(writer.releaseOwnership());
	}
	assert.deepEqual(f.open(key, { legacyWindowsKey: alias }).ids(), []);
	assert.equal(fs.existsSync(rosterLockDir(alias, f.root)), false);
	assert.equal(fs.existsSync(legacyWorkerDir(alias, f.root)), false);
});

test("old-key candidates preserve whitespace in the current key and reproduce historical spellings", (t) => {
	const f = fixture(t);
	const file = `${path.join(f.root, "MixedCase.jsonl")} `;
	const sessionId = "foreground.with.dot";
	const current = buildWorkerSessionKey(sessionId, file);
	const trimmed = buildWorkerSessionKey(sessionId, file.trim());
	const candidates = legacyWorkerSessionKeys(current, file);
	assert.notEqual(current, trimmed);
	assert.ok(candidates.includes(trimmed));
	assert.equal(candidates.includes(current), false);
	const earlierWindows = buildLegacyWindowsWorkerSessionKey(sessionId, file.trim());
	if (earlierWindows) assert.ok(candidates.includes(earlierWindows));
	assert.deepEqual(legacyWorkerSessionKeys("not-a-derived-key", file), []);
});

test("old-key adoption waits for both roster and compatibility writers and leaves the source intact", (t) => {
	const f = fixture(t);
	const alias = "old-with-contents";
	const current = "exact-with-legacy";
	const old = f.open(alias);
	const slot = workerDir(alias, old.allocate(), f.root);
	const slotTranscript = writeLegacy(slot, f.root, f.mainSessionFile);
	const legacy = legacyWorkerDir(alias, f.root);
	const oldTranscript = writeLegacy(legacy, f.root, f.mainSessionFile);
	assert.throws(() => f.open(current, { legacyWindowsKey: alias }), /legacy Windows christina worker roster/);
	assert.ok(old.close());

	const legacyLock = new WorkerDirectoryLock(mainSessionDir(alias, f.root), legacy);
	assert.ok(legacyLock.acquireOwnership().ok);
	try {
		assert.throws(() => f.open(current, { legacyWindowsKey: alias }), /legacy Windows christina worker/);
		assert.equal(fs.existsSync(workerDir(current, "w1", f.root)), false);
	} finally {
		assert.ok(legacyLock.releaseOwnership());
	}

	const migrated = f.open(current, { legacyWindowsKey: alias });
	assert.deepEqual(migrated.ids(), ["w1", "w2"]);
	assert.ok(fs.existsSync(slotTranscript) && fs.existsSync(oldTranscript));
	assert.ok(migrated.close());
	assert.deepEqual(f.open(current, { legacyWindowsKey: alias }).ids(), ["w1", "w2"]);
});

test("Windows imports multiple histories from the trimmed, lowercased key with a unique active pin", { skip: process.platform !== "win32" }, (t) => {
	const f = fixture(t);
	const trimmed = path.join(f.root, "MixedCase.jsonl");
	// Unlike a trailing ASCII space, NBSP is part of a real Win32 filename.
	const foreground = `${trimmed}\u00a0`;
	fs.writeFileSync(trimmed, "");
	fs.writeFileSync(foreground, "");
	const key = buildWorkerSessionKey("foreground", foreground);
	const alias = buildLegacyWindowsWorkerSessionKey("foreground", trimmed);
	assert.ok(alias && legacyWorkerSessionKeys(key, foreground).includes(alias));
	const slot = workerDir(alias, "w1", f.root);
	const active = writeLegacy(slot, f.root, foreground);
	const earlier = path.join(slot, "recently-touched.jsonl");
	const earlierBytes = `${JSON.stringify({ type: "session", id: "other", cwd: f.root })}\n`;
	fs.writeFileSync(earlier, earlierBytes);
	const ambiguous = workerDir(alias, "w2", f.root);
	const ambiguousActive = writeLegacy(ambiguous, f.root, foreground);
	fs.copyFileSync(ambiguousActive, path.join(ambiguous, "duplicate.jsonl"));

	const migrated = f.open(key, { mainSessionFile: foreground });
	assert.deepEqual(migrated.ids(), ["w1"]);
	const destination = workerDir(key, "w1", f.root);
	const pin = JSON.parse(fs.readFileSync(path.join(destination, META_FILE), "utf8")).sessionFile;
	assert.equal(pin, path.join(destination, path.basename(active)));
	assert.equal(fs.readFileSync(pin, "utf8"), fs.readFileSync(active, "utf8"));
	assert.equal(fs.readFileSync(path.join(destination, path.basename(earlier)), "utf8"), earlierBytes);
	assert.ok(fs.existsSync(ambiguousActive) && fs.existsSync(earlier));
	assert.ok(migrated.close());
	assert.deepEqual(f.open(key, { mainSessionFile: foreground }).ids(), ["w1"]);
});

test("failed optional imports leave the exact-key slot usable and fenced", (t) => {
	const f = fixture(t);
	const key = "usable-primary";
	const alias = "busy-predecessor";
	const initial = f.open(key);
	const primary = writeLegacy(workerDir(key, initial.allocate(), f.root), f.root, f.mainSessionFile);
	const original = fs.readFileSync(primary, "utf8");
	assert.ok(initial.close());

	// A damaged receipt must not suppress a healthy exact-key slot. The busy
	// predecessor is also optional, but must never be copied without its lease.
	const payload = path.join(path.dirname(path.dirname(primary)), ".legacy-imports", "a".repeat(64), "payload");
	fs.mkdirSync(path.dirname(payload), { recursive: true });
	fs.writeFileSync(payload, "invalid receipt");
	const old = f.open(alias);
	const source = writeLegacy(workerDir(alias, old.allocate(), f.root), f.root, f.mainSessionFile);
	const current = f.open(key, { legacyWindowsKey: alias });
	assert.deepEqual(current.ids(), ["w1"]);
	assert.equal(fs.readFileSync(primary, "utf8"), original);
	assert.equal(fs.readFileSync(payload, "utf8"), "invalid receipt");
	assert.ok(fs.existsSync(source));
	assert.throws(() => f.open(key), /Cannot claim christina roster/);
	const compatibilityContender = new WorkerDirectoryLock(mainSessionDir(key, f.root), legacyWorkerDir(key, f.root));
	assert.equal(compatibilityContender.acquireOwnership().ok, false);
	assert.ok(compatibilityContender.releaseOwnership());
	assert.ok(current.close());
	assert.ok(old.close());
	assert.deepEqual(f.open(key, { legacyWindowsKey: alias }).ids(), ["w1", "w2"]);
});

test("close confirms release of a deferred old-key maintenance lease", (t) => {
	const f = fixture(t);
	const alias = "old-maintenance-lease";
	const current = "exact-maintenance-lease";
	writeLegacy(workerDir(alias, "w1", f.root), f.root, f.mainSessionFile);
	const oldLease = rosterLockDir(alias, f.root);
	const rename = fs.renameSync;
	const deny = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (path.dirname(path.dirname(String(to))) === oldLease && path.basename(String(to)) === "owner.json") {
			throw Object.assign(new Error("old-key lease still busy"), { code: "EACCES" });
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	let store: ChristinaRosterStore;
	try {
		store = f.open(current, { legacyWindowsKey: alias });
		assert.deepEqual(store.ids(), ["w1"]);
		assert.equal(store.close(), false);
		assert.equal(new ChristinaLifecycleLock(oldLease).activePid(), process.pid);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(store.close());
	assert.equal(new ChristinaLifecycleLock(oldLease).activePid(), undefined);
});

test("close cannot confirm a store with a published worker writer", (t) => {
	const f = fixture(t);
	const key = "writer-draining";
	const store = f.open(key);
	const writer = new ChristinaLifecycleLock(path.join(workerDir(key, store.allocate(), f.root), WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try {
		assert.equal(store.close(), false);
		assert.equal(new ChristinaLifecycleLock(rosterLockDir(key, f.root)).activePid(), process.pid);
		assert.throws(() => store.allocate(), /closed/);
	} finally {
		assert.ok(writer.releaseOwnership());
	}
	assert.equal(store.close(), true);
	assert.equal(new ChristinaLifecycleLock(rosterLockDir(key, f.root)).activePid(), undefined);
});

test("interrupted publication leaves the singleton intact and resumes without re-importing it", (t) => {
	const f = fixture(t);
	const key = "atomic-adoption";
	const old = legacyWorkerDir(key, f.root);
	const transcript = writeLegacy(old, f.root, f.mainSessionFile);
	const original = fs.readFileSync(transcript, "utf8");
	const meta = fs.readFileSync(path.join(old, META_FILE), "utf8");
	const w1 = workerDir(key, "w1", f.root);
	const rename = fs.renameSync;
	const denyPublish = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === w1) {
			assert.equal(fs.readFileSync(transcript, "utf8"), original);
			assert.equal(fs.readFileSync(path.join(old, META_FILE), "utf8"), meta);
			throw Object.assign(new Error("simulated publication failure"), { code: "EACCES" });
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => f.open(key), /simulated publication failure/);
		assert.equal(fs.existsSync(w1), false);
	} finally {
		denyPublish.mock.restore();
		syncBuiltinESMExports();
	}

	const recovered = f.open(key);
	assert.deepEqual(recovered.ids(), ["w1"]);
	assert.equal(fs.readFileSync(path.join(w1, "legacy.jsonl"), "utf8"), original);
	assert.equal(fs.readFileSync(transcript, "utf8"), original);
	// A slot reset does not delete its completed import receipt.
	fs.unlinkSync(path.join(w1, "legacy.jsonl"));
	recovered.close();
	assert.deepEqual(f.open(key).ids(), ["w1"]);
	assert.equal(fs.existsSync(path.join(w1, "legacy.jsonl")), false);
});

test("a downgrade can only write its preserved singleton and divergent history gets a new slot", (t) => {
	const f = fixture(t);
	const key = "downgrade-divergence";
	const old = legacyWorkerDir(key, f.root);
	const transcript = writeLegacy(old, f.root, f.mainSessionFile);
	const original = fs.readFileSync(transcript, "utf8");
	const modern = f.open(key);
	const w1 = workerDir(key, "w1", f.root);
	modern.close();

	const oldWriter = new WorkerDirectoryLock(mainSessionDir(key, f.root), old);
	assert.equal(oldWriter.acquireOwnership().ok, true);
	t.after(() => oldWriter.releaseOwnership());
	const divergent = original + '{"type":"message","legacyOnly":true}\n';
	fs.writeFileSync(transcript, divergent);
	assert.equal(fs.readFileSync(path.join(w1, "legacy.jsonl"), "utf8"), original);

	if (process.platform === "win32") {
		assert.throws(() => f.open(key), /Cannot claim legacy christina worker/);
	} else {
		const whileOldIsLive = f.open(key);
		assert.deepEqual(whileOldIsLive.ids(), ["w1"]);
		whileOldIsLive.close();
	}
	assert.equal(oldWriter.releaseOwnership(), true);
	const recovered = f.open(key);
	assert.deepEqual(recovered.ids(), ["w1", "w2"]);
	assert.equal(fs.readFileSync(path.join(w1, "legacy.jsonl"), "utf8"), original);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w2", f.root), "legacy.jsonl"), "utf8"), divergent);
	assert.equal(fs.readFileSync(transcript, "utf8"), divergent);
	recovered.close();
	assert.deepEqual(f.open(key).ids(), ["w1", "w2"]);
});

test("a crashed foreground leaves an old-reader fence until modern writers exit", (t) => {
	const f = fixture(t);
	const key = "durable-legacy-fence";
	const root = mainSessionDir(key, f.root);
	const old = legacyWorkerDir(key, f.root);
	writeLegacy(old, f.root, f.mainSessionFile);
	const stale = new WorkerDirectoryLock(root, old);
	assert.equal(stale.acquireOwnership().ok, true);
	assert.equal(stale.armDurableFence(), true);
	const deadForeground = 500_000_000;
	assert.equal(isPidAlive(deadForeground), false);
	for (const file of [stale.lockPath, stale.legacyLockPath]) {
		const record = JSON.parse(fs.readFileSync(file, "utf8"));
		assert.equal(typeof record.pid, "undefined");
		fs.writeFileSync(file, JSON.stringify({ ...record, foregroundPid: deadForeground }));
	}
	const writer = new ChristinaLifecycleLock(path.join(workerDir(key, "w1", f.root), WORKER_LEASE_DIR));
	assert.equal(writer.acquireOwnership().ok, true);
	t.after(() => writer.releaseOwnership());
	// A reader that has no modern-writer verifier cannot reclaim the fence.
	assert.equal(new WorkerDirectoryLock(root, old).acquireOwnership().ok, false);
	assert.throws(() => f.open(key), /active writer/);
	assert.equal(writer.releaseOwnership(), true);
	const recovered = f.open(key);
	assert.deepEqual(recovered.ids(), ["w1", "w2"]);
	recovered.close();
	const downgrade = new WorkerDirectoryLock(root, old);
	assert.equal(downgrade.acquireOwnership().ok, true);
	assert.equal(downgrade.releaseOwnership(), true);
});

test("a dead reclaim GC guard no longer permanently blocks legacy acquisition", (t) => {
	const f = fixture(t);
	const key = "stale-gc-guard";
	const old = legacyWorkerDir(key, f.root);
	writeLegacy(old, f.root, f.mainSessionFile);
	const marker = `${path.join(mainSessionDir(key, f.root), LOCK_FILE)}.reclaim`;
	const gc = `${marker}.gc.dead-reclaimer`;
	writeStaleLock(marker, "dead-reclaimer");
	writeStaleLock(gc, "also-dead");
	assert.deepEqual(f.open(key).ids(), ["w1"]);
	assert.equal(fs.existsSync(marker), false);
	assert.equal(fs.existsSync(gc), false);
});

test("roster and compatibility releases keep retrying without touching a successor", async (t) => {
	const f = fixture(t);
	const key = "transient-release-error";
	const old = legacyWorkerDir(key, f.root);
	writeLegacy(old, f.root, f.mainSessionFile);
	const first = f.open(key);
	const primary = path.join(mainSessionDir(key, f.root), LOCK_FILE);
	const leasePath = rosterLockDir(key, f.root);
	const originalUnlink = fs.unlinkSync;
	const originalRename = fs.renameSync;
	const denied = () => Object.assign(new Error("simulated transient release failure"), { code: "EACCES" });
	let legacyAttempts = 0;
	let rosterAttempts = 0;
	const unlink = t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
		if (file === primary) {
			legacyAttempts++;
			throw denied();
		}
		return originalUnlink(file);
	});
	const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (String(to).startsWith(leasePath) && String(to).endsWith("owner.json")) {
			rosterAttempts++;
			throw denied();
		}
		return originalRename(from, to);
	});
	syncBuiltinESMExports();
	try {
		first.close();
		assert.equal(fs.existsSync(primary), true);
		assert.equal(new ChristinaLifecycleLock(leasePath).activePid(), process.pid);
		const deadline = Date.now() + 4000;
		while ((legacyAttempts < 3 || rosterAttempts < 3) && Date.now() < deadline) await wait(25);
		assert.ok(legacyAttempts >= 3 && rosterAttempts >= 3, "both releases retry more than once");
	} finally {
		unlink.mock.restore();
		rename.mock.restore();
		syncBuiltinESMExports();
	}

	const lease = new ChristinaLifecycleLock(leasePath);
	const deadline = Date.now() + 4000;
	while ((fs.existsSync(primary) || lease.activePid() !== undefined) && Date.now() < deadline) await wait(25);
	assert.equal(fs.existsSync(primary), false);
	assert.equal(lease.activePid(), undefined);
	assert.equal(Reflect.get(first, "legacyGuard"), undefined, "timer success clears the closed store's guard reference");
	const second = f.open(key);
	const owner = fs.readFileSync(primary, "utf8");
	first.close();
	assert.equal(fs.readFileSync(primary, "utf8"), owner);
	assert.deepEqual(second.ids(), ["w1"]);
});

test("reload transfers v2 pending releases without dropping their safety predicate", async (t) => {
	const f = fixture(t);
	const key = "previous-pending-release";
	const guard = new WorkerDirectoryLock(mainSessionDir(key, f.root), legacyWorkerDir(key, f.root));
	assert.ok(guard.acquireOwnership().ok);
	const mark = Symbol.for("mpep.christina-mode.pending-roster-lock-releases.v2");
	const globals = globalThis as typeof globalThis & { [mark]?: Map<WorkerDirectoryLock, () => boolean> };
	const previous = globals[mark];
	let safe = false;
	const oldQueue = new Map([[guard, () => safe]]);
	globals[mark] = oldQueue;
	t.after(() => {
		safe = true;
		guard.releaseOwnership();
		if (previous) globals[mark] = previous;
		else delete globals[mark];
	});
	await import(new URL("../../mpep/christina-mode/roster-store.ts?v2-lock-reload", import.meta.url).href);
	assert.equal(oldQueue.has(guard), false);
	assert.ok(guard.verifyCurrentOwnership().ok);
	safe = true;
	assert.ok(f.open("reload-drain").close());
	assert.equal(fs.existsSync(guard.lockPath), false);
});

test("conflicting split adoption does not attach a different transcript to staged metadata", (t) => {
	const f = fixture(t);
	const key = "conflicting-split";
	const old = legacyWorkerDir(key, f.root);
	const transcript = writeLegacy(old, f.root, f.mainSessionFile);
	const staged = path.join(mainSessionDir(key, f.root), "workers", ".adopting-w1");
	fs.mkdirSync(staged, { recursive: true });
	const metadata = path.join(staged, META_FILE);
	fs.renameSync(path.join(old, META_FILE), metadata);
	const conflicting = fs.readFileSync(transcript, "utf8").replace('"legacy"', '"unrelated"');
	fs.writeFileSync(transcript, conflicting);
	assert.deepEqual(f.open(key).ids(), []);
	assert.equal(fs.readFileSync(transcript, "utf8"), conflicting);
	assert.equal(JSON.parse(fs.readFileSync(metadata, "utf8")).sessionId, "legacy");
	assert.equal(fs.existsSync(path.join(old, META_FILE)), false);
});

test("POSIX trimmed keys import only slots with an exact foreground owner and relocate proved pins", { skip: process.platform === "win32" }, (t) => {
	const f = fixture(t);
	const plain = f.mainSessionFile;
	const spaced = `${plain} `;
	fs.writeFileSync(plain, "");
	fs.writeFileSync(spaced, "");
	const oldKey = buildWorkerSessionKey("foreground.with.dot", plain);
	const key = buildWorkerSessionKey("foreground.with.dot", spaced);
	const oldSlot = workerDir(oldKey, "w3", f.root);
	const owned = writeLegacy(oldSlot, f.root, spaced);
	fs.writeFileSync(path.join(oldSlot, META_FILE), JSON.stringify({ sessionId: "legacy", cwd: f.root, mainSessionFile: spaced, sessionFile: owned }));
	const foreign = writeLegacy(workerDir(oldKey, "w1", f.root), f.root, plain);
	const unproved = writeLegacy(workerDir(oldKey, "w2", f.root), f.root);
	writeLegacy(legacyWorkerDir(oldKey, f.root), f.root);
	const writer = new ChristinaLifecycleLock(path.join(oldSlot, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try { assert.throws(() => f.open(key, { mainSessionFile: spaced }), /active writer/); }
	finally { assert.ok(writer.releaseOwnership()); }
	const store = f.open(key, { mainSessionFile: spaced });
	assert.deepEqual(store.ids(), ["w3"]);
	assert.equal(store.importedWorkerId(oldKey, "w3"), "w3");
	assert.equal(store.importedWorkerId(oldKey, "w2"), undefined);
	const imported = workerDir(key, "w3", f.root);
	assert.equal(JSON.parse(fs.readFileSync(path.join(imported, META_FILE), "utf8")).sessionFile, path.join(imported, "legacy.jsonl"));
	assert.equal(fs.readFileSync(path.join(imported, "legacy.jsonl"), "utf8"), fs.readFileSync(owned, "utf8"));
	assert.equal(fs.existsSync(path.join(imported, WORKER_LEASE_DIR)), false);
	assert.ok(fs.existsSync(foreign) && fs.existsSync(unproved));
	assert.ok(store.close());
	const reopened = f.open(key, { mainSessionFile: spaced });
	assert.deepEqual(reopened.ids(), ["w3"]);
	assert.equal(reopened.importedWorkerId(oldKey, "w3"), "w3");
});

test("a matching adoption stage cannot authorize a root whose live singleton is foreign", { skip: process.platform !== "win32" }, (t) => {
	const f = fixture(t);
	const key = "foreign-singleton-overlap";
	const old = legacyWorkerDir(key, f.root);
	const staged = path.join(mainSessionDir(key, f.root), "workers", ".adopting-w1");
	const foreign = writeLegacy(old, f.root, path.join(f.root, "unrelated.jsonl"));
	const related = writeLegacy(staged, f.root, f.mainSessionFile);
	assert.throws(() => f.open(key), /Windows legacy singleton/);
	assert.ok(fs.existsSync(foreign));
	assert.ok(fs.existsSync(related));
	assert.equal(fs.existsSync(workerDir(key, "w1", f.root)), false);
	assert.equal(fs.existsSync(path.join(old, LEGACY_LOCK_FILE)), false);
});


function hydrate(dir: string, cwd: string, mainSessionFile: string) {
	return loadWorkerMeta({
		dir, cwd, mainSessionFile, ephemeral: false,
		creationDefaults: { thinking: "off" }, inheritThinking: "off",
		config: { remindIntervalPercent: 0, stallTimeoutSeconds: 0, christinaPrompt: "", remindPrompt: "", filePath: "" },
	});
}

test("migration keeps an explicit pin through duplicate and missing same-ID transcripts", (t) => {
	const f = fixture(t);
	for (const removed of [false, true]) {
		const key = `pinned-${removed}`;
		const dir = legacyWorkerDir(key, f.root);
		const pinned = writeLegacy(dir, f.root, f.mainSessionFile);
		const replacement = path.join(dir, "replacement.jsonl");
		fs.copyFileSync(pinned, replacement);
		fs.writeFileSync(path.join(dir, "other.jsonl"), JSON.stringify({ type: "session", id: "other", cwd: f.root }) + "\n");
		fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify({
			sessionId: "legacy", cwd: f.root, mainSessionFile: f.mainSessionFile, sessionFile: pinned, pinFormat: "exact-v1",
		}));
		if (removed) fs.unlinkSync(pinned);

		const store = f.open(key);
		assert.deepEqual(store.ids(), ["w1"]);
		const destination = workerDir(key, "w1", f.root);
		const loaded = hydrate(destination, f.root, f.mainSessionFile);
		assert.equal(loaded.meta.sessionFile, path.join(destination, path.basename(pinned)));
		assert.equal(loaded.resumed, !removed);
		const wake = findExistingSessionFile(destination, "legacy", true, loaded.meta.sessionFile);
		if (removed) assert.match(wake.reason ?? "", /missing/);
		else assert.equal(wake.file, loaded.meta.sessionFile);
		assert.equal(fs.readFileSync(path.join(destination, path.basename(replacement)), "utf8"), fs.readFileSync(replacement, "utf8"));
	}
});

test("optional import does not follow a linked control directory", (t) => {
	const f = fixture(t);
	const key = "linked-import-controls";
	const store = f.open(key);
	assert.equal(store.allocate(), "w1");
	assert.ok(store.close());
	const original = writeLegacy(legacyWorkerDir(key, f.root), f.root, f.mainSessionFile);
	const outside = path.join(f.root, "outside");
	const unfinished = path.join(outside, ".copy-not-ours");
	fs.mkdirSync(unfinished, { recursive: true });
	fs.writeFileSync(path.join(unfinished, "keep"), "untouched");
	const imports = path.join(path.dirname(workerDir(key, "w1", f.root)), ".legacy-imports");
	fs.symlinkSync(outside, imports, process.platform === "win32" ? "junction" : "dir");

	const reopened = f.open(key);
	assert.deepEqual(reopened.ids(), ["w1"]);
	assert.equal(reopened.archiveDirectory, mainSessionDir(key, f.root));
	assert.deepEqual(fs.readdirSync(outside), [".copy-not-ours"]);
	assert.equal(fs.readFileSync(path.join(unfinished, "keep"), "utf8"), "untouched");
	assert.ok(fs.existsSync(original));
});

test("migration preserves free modern ordinals before assigning singletons and records collisions", (t) => {
	const f = fixture(t);
	const key = "modern-ordinals";
	const alias = "predecessor-ordinals";
	const exact = f.open(key);
	assert.equal(exact.allocate(), "w1");
	assert.ok(exact.close());
	writeLegacy(legacyWorkerDir(key, f.root), f.root, f.mainSessionFile);
	const predecessorSingleton = writeLegacy(legacyWorkerDir(alias, f.root), f.root, f.mainSessionFile);
	fs.appendFileSync(predecessorSingleton, '{"type":"message","differentSingleton":true}\n');
	writeLegacy(workerDir(alias, "w1", f.root), f.root, f.mainSessionFile);
	writeLegacy(workerDir(alias, "w2", f.root), f.root, f.mainSessionFile);
	writeLegacy(workerDir(alias, "w4", f.root), f.root, f.mainSessionFile);
	const moved = f.open(key, { legacyWindowsKey: alias });
	assert.deepEqual(moved.ids(), ["w1", "w2", "w4", "w5", "w6", "w7"]);
	assert.equal(moved.importedWorkerId(alias, "w1"), "w5");
	assert.equal(moved.importedWorkerId(alias, "w2"), "w2");
	assert.equal(moved.importedWorkerId(alias, "w4"), "w4");
	assert.equal(moved.importedWorkerId(alias, "w3"), undefined);
	assert.ok(moved.close());
	// A reopen can read the committed route without re-discovering the alias.
	assert.equal(f.open(key).importedWorkerId(alias, "w1"), "w5");
});

test("cross-key migration warns and keeps the archive when an imported name conflicts", (t) => {
	const f = fixture(t);
	const key = "named-target";
	const alias = "named-predecessor";
	const target = f.open(key);
	assert.equal(target.allocate("Café"), "w1");
	assert.ok(target.close());

	const old = f.open(alias);
	const sourceName = "CAFE\u0301";
	assert.equal(old.allocate(sourceName), "w1");
	assert.ok(old.close());
	const source = workerDir(alias, "w1", f.root);
	const transcript = writeLegacy(source, f.root, f.mainSessionFile);
	fs.appendFileSync(transcript, '{"type":"message","id":"archived-message"}\n');
	const originalTranscript = fs.readFileSync(transcript, "utf8");
	const originalSlot = fs.readFileSync(path.join(source, WORKER_SLOT_FILE), "utf8");

	const warnings: Array<{ name: string; id: string }> = [];
	const migrated = f.open(key, { legacyWindowsKey: alias, onNameConflict: (name, id) => warnings.push({ name, id }) });
	assert.deepEqual(migrated.ids(), ["w1", "w2"]);
	assert.equal(migrated.importedWorkerId(alias, "w1"), "w2");
	assert.equal(migrated.nameOf("w1"), "Café");
	assert.equal(migrated.nameOf("w2"), undefined);
	assert.deepEqual(warnings, [{ name: sourceName, id: "w2" }]);
	const destination = workerDir(key, "w2", f.root);
	assert.equal(fs.existsSync(path.join(destination, WORKER_SLOT_FILE)), false);
	assert.equal(fs.readFileSync(path.join(destination, "legacy.jsonl"), "utf8"), originalTranscript);
	assert.equal(fs.readFileSync(transcript, "utf8"), originalTranscript);
	assert.equal(fs.readFileSync(path.join(source, WORKER_SLOT_FILE), "utf8"), originalSlot);
});

test("an unpublished receipt does not expose a route and resumes without the alias", (t) => {
	const f = fixture(t);
	const key = "route-publication";
	const alias = "route-source";
	const initial = f.open(key);
	assert.equal(initial.allocate(), "w1");
	assert.ok(initial.close());
	const source = writeLegacy(workerDir(alias, "w4", f.root), f.root, f.mainSessionFile);
	const destination = workerDir(key, "w4", f.root);
	const rename = fs.renameSync;
	const deny = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (to === destination) throw new Error("interrupted route publication");
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const interrupted = f.open(key, { legacyWindowsKey: alias });
		assert.deepEqual(interrupted.ids(), ["w1"]);
		assert.equal(interrupted.importedWorkerId(alias, "w4"), undefined);
		assert.ok(interrupted.close());
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	const recovered = f.open(key);
	assert.deepEqual(recovered.ids(), ["w1", "w4"]);
	assert.equal(recovered.importedWorkerId(alias, "w4"), "w4");
	assert.equal(fs.readFileSync(path.join(destination, "legacy.jsonl"), "utf8"), fs.readFileSync(source, "utf8"));
});

test("Windows imports a metadata-less historical case-fold only with observable case-only ownership", { skip: process.platform !== "win32" }, (t) => {
	const f = fixture(t);
	const foreground = path.join(f.root, "MixedCase.jsonl");
	fs.writeFileSync(foreground, "");
	const oldKey = buildLegacyWindowsWorkerSessionKey("case-owner", foreground);
	const key = buildWorkerSessionKey("case-owner", foreground);
	assert.ok(oldKey && oldKey !== key);
	const original = writeLegacy(legacyWorkerDir(oldKey, f.root), f.root);
	const roster = f.open(key, { mainSessionFile: foreground });
	assert.deepEqual(roster.ids(), ["w1"]);
	assert.ok(roster.close());
	assert.ok(fs.existsSync(original));

	const unrelated = "not-a-case-fold";
	writeLegacy(legacyWorkerDir(unrelated, f.root), f.root);
	assert.throws(() => f.open(key, { mainSessionFile: foreground, legacyWindowsKey: unrelated }), /Cannot verify ownership/);
	assert.equal(fs.existsSync(rosterLockDir(unrelated, f.root)), false);

	fs.unlinkSync(foreground);
	assert.throws(() => f.open(key, { mainSessionFile: foreground }), /Cannot verify ownership/);
	assert.ok(fs.existsSync(original));
});

test("POSIX reopens modern slots and independently restores a fenced old stage during a live singleton write", { skip: process.platform === "win32" }, (t) => {
	const f = fixture(t);
	const key = "busy-singleton-with-stage";
	const initial = f.open(key);
	assert.equal(initial.allocate(), "w1");
	assert.ok(initial.close());
	const singleton = legacyWorkerDir(key, f.root);
	const source = writeLegacy(singleton, f.root, f.mainSessionFile);
	const writer = new WorkerDirectoryLock(mainSessionDir(key, f.root), singleton);
	assert.ok(writer.acquireOwnership().ok);
	t.after(() => writer.releaseOwnership());
	const stage = path.join(path.dirname(workerDir(key, "w1", f.root)), ".adopting-w1");
	const staged = writeLegacy(stage, f.root, f.mainSessionFile);
	fs.appendFileSync(staged, '{"type":"message","fromStage":true}\n');
	const stageBytes = fs.readFileSync(staged, "utf8");
	const reopened = f.open(key);
	assert.deepEqual(reopened.ids(), ["w1", "w2"]);
	assert.ok(writer.verifyCurrentOwnership().ok);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w2", f.root), "legacy.jsonl"), "utf8"), stageBytes);
	assert.ok(!fs.readFileSync(source, "utf8").includes("fromStage"));
	assert.ok(reopened.close());
	assert.ok(writer.releaseOwnership());
	assert.deepEqual(f.open(key).ids(), ["w1", "w2", "w3"]);
});

test("a source-slot fork is proved under lease and publishes an exact destination pin without changing ancestry", (t) => {
	const f = fixture(t);
	const key = "verified-fork-current";
	const alias = "verified-fork-old";
	const source = workerDir(alias, "w3", f.root);
	const saved = writeLegacy(source, f.root, f.mainSessionFile);
	fs.unlinkSync(saved);
	const oldCwd = path.join(f.root, "old-cwd");
	const timestamp = "2026-01-01T00:00:01.000Z";
	const forkName = `${timestamp.replace(/[:.]/g, "-")}_legacy.jsonl`;
	const forkHeader = { type: "session", id: "legacy", version: 3, cwd: f.root, parentSession: saved, timestamp };
	const row = '{"type":"model_change","id":"entry","parentId":null,"provider":"synthetic","modelId":"test"}\n';
	const original = JSON.stringify(forkHeader) + "\n" + row;
	const backup = `${saved}.rebased-1.bak`;
	fs.writeFileSync(backup, JSON.stringify({ type: "session", id: "legacy", version: 3, cwd: oldCwd }) + "\n" + row);
	const stage = path.join(source, ".rebase-1-1");
	fs.mkdirSync(stage);
	fs.writeFileSync(path.join(stage, REBASE_COMPLETE_FILE), JSON.stringify({ target: forkName, entries: 1 }));
	const staged = path.join(stage, forkName);
	fs.writeFileSync(staged, original);
	fs.writeFileSync(path.join(source, META_FILE), JSON.stringify({
		sessionId: "legacy", cwd: oldCwd, mainSessionFile: f.mainSessionFile, sessionFile: saved, createdAt: 1, updatedAt: 2,
	}));
	const writer = new ChristinaLifecycleLock(path.join(source, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try { assert.throws(() => f.open(key, { legacyWindowsKey: alias }), /active writer/); }
	finally { assert.ok(writer.releaseOwnership()); }

	const store = f.open(key, { legacyWindowsKey: alias });
	assert.deepEqual(store.ids(), ["w3"]);
	assert.equal(store.importedWorkerId(alias, "w3"), "w3");
	const destination = workerDir(key, "w3", f.root);
	const loaded = hydrate(destination, f.root, f.mainSessionFile);
	assert.ok(loaded.resumed);
	assert.equal(loaded.meta.sessionFile, path.join(destination, forkName));
	assert.equal(findExistingSessionFile(destination, "legacy", true, loaded.meta.sessionFile).file, loaded.meta.sessionFile);
	assert.equal(fs.readFileSync(loaded.meta.sessionFile!, "utf8"), original);
	assert.equal(fs.readFileSync(staged, "utf8"), original);
	assert.ok(fs.existsSync(backup));
	assert.equal(fs.existsSync(path.join(source, forkName)), false);
	assert.ok(store.close());
	assert.equal(f.open(key).importedWorkerId(alias, "w3"), "w3");
});
