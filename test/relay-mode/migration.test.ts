import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir } from "../../mpep/relay-mode/paths.ts";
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
	const independent = f.open(foreignKey);
	assert.deepEqual(independent.ids(), []);
	assert.equal(independent.allocate(), "w1");
	assert.equal(fs.readFileSync(foreignTranscript, "utf8"), original);
	assert.equal(fs.existsSync(path.join(foreign, LEGACY_LOCK_FILE)), false);

	const wrongCwdKey = "wrong-header-cwd";
	const wrongCwd = legacyWorkerDir(wrongCwdKey, f.root);
	const orphan = writeLegacy(wrongCwd, f.root, f.mainSessionFile, path.join(f.root, "unrelated-cwd"));
	assert.deepEqual(f.open(wrongCwdKey).ids(), []);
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
		const ambiguous = f.open(key);
		assert.deepEqual(ambiguous.ids(), []);
		assert.equal(fs.existsSync(path.join(old, "legacy.jsonl")), true);
		ambiguous.close();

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
	assert.equal(fs.existsSync(transcript), true);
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

	const whileOldIsLive = f.open(key);
	assert.deepEqual(whileOldIsLive.ids(), ["w1"]);
	whileOldIsLive.close();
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

test("a failed roster and compatibility release can be retried without touching a successor", (t) => {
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
	const unlink = t.mock.method(fs, "unlinkSync", (file: fs.PathLike) => {
		if (file === primary) throw denied();
		return originalUnlink(file);
	});
	const rename = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (String(to).startsWith(leasePath) && String(to).endsWith("owner.json")) throw denied();
		return originalRename(from, to);
	});
	syncBuiltinESMExports();
	try {
		first.close();
		assert.equal(fs.existsSync(primary), true);
		assert.equal(new RelayLifecycleLock(leasePath).activePid(), process.pid);
	} finally {
		unlink.mock.restore();
		rename.mock.restore();
		syncBuiltinESMExports();
	}

	const second = f.open(key);
	const owner = fs.readFileSync(primary, "utf8");
	first.close();
	assert.equal(fs.readFileSync(primary, "utf8"), owner);
	assert.deepEqual(second.ids(), ["w1"]);
});
