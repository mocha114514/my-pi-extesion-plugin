import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { buildLegacyWindowsWorkerSessionKey, buildWorkerSessionKey, legacyWorkerSessionKeys, legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir } from "../../mpep/relay-mode/paths.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { RelayLifecycleLock, WorkerDirectoryLock } from "../../mpep/relay-mode/worker/locks.ts";
import { isPidAlive, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR } from "../../mpep/relay-mode/worker/types.ts";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-relay-migration-"));
	const original = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const mainSessionFile = path.join(root, "main.jsonl");
	const stores: RelayRosterStore[] = [];
	t.after(() => {
		for (const store of stores.reverse()) store.close();
		if (original === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = original;
		fs.rmSync(root, { recursive: true, force: true });
	});
	return {
		root,
		mainSessionFile,
		open(key: string, overrides?: Partial<Parameters<typeof RelayRosterStore.open>[2]>) {
			const store = RelayRosterStore.open(key, root, { cwd: root, mainSessionFile, ...overrides });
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
	const writer = new RelayLifecycleLock(path.join(slot, WORKER_LEASE_DIR));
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
	assert.throws(() => f.open(current, { legacyWindowsKey: alias }), /legacy Windows relay worker roster/);
	assert.ok(old.close());

	const legacyLock = new WorkerDirectoryLock(mainSessionDir(alias, f.root), legacy);
	assert.ok(legacyLock.acquireOwnership().ok);
	try {
		assert.throws(() => f.open(current, { legacyWindowsKey: alias }), /legacy Windows relay worker/);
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
	assert.throws(() => f.open(key), /Cannot claim relay roster/);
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
	let store: RelayRosterStore;
	try {
		store = f.open(current, { legacyWindowsKey: alias });
		assert.deepEqual(store.ids(), ["w1"]);
		assert.equal(store.close(), false);
		assert.equal(new RelayLifecycleLock(oldLease).activePid(), process.pid);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(store.close());
	assert.equal(new RelayLifecycleLock(oldLease).activePid(), undefined);
});

test("close cannot confirm a store with a published worker writer", (t) => {
	const f = fixture(t);
	const key = "writer-draining";
	const store = f.open(key);
	const writer = new RelayLifecycleLock(path.join(workerDir(key, store.allocate(), f.root), WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try {
		assert.equal(store.close(), false);
		assert.equal(new RelayLifecycleLock(rosterLockDir(key, f.root)).activePid(), process.pid);
		assert.throws(() => store.allocate(), /closed/);
	} finally {
		assert.ok(writer.releaseOwnership());
	}
	assert.equal(store.close(), true);
	assert.equal(new RelayLifecycleLock(rosterLockDir(key, f.root)).activePid(), undefined);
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
		assert.throws(() => f.open(key), /Cannot claim legacy relay worker/);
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
	const writer = new RelayLifecycleLock(path.join(workerDir(key, "w1", f.root), WORKER_LEASE_DIR));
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
		assert.equal(new RelayLifecycleLock(leasePath).activePid(), process.pid);
		const deadline = Date.now() + 4000;
		while ((legacyAttempts < 3 || rosterAttempts < 3) && Date.now() < deadline) await wait(25);
		assert.ok(legacyAttempts >= 3 && rosterAttempts >= 3, "both releases retry more than once");
	} finally {
		unlink.mock.restore();
		rename.mock.restore();
		syncBuiltinESMExports();
	}

	const lease = new RelayLifecycleLock(leasePath);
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
	const mark = Symbol.for("mpep.relay-mode.pending-roster-lock-releases.v2");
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
	await import(new URL("../../mpep/relay-mode/roster-store.ts?v2-lock-reload", import.meta.url).href);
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
	const writer = new RelayLifecycleLock(path.join(oldSlot, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try { assert.throws(() => f.open(key, { mainSessionFile: spaced }), /active writer/); }
	finally { assert.ok(writer.releaseOwnership()); }
	const store = f.open(key, { mainSessionFile: spaced });
	assert.deepEqual(store.ids(), ["w1"]);
	const imported = workerDir(key, "w1", f.root);
	assert.equal(JSON.parse(fs.readFileSync(path.join(imported, META_FILE), "utf8")).sessionFile, path.join(imported, "legacy.jsonl"));
	assert.equal(fs.readFileSync(path.join(imported, "legacy.jsonl"), "utf8"), fs.readFileSync(owned, "utf8"));
	assert.equal(fs.existsSync(path.join(imported, WORKER_LEASE_DIR)), false);
	assert.ok(fs.existsSync(foreign) && fs.existsSync(unproved));
	assert.ok(store.close());
	assert.deepEqual(f.open(key, { mainSessionFile: spaced }).ids(), ["w1"]);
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
