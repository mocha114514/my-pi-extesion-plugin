import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { legacyWorkerDir, mainSessionDir, rosterLockDir, sessionsDir, workerDir } from "../../mpep/christina-mode/paths.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { ChristinaLifecycleLock, WorkerDirectoryLock } from "../../mpep/christina-mode/worker/locks.ts";
import { WORKER_LEASE_DIR } from "../../mpep/christina-mode/worker/types.ts";
import {
	cleanupPreservedEphemeralWorkerDir,
	recordEphemeralRosterCleanupOnExit,
	recoverEphemeralRosterCleanup,
} from "../../mpep/christina-mode/worker/disposal.ts";

const moduleUrl = (file: string) => new URL(`../../mpep/christina-mode/${file}`, import.meta.url).href;
const disposalImport = `import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit,
	recoverEphemeralRosterCleanup } from ${JSON.stringify(moduleUrl("worker/disposal.ts"))};`;

async function stop(child: ChildProcess): Promise<void> {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
	const exited = once(child, "exit");
	child.kill();
	await exited;
}

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-christina-cleanup-"));
	const cwd = path.join(root, "project");
	const agent = path.join(root, "agent");
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agent;
	fs.mkdirSync(cwd);
	const stores: ChristinaRosterStore[] = [];
	const children: ChildProcess[] = [];
	t.after(async () => {
		try {
			for (const child of children) await stop(child);
			for (const store of stores) store.close();
		} finally {
			if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = oldAgent;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return {
		root, cwd, agent,
		open(key: string) {
			const store = ChristinaRosterStore.open(key, cwd, { cwd });
			stores.push(store);
			return store;
		},
		async worker() {
			const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"], { cwd, stdio: "ignore" });
			children.push(child);
			await once(child, "spawn");
			assert.ok(child.pid);
			return child;
		},
		foreground(code: string, ...args: string[]) {
			const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, "--", cwd, ...args], {
				cwd, env: { ...process.env, PI_CODING_AGENT_DIR: agent }, encoding: "utf8", timeout: 5_000,
			});
			assert.ifError(child.error);
			assert.equal(child.status, 0, child.stderr);
		},
	};
}

function writeHistory(dir: string): string {
	fs.mkdirSync(dir, { recursive: true });
	const file = path.join(dir, "history.jsonl");
	fs.writeFileSync(file, "history");
	return file;
}

test("a new foreground recovers an exited roster only after every published slot writer dies", async (t) => {
	const f = fixture(t);
	const key = "ephemeral-exited-foreground";
	const a = await f.worker();
	const b = await f.worker();
	const unrelated = writeHistory(mainSessionDir("ephemeral-not-marked", f.cwd));
	const saved = writeHistory(mainSessionDir("saved-session", f.cwd));
	const unclaimedArchive = writeHistory(path.join(sessionsDir(f.cwd), ".retired-774f1db5-f549-4d69-b81f-f6d9026978d7"));
	const projectFile = writeHistory(f.cwd);

	f.foreground(`
		import assert from "node:assert/strict";
		import * as fs from "node:fs";
		import * as path from "node:path";
		import { workerDir } from ${JSON.stringify(moduleUrl("paths.ts"))};
		import { ChristinaRosterStore } from ${JSON.stringify(moduleUrl("roster-store.ts"))};
		import { ChristinaLifecycleLock } from ${JSON.stringify(moduleUrl("worker/locks.ts"))};
		import { WORKER_LEASE_DIR } from ${JSON.stringify(moduleUrl("worker/types.ts"))};
		${disposalImport}
		const [cwd, key, a, b] = process.argv.slice(1);
		const store = ChristinaRosterStore.open(key, cwd, { cwd });
		for (const id of [store.allocate(), store.allocate(), store.allocate(), store.allocate()]) {
			const dir = workerDir(key, id, cwd);
			if (id !== "w4") fs.writeFileSync(path.join(dir, "history.jsonl"), id);
			if (id === "w1") fs.symlinkSync(cwd, path.join(dir, "cwd-link"), "junction");
			if (id === "w2" || id === "w3") {
				const writer = new ChristinaLifecycleLock(path.join(dir, WORKER_LEASE_DIR));
				assert.ok(writer.acquireOwnership().ok);
				assert.ok(writer.updateLockWorkerPid(Number(id === "w2" ? a : b)));
			}
		}
		process.on("exit", () => {
			assert.equal(cleanupPreservedEphemeralWorkerDir(key, cwd), false);
			assert.ok(recordEphemeralRosterCleanupOnExit(key, cwd));
		});
		process.exit(0);
	`, key, String(a.pid), String(b.pid));

	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w2", f.cwd), "history.jsonl"), "utf8"), "w2");
	await stop(a);
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(path.join(workerDir(key, "w3", f.cwd), "history.jsonl"), "utf8"), "w3");
	assert.ok(fs.existsSync(workerDir(key, "w4", f.cwd)), "never-started slot remains until the whole roster can retire");
	await stop(b);

	// Point recovery at a different cache home first; it must not search for jobs elsewhere.
	process.env.PI_CODING_AGENT_DIR = path.join(f.root, "other-agent");
	try {
		recoverEphemeralRosterCleanup(f.cwd);
	} finally {
		process.env.PI_CODING_AGENT_DIR = f.agent;
	}
	assert.ok(fs.existsSync(mainSessionDir(key, f.cwd)));
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(mainSessionDir(key, f.cwd)), false);
	assert.deepEqual(new ChristinaLifecycleLock(rosterLockDir(key, f.cwd)).generation(), { activity: null, activityEpoch: 0 });
	for (const file of [unrelated, saved, unclaimedArchive, projectFile]) {
		assert.equal(fs.readFileSync(file, "utf8"), "history");
	}
});

test("a failed archive removal is durable and only retries the exact detached path", (t) => {
	const f = fixture(t);
	const key = "ephemeral-archive-retry";
	const store = f.open(key);
	const id = store.allocate();
	writeHistory(workerDir(key, id, f.cwd));
	store.close();

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rmSync = mutableFs.rmSync;
	const attempts: string[] = [];
	mutableFs.rmSync = (file, options) => {
		if (typeof file === "string" && path.basename(file).startsWith(".archive-")) {
			attempts.push(file);
			if (attempts.length === 1) return; // A successful call alone is not proof of removal.
			throw Object.assign(new Error("archive temporarily busy"), { code: "EBUSY" });
		}
		return rmSync(file, options);
	};
	syncBuiltinESMExports();
	try {
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(fs.existsSync(mainSessionDir(key, f.cwd)), false);
		assert.equal(attempts.length, 1);
		assert.ok(new ChristinaLifecycleLock(rosterLockDir(key, f.cwd)).generation().activity, "failed deletion must not retire the old generation");
		assert.ok(fs.existsSync(path.join(attempts[0], "workers", id, "history.jsonl")));
		const replacement = f.open(key);
		const replacementFile = writeHistory(workerDir(key, replacement.allocate(), f.cwd));
		replacement.close();
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(attempts.length, 2);
		assert.equal(attempts[1], attempts[0]);
		assert.equal(fs.readFileSync(replacementFile, "utf8"), "history");
	} finally {
		mutableFs.rmSync = rmSync;
		syncBuiltinESMExports();
	}

	f.foreground(`${disposalImport} recoverEphemeralRosterCleanup(process.argv[1]);`);
	assert.equal(fs.existsSync(attempts[0]), false);
	// Recovery in another process must not make this process's pending retry
	// fall back to the replacement at the original path.
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), true);
	assert.equal(fs.readFileSync(path.join(workerDir(key, id, f.cwd), "history.jsonl"), "utf8"), "history");
});

test("verified partial archive removal resumes only on the same physical archive", (t) => {
	const f = fixture(t);
	const key = "ephemeral-partial-archive";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const store = f.open(key);
	const id = store.allocate();
	const slot = workerDir(key, id, f.cwd);
	const writer = new ChristinaLifecycleLock(path.join(slot, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	assert.ok(writer.releaseOwnership());
	writeHistory(slot);
	assert.ok(store.close());

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rm = mutableFs.rmSync;
	let archived: string | undefined;
	const interrupt = t.mock.method(mutableFs, "rmSync", (file: fs.PathLike, options?: fs.RmOptions) => {
		const target = String(file);
		if (!path.basename(target).startsWith(".archive-")) return rm(file, options);
		archived = target;
		const pending = path.join(path.dirname(target), path.basename(target).replace(/^\.archive-/, "pending-"));
		const archivedLease = path.join(target, "workers", id, WORKER_LEASE_DIR);
		assert.equal(JSON.parse(fs.readFileSync(pending, "utf8")).deleting, true);
		// Real recursive deletion can leave a numeric head without its owner.
		fs.unlinkSync(path.join(archivedLease, "1", "owner.json"));
		assert.throws(() => new ChristinaLifecycleLock(archivedLease).activePid(), /Unverified christina lease/);
		throw Object.assign(new Error("interrupted recursive removal"), { code: "EBUSY" });
	});
	syncBuiltinESMExports();
	try {
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	} finally {
		interrupt.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(archived);
	assert.equal(fs.existsSync(root), false);
	const original = path.join(f.root, "partial-archive");
	fs.renameSync(archived, original);
	const foreign = writeHistory(archived);
	const recover = `${disposalImport} recoverEphemeralRosterCleanup(process.argv[1]);`;
	f.foreground(recover);
	assert.equal(fs.readFileSync(foreign, "utf8"), "history");
	assert.ok(new ChristinaLifecycleLock(lease).generation().activity);
	fs.unlinkSync(foreign);
	fs.rmdirSync(archived);
	fs.renameSync(original, archived);
	f.foreground(recover);
	assert.equal(fs.existsSync(archived), false);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
});

test("a deferred shutdown is superseded when a new lease reopens even the same directory", (t) => {
	const f = fixture(t);
	const key = "ephemeral-reopened";
	const store = f.open(key);
	const id = store.allocate();
	assert.equal(recordEphemeralRosterCleanupOnExit(key, f.cwd), true);
	store.close();

	const replacement = f.open(key);
	const history = writeHistory(workerDir(key, id, f.cwd));
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
	replacement.close();
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});

test("cleanup preserves a legacy persistent worker even under an ephemeral key", (t) => {
	const f = fixture(t);
	const key = "ephemeral-with-persistent-legacy";
	const legacy = legacyWorkerDir(key, f.cwd);
	const history = writeHistory(legacy);
	fs.writeFileSync(path.join(legacy, "meta.json"), JSON.stringify({
		cwd: f.cwd,
		mainSessionFile: path.join(f.cwd, "saved.jsonl"),
	}));
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});

test("cleanup leaves malformed or persistent worker metadata in place", (t) => {
	const f = fixture(t);
	const entries = [
		["ephemeral-malformed-legacy", (key: string) => legacyWorkerDir(key, f.cwd), "{broken"],
		["ephemeral-malformed-slot", (key: string) => workerDir(key, "w1", f.cwd), '{"mainSessionFile":42}'],
		["ephemeral-persistent-slot", (key: string) => workerDir(key, "w1", f.cwd), '{"mainSessionFile":" "}'],
	] as const;
	for (const [key, location, contents] of entries) {
		const dir = location(key);
		const history = writeHistory(dir);
		const meta = path.join(dir, "meta.json");
		fs.writeFileSync(meta, contents);
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(fs.readFileSync(meta, "utf8"), contents);
		assert.equal(fs.readFileSync(history, "utf8"), "history");
	}
});

test("cleanup does not follow a substituted sessions directory outside the cache", (t) => {
	const f = fixture(t);
	const key = "ephemeral-outside";
	const sessions = sessionsDir(f.cwd);
	fs.mkdirSync(path.dirname(sessions), { recursive: true });
	fs.symlinkSync(f.cwd, sessions, "junction");
	const history = writeHistory(path.join(f.cwd, key));
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.readFileSync(history, "utf8"), "history");
});

test("a cleanup claim blocked by a legacy owner does not invalidate its shutdown intent", (t) => {
	const f = fixture(t);
	const key = "ephemeral-legacy-blocked";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const store = f.open(key);
	const history = writeHistory(workerDir(key, store.allocate(), f.cwd));
	assert.ok(recordEphemeralRosterCleanupOnExit(key, f.cwd));
	store.close();
	const legacy = new WorkerDirectoryLock(root, legacyWorkerDir(key, f.cwd));
	assert.ok(legacy.acquireOwnership().ok);
	recoverEphemeralRosterCleanup(f.cwd);
	assert.ok(fs.existsSync(history));
	assert.deepEqual(fs.readdirSync(lease).filter((name) => /^\d+$/.test(name)), ["2"]);
	assert.ok(legacy.releaseOwnership());

	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(root), false);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
});

test("external lease retirement retries only after the physical archive is gone", (t) => {
	const f = fixture(t);
	const key = "ephemeral-lease-retry";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const store = f.open(key);
	writeHistory(workerDir(key, store.allocate(), f.cwd));
	store.close();

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rename = mutableFs.renameSync;
	let attempted = false;
	const deny = t.mock.method(mutableFs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (path.dirname(path.dirname(String(to))) === lease && path.basename(String(to)) === "owner.json" &&
			JSON.parse(fs.readFileSync(from, "utf8")).activity === null) {
			attempted = true;
			const queue = path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key);
			assert.equal(fs.readdirSync(queue).some((name) => name.startsWith(".archive-")), false);
			throw Object.assign(new Error("lease temporarily busy"), { code: "EBUSY" });
		}
		assert.notEqual(from, lease, "retirement must not rename the lease into the archive filesystem");
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
		assert.equal(fs.existsSync(root), false);
		assert.ok(attempted);
		assert.ok(new ChristinaLifecycleLock(lease).generation().activity);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}

	f.foreground(`${disposalImport} recoverEphemeralRosterCleanup(process.argv[1]);`);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
	assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), true);
});

test("a delayed lease publication cannot cross retirement and pathname reuse", (t) => {
	const f = fixture(t);
	const key = "ephemeral-lease-aba";
	const lease = rosterLockDir(key, f.cwd);
	const first = f.open(key);
	writeHistory(workerDir(key, first.allocate(), f.cwd));
	first.close();

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rename = mutableFs.renameSync;
	let replacement: ChristinaRosterStore | undefined;
	let replacementFile: string | undefined;
	const pause = t.mock.method(mutableFs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (!replacement && to === path.join(lease, "2") && path.basename(String(from)).startsWith(".claim-")) {
			pause.mock.restore();
			syncBuiltinESMExports();
			assert.ok(cleanupPreservedEphemeralWorkerDir(key, f.cwd));
			assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
			replacement = f.open(key);
			replacementFile = writeHistory(workerDir(key, replacement.allocate(), f.cwd));
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		const stalled = new ChristinaLifecycleLock(lease);
		assert.equal(stalled.acquireOwnership().ok, false);
		assert.ok(stalled.releaseOwnership());
	} finally {
		pause.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(replacement);
	assert.ok(replacementFile);
	assert.equal(fs.readFileSync(replacementFile, "utf8"), "history");
	assert.deepEqual(replacement.ids(), ["w1"]);
	assert.equal(Math.max(...fs.readdirSync(lease).filter((name) => /^\d+$/.test(name)).map(Number)), 3);
});

test("a legacy epoch-only cleanup intent still retires its original physical root", (t) => {
	const f = fixture(t);
	const key = "ephemeral-v1-intent";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const initial = f.open(key);
	writeHistory(workerDir(key, initial.allocate(), f.cwd));
	assert.ok(initial.close());
	const { dev, ino, birthtimeNs } = fs.lstatSync(root, { bigint: true });
	const queue = path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key);
	fs.mkdirSync(queue, { recursive: true });
	fs.writeFileSync(path.join(queue, `pending-${randomUUID()}`), JSON.stringify({ identity: `${dev}:${ino}:${birthtimeNs}`, epoch: 1 }));
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(root), false);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
});

test("an active slot writer does not advance the legacy cleanup epoch", (t) => {
	const f = fixture(t);
	const key = "ephemeral-v1-live-writer";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const initial = f.open(key);
	const slot = workerDir(key, initial.allocate(), f.cwd);
	const history = writeHistory(slot);
	assert.ok(initial.close());
	const { dev, ino, birthtimeNs } = fs.lstatSync(root, { bigint: true });
	const queue = path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key);
	fs.mkdirSync(queue, { recursive: true });
	const marker = path.join(queue, `pending-${randomUUID()}`);
	const intent = { identity: `${dev}:${ino}:${birthtimeNs}`, epoch: 1 };
	fs.writeFileSync(marker, JSON.stringify(intent));
	// Simulate a surviving slot writer after the foreground lease was closed.
	const writer = new ChristinaLifecycleLock(path.join(slot, WORKER_LEASE_DIR));
	assert.ok(writer.acquireOwnership().ok);
	try {
		recoverEphemeralRosterCleanup(f.cwd);
		assert.equal(fs.readFileSync(history, "utf8"), "history");
		assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), intent);
		// The old reader can only compare the highest numeric directory.
		assert.deepEqual(fs.readdirSync(lease).filter((name) => /^\d+$/.test(name)), ["1"]);
	} finally {
		assert.ok(writer.releaseOwnership());
	}
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(root), false);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
});

test("a detached legacy epoch intent retires its lease using the exact old archive", (t) => {
	const f = fixture(t);
	const key = "ephemeral-v1-detached";
	const root = mainSessionDir(key, f.cwd);
	const lease = rosterLockDir(key, f.cwd);
	const initial = f.open(key);
	writeHistory(workerDir(key, initial.allocate(), f.cwd));
	assert.ok(initial.close());
	const queue = path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key);
	fs.mkdirSync(queue, { recursive: true });
	const archive = path.join(queue, `.retired-${randomUUID()}`);
	const marker = path.join(queue, `pending-${randomUUID()}`);
	const { dev, ino, birthtimeNs } = fs.lstatSync(root, { bigint: true });
	fs.writeFileSync(marker, JSON.stringify({ identity: `${dev}:${ino}:${birthtimeNs}`, epoch: 1 }));
	fs.renameSync(root, archive);
	const invalidMeta = path.join(archive, "workers", "w1", "meta.json");
	fs.writeFileSync(invalidMeta, "null");
	recoverEphemeralRosterCleanup(f.cwd);
	assert.ok(fs.existsSync(marker));
	assert.ok(new ChristinaLifecycleLock(lease).generation().activity);
	const preserved = fs.readdirSync(queue).find((name) => name.startsWith(".archive-") || name.startsWith(".retired-"));
	assert.ok(preserved);
	const archivedMeta = path.join(queue, preserved, "workers", "w1", "meta.json");
	assert.equal(fs.readFileSync(archivedMeta, "utf8"), "null");
	fs.writeFileSync(archivedMeta, "{}");
	recoverEphemeralRosterCleanup(f.cwd);
	assert.equal(fs.existsSync(path.join(queue, preserved)), false);
	assert.equal(fs.existsSync(marker), false);
	assert.deepEqual(new ChristinaLifecycleLock(lease).generation(), { activity: null, activityEpoch: 0 });
});

test("a reloaded v1 direct retry cannot retarget after another cleaner drains its queue", (t) => {
	const f = fixture(t);
	const key = "ephemeral-v1-retry";
	const queue = path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key);
	const mark = Symbol.for("mpep.christina-mode.ephemeral-cleanup-retries.v1");
	const globals = globalThis as typeof globalThis & { [mark]?: Set<string> };
	const previous = globals[mark];
	globals[mark] = new Set([queue]);
	t.after(() => {
		if (previous) globals[mark] = previous;
		else delete globals[mark];
	});

	const replacement = f.open(key);
	const history = writeHistory(workerDir(key, replacement.allocate(), f.cwd));
	replacement.close();
	assert.ok(cleanupPreservedEphemeralWorkerDir(key, f.cwd));
	assert.equal(fs.readFileSync(history, "utf8"), "history");
	assert.equal(globals[mark]?.has(queue), false);
});

test("a legacy claimant that stages after retirement cannot overtake the successor", (t) => {
	const f = fixture(t);
	const key = "ephemeral-old-staging";
	const lease = rosterLockDir(key, f.cwd);
	const first = f.open(key);
	writeHistory(workerDir(key, first.allocate(), f.cwd));
	assert.ok(first.close());
	const readHead = () => Math.max(...fs.readdirSync(lease).filter((name) => /^\d+$/.test(name)).map(Number));
	const delayedEpoch = readHead() + 1;

	assert.ok(cleanupPreservedEphemeralWorkerDir(key, f.cwd));
	const replacement = f.open(key);
	const held = readHead();
	assert.ok(held > delayedEpoch);
	assert.ok(replacement.allocate());
	// HEAD 5477dec chose its numeric epoch before creating the staging directory.
	const staged = fs.mkdtempSync(path.join(lease, ".claim-"));
	fs.writeFileSync(path.join(staged, "owner.json"), JSON.stringify({ ownerId: randomUUID(), pid: process.pid, createdAt: 0 }));
	try { fs.renameSync(staged, path.join(lease, String(delayedEpoch))); } catch (error) {
		assert.ok(["EEXIST", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""));
	}
	assert.equal(readHead(), held, "the legacy reader's highest numeric record remains the successor");
	replacement.assertOpen();
	assert.ok(replacement.close());
	const later = f.open(key);
	assert.deepEqual(fs.readdirSync(lease).filter((name) => /^\d+$/.test(name)), [String(held + 1)]);
	assert.ok(later.close());
});

for (const change of ["activity", "directory"] as const) {
	test(`a direct cleanup blocked on its first preflight cannot retarget after a change of ${change}`, (t) => {
		const f = fixture(t);
		const key = `ephemeral-first-preflight-${change}`;
		const root = mainSessionDir(key, f.cwd);
		const store = f.open(key);
		const id = store.allocate();
		const slot = workerDir(key, id, f.cwd);
		const history = writeHistory(slot);
		assert.ok(store.close());
		const writer = new ChristinaLifecycleLock(path.join(slot, WORKER_LEASE_DIR));
		assert.ok(writer.acquireOwnership().ok);
		try {
			assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
			assert.equal(fs.existsSync(path.join(sessionsDir(f.cwd), ".ephemeral-cleanup", key)), false);
		} finally {
			assert.ok(writer.releaseOwnership());
		}

		if (change === "activity") {
			assert.ok(f.open(key).close());
		} else {
			const previous = path.join(f.root, "previous-roster");
			fs.renameSync(root, previous);
			assert.equal(fs.readFileSync(path.join(previous, path.relative(root, history)), "utf8"), "history");
			writeHistory(slot);
		}
		assert.ok(cleanupPreservedEphemeralWorkerDir(key, f.cwd));
		assert.equal(fs.readFileSync(history, "utf8"), "history");
	});
}

test("a direct cleanup retry uses its original intent even if marker publication initially failed", (t) => {
	const f = fixture(t);
	const key = "ephemeral-marker-retry";
	const initial = f.open(key);
	const id = initial.allocate();
	initial.close();

	const mutableFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const rename = mutableFs.renameSync;
	const deny = t.mock.method(mutableFs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (path.basename(String(to)).startsWith("pending-")) {
			throw Object.assign(new Error("intent temporarily unwritable"), { code: "EACCES" });
		}
		return rename(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(cleanupPreservedEphemeralWorkerDir(key, f.cwd), false);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	const replacement = f.open(key);
	const history = writeHistory(workerDir(key, id, f.cwd));
	replacement.close();
	assert.ok(cleanupPreservedEphemeralWorkerDir(key, f.cwd));
	assert.equal(fs.readFileSync(history, "utf8"), "history");
	assert.ok(fs.existsSync(rosterLockDir(key, f.cwd)));
});
