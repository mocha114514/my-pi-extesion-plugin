import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { commitDispatch, DISPATCH_EPOCH } from "../../mpep/subagent/dispatch.ts";
import { acknowledgeKeepHandoff, handOffKeep, recoverKeepHandoff, restoreKeepReader } from "../../mpep/subagent/keep-handoff.ts";
import { META_FILE, readStoredMeta } from "../../mpep/subagent/mailbox-meta.ts";
import { mainSessionKey } from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool, type Instance, type InstanceMeta } from "../../mpep/subagent/pool.ts";
import { findHistory, pinKeptHistory, releaseKeptHistoryPin, sameHistoryPath } from "../../mpep/subagent/spawn-policy.ts";

const windows = process.platform === "win32";
const timestamp = "2026-11-24T00:00:00.000Z";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-storage-second-round-"));
	const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const key = mainSessionKey(undefined, root, randomUUID());
	const pools: InstancePool[] = [];
	const track = (pool = new InstancePool(key)) => {
		pools.push(pool);
		return pool;
	};
	t.after(async () => {
		for (const pool of pools) {
			pool.retire();
			await pool.reapInBackground();
		}
		if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const add = (pool: InstancePool, status: InstanceMeta["status"] = "recovered") => {
		const instance: Instance = {
			dir: pool.directoryFor("worker"), displayItems: [], finalOutput: "", usage: emptyUsage(),
			meta: {
				id: "worker", sessionId: randomUUID(), agent: "test", cwd: root, task: "previous task",
				status, createdAt: 1, updatedAt: 1,
			},
		};
		pool.add(instance);
		return instance;
	};
	return { root, key, track, add };
}

function history(instance: Instance, file: string | Buffer): void {
	const { sessionId: id, cwd } = instance.meta;
	fs.writeFileSync(file, `${JSON.stringify({ type: "session", id, cwd, version: 3, timestamp })}\n`);
}

function attachWriter(pool: InstancePool, instance: Instance) {
	let alive = true;
	pool.attachClient(instance, {
		get alive() { return alive; },
		observeSpawn() {}, revokeStartup() {},
		hasConfirmedExit() { return !alive; },
		async stopAndConfirm() { alive = false; },
	} as unknown as RpcSubprocess);
}

function ioFailure(): Error {
	return Object.assign(new Error("Injected storage failure"), { code: "EIO" });
}

test("cold and warm keep authenticate the actual nonstandard history name", async t => {
	const { root, track, add } = fixture(t);
	const before = track();
	const instance = add(before);
	const file = path.join(instance.dir, "imported-transcript.jsonl");
	history(instance, file);
	attachWriter(before, instance);
	assert.equal(before.keep(instance), "resumable");
	before.assertWarmResumeSource(instance, file);
	assert.throws(() => before.assertWarmResumeSource(instance, path.join(instance.dir, "different.jsonl")), /history/i);

	before.retire();
	assert.equal(await before.reapInBackground(), true);
	const after = track();
	after.recoverFromDisk();
	const recovered = after.get(instance.meta.id)!;
	const selected = findHistory(root, recovered.meta.sessionId, recovered.dir, { coldResume: true });
	assert.equal(selected, file);
	after.assertResumeSource(recovered, selected);
});

test("byte-name equality does not authenticate a decoded replacement character", () => {
	const raw = Buffer.from([0xff]);
	assert.equal(sameHistoryPath(raw, raw.toString("utf8")), false);
	assert.equal(sameHistoryPath(Buffer.from("\ufffd"), "\ufffd"), true);
	assert.equal(sameHistoryPath(Buffer.from("\ufffd"), "\ud800"), false);
});

test("an archived raw POSIX name cannot authenticate its decoded lookalike", { skip: windows }, t => {
	const { root, track, add } = fixture(t);
	const pool = track();
	const instance = add(pool);
	const file = Buffer.concat([Buffer.from(`${instance.dir}/saved-`), Buffer.from([0xff]), Buffer.from(".jsonl")]);
	history(instance, file);
	attachWriter(pool, instance);
	assert.equal(pool.keep(instance), "archive-only-non-utf8");
	assert.throws(() => findHistory(root, instance.meta.sessionId, instance.dir, { coldResume: true }), /non-UTF-8/);
	const decoded = file.toString("utf8");
	assert.throws(() => pool.assertResumeSource(instance, decoded), /history/i);
	assert.throws(() => pool.assertWarmResumeSource(instance, decoded), /history/i);
});

test("an empty keep retry upgrades its retained reader before ACK", t => {
	const { track, add } = fixture(t);
	const instance = add(track());
	const { dir } = instance;
	const meta = { ...instance.meta, status: "kept" as const };
	const pending = { meta, text: JSON.stringify(meta), historyPin: pinKeptHistory(dir, meta.sessionId, meta.cwd) };
	handOffKeep(dir, pending);
	history(instance, path.join(dir, "arrived-late.jsonl"));
	pending.historyPin.held = pinKeptHistory(dir, meta.sessionId, meta.cwd).held;
	try {
		assert.throws(() => acknowledgeKeepHandoff(dir, pending), /without binding/);
		restoreKeepReader(dir, pending);
		assert.match(recoverKeepHandoff(dir, meta)?.proof ?? "", /^[a-f0-9]{64}$/);
		acknowledgeKeepHandoff(dir, pending);
		const recovered = recoverKeepHandoff(dir, meta);
		assert.equal(recovered?.confirmOnly, true);
		assert.match(recovered?.proof ?? "", /^[a-f0-9]{64}$/);
	} finally { releaseKeptHistoryPin(pending.historyPin); }
});

test("retirement retains the lease and the late reader on transient witness I/O failure", { skip: windows }, async t => {
	const { track, add } = fixture(t);
	const pool = track();
	const instance = add(pool, "awaiting_decision");
	const file = path.join(instance.dir, "arrived-during-keep.jsonl");
	const metadata = path.join(instance.dir, META_FILE);
	const rename = fs.renameSync;
	const open = fs.openSync;
	const link = fs.linkSync;
	const readers = new Set<number>();
	let arrived = false;
	let failLink = true;
	let linkFailures = 0;
	const renameMock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
		rename(from, to);
		if (!arrived && to === metadata) {
			arrived = true;
			history(instance, file);
		}
	});
	const openMock = t.mock.method(fs, "openSync", (name: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
		const fd = open(name, flags, mode);
		if (Buffer.isBuffer(name) && name.equals(Buffer.from(file))) readers.add(fd);
		return fd;
	});
	const linkMock = t.mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
		if (failLink && Buffer.isBuffer(from) && from.equals(Buffer.from(file))) {
			linkFailures++;
			throw ioFailure();
		}
		link(from, to);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => pool.keep(instance), /Injected storage failure/);
		const inode = fs.statSync(file, { bigint: true }).ino;
		const reader = [...readers].find(fd => {
			try { return fs.fstatSync(fd, { bigint: true }).ino === inode; } catch { return false; }
		});
		assert.notEqual(reader, undefined);
		pool.retire();
		const initialFailures = linkFailures;
		assert.equal(await pool.reapInBackground(), false);
		assert.ok(linkFailures > initialFailures);
		assert.equal(fs.fstatSync(reader!, { bigint: true }).ino, inode);
		failLink = false;
		assert.equal(await pool.reapInBackground(), true);
		assert.throws(() => fs.fstatSync(reader!), { code: "EBADF" });
		assert.match(recoverKeepHandoff(instance.dir, instance.meta)?.proof ?? "", /^[a-f0-9]{64}$/);
	} finally {
		renameMock.mock.restore();
		openMock.mock.restore();
		linkMock.mock.restore();
		syncBuiltinESMExports();
	}
});

test("startup rollback recognizes only its own rolled-back first epoch on the original empty reservation", async t => {
	const { key, track, add } = fixture(t);
	class FailedBeforePublication extends InstancePool {
		override commitDispatchMeta(): void { throw ioFailure(); }
	}
	const pool = track(new FailedBeforePublication(key));
	const instance = add(pool);
	const epoch = path.join(instance.dir, DISPATCH_EPOCH);
	fs.writeFileSync(epoch, randomUUID());
	assert.equal(await pool.rollbackUnstarted(instance), false);
	fs.unlinkSync(epoch);
	assert.throws(() => commitDispatch(pool, instance, { ...instance.meta, status: "running" }), /Injected storage failure/);
	const owned = fs.readFileSync(epoch);
	fs.writeFileSync(epoch, randomUUID());
	assert.equal(await pool.rollbackUnstarted(instance), false);
	fs.writeFileSync(epoch, owned);

	const lstat = fs.lstatSync;
	let differentInode = true;
	const lstatMock = t.mock.method(fs, "lstatSync", (file: fs.PathLike, options?: fs.StatOptions) => {
		const stat = lstat(file, options);
		if (file !== instance.dir || !stat || !("birthtimeNs" in stat)) return stat;
		return differentInode ? { ...stat, ino: stat.ino + 1n, isDirectory: () => true } :
			{ ...stat, birthtimeNs: stat.birthtimeNs + 1n, isDirectory: () => true };
	});
	syncBuiltinESMExports();
	try {
		assert.equal(await pool.rollbackUnstarted(instance), false);
		if (process.platform === "linux") {
			differentInode = false;
			assert.equal(pool.isUnstarted(instance), true); // libuv may be reporting ctime here.
		}
	} finally { lstatMock.mock.restore(); syncBuiltinESMExports(); }

	const result = path.join(instance.dir, "result.md");
	fs.writeFileSync(result, "unexpected output");
	assert.equal(await pool.rollbackUnstarted(instance), false);
	fs.unlinkSync(result);
	assert.equal(await pool.rollbackUnstarted(instance), true);
});

test("list reconciles the real owned mailbox after losing the dispatch metadata barrier receipt", t => {
	const { track, add } = fixture(t);
	const pool = track();
	const instance = add(pool, "awaiting_decision");
	const previous = instance.meta;
	const task = "unissued new task";
	instance.finalOutput = "previous result";
	fs.writeFileSync(path.join(instance.dir, "result.md"), instance.finalOutput);
	let fail = true;
	const fsync = fs.fsyncSync;
	const exec = childProcess.execFileSync;
	const barrier = windows ? t.mock.method(childProcess, "execFileSync", (command: string, argv?: readonly string[], options?: childProcess.ExecFileSyncOptions) => {
		const op = options?.env?.MPEP_SUBAGENT_STORAGE_OP;
		const { from, to } = op ? JSON.parse(op) : {};
		const publishingMeta = to === path.toNamespacedPath(path.join(instance.dir, META_FILE));
		if (fail && !from && op && readStoredMeta(instance.dir)?.meta.task === task) throw ioFailure();
		const result = exec(command, argv, options);
		if (fail && publishingMeta) throw ioFailure(); // The native rename is already visible, but its receipt is lost.
		return result;
	}) : t.mock.method(fs, "fsyncSync", (fd: number) => {
		if (fail && fs.fstatSync(fd).isDirectory() && readStoredMeta(instance.dir)?.meta.task === task) throw ioFailure();
		fsync(fd);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => commitDispatch(pool, instance, { ...previous, status: "running", task }), /Injected storage failure/);
		assert.equal(readStoredMeta(instance.dir)?.meta.task, task);
		assert.equal(pool.rescanFromDisk()[0], instance);
		assert.equal(pool.listTransition(instance), "mailbox temporarily unreadable");
		fail = false;
		assert.equal(pool.rescanFromDisk()[0], instance);
		assert.equal(pool.get(instance.meta.id), instance);
		assert.equal(instance.meta.status, "recovered");
		assert.equal(instance.meta.task, task);
		assert.match(instance.meta.lastError!, /commit was unconfirmed/);
		assert.deepEqual(readStoredMeta(instance.dir)?.meta, JSON.parse(JSON.stringify(instance.meta)));
		assert.equal(instance.finalOutput, "");
		assert.equal(fs.existsSync(path.join(instance.dir, "result.md")), false);
	} finally { barrier.mock.restore(); syncBuiltinESMExports(); }
});

test("drop emits deleting before it emits removal", async t => {
	const { track, add } = fixture(t);
	const pool = track();
	const instance = add(pool);
	const transitions: string[] = [];
	t.after(pool.onChange(() => {
		const current = pool.get(instance.meta.id);
		transitions.push(current ? pool.listTransition(current) ?? "present" : "absent");
	}));
	assert.equal(await pool.dropExplicitly(instance.meta.id), true);
	assert.deepEqual(transitions, ["deleting", "absent"]);
});
