import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { ChristinaLifecycleLock, WorkerDirectoryLock } from "../../mpep/christina-mode/worker/locks.ts";
import { liveLockPid } from "../../mpep/christina-mode/worker/lock-process.ts";

function fixture(t: TestContext): string {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-lock-lifecycle-"));
	t.after(() => fs.rmSync(root, { recursive: true, force: true }));
	return root;
}

const errorWithCode = (code: string) => Object.assign(new Error(`Injected ${code}`), { code });

function epochs(dir: string): string[] {
	return fs.readdirSync(dir).filter((name) => /^[1-9]\d*$/.test(name));
}

test("a transient ownership read error does not abandon an already published claim", (t) => {
	const dir = fixture(t);
	const lock = new ChristinaLifecycleLock(dir);
	assert.deepEqual(lock.acquireOwnership(), { ok: true, continuousOwnership: false });
	const read = fs.readFileSync;
	const deny = t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) => {
		if (args[0] === path.join(dir, "1", "owner.json")) throw errorWithCode("EACCES");
		return read(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(lock.acquireOwnership().ok, false);
		assert.equal(lock.ownsDirectory, true);
		assert.equal(lock.releaseOwnership(), false);
		assert.throws(() => new ChristinaLifecycleLock(dir).activePid(), /EACCES/);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
	assert.deepEqual(lock.acquireOwnership(), { ok: true, continuousOwnership: true });
	assert.equal(lock.releaseOwnership(), true);
	assert.deepEqual(epochs(dir), ["1"]);
});

test("a failed directory sync cannot confirm a published claim or close", { skip: process.platform === "win32" }, (t) => {
	const dir = fixture(t);
	const lock = new ChristinaLifecycleLock(dir);
	const open = fs.openSync;
	let fail = true;
	const deny = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		if (fail && args[0] === path.join(dir, "1")) throw errorWithCode("EIO");
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(lock.acquireOwnership().ok, false);
		assert.equal(lock.ownsDirectory, true);
		assert.equal(lock.verifyCurrentOwnership().ok, false);
		assert.equal(lock.acquireOwnership().ok, false);
		fail = false;
		assert.deepEqual(lock.acquireOwnership(), { ok: true, continuousOwnership: false });
		const gate = JSON.parse(lock.workerStartupEnv().MPEP_CHRISTINA_START_GATE);
		fail = true;
		assert.equal(lock.updateLockWorkerPid(process.pid), false);
		assert.equal(JSON.parse(fs.readFileSync(gate.file, "utf8")).startupToken, undefined);
		fail = false;
		assert.equal(lock.updateLockWorkerPid(process.pid), true);
		assert.equal(JSON.parse(fs.readFileSync(gate.file, "utf8")).startupToken, gate.token);
		fail = true;
		assert.equal(lock.releaseOwnership(), false);
		assert.equal(lock.releaseOwnership(), false);
		assert.equal(lock.ownsDirectory, true);
		fail = false;
		assert.equal(lock.releaseOwnership(), true);
		assert.equal(lock.ownsDirectory, false);
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}
});

test("pruning retains unverified epoch contents but removes verified obsolete records", (t) => {
	const dir = fixture(t);
	const first = new ChristinaLifecycleLock(dir);
	assert.ok(first.acquireOwnership().ok);
	assert.ok(first.releaseOwnership());
	const other = path.join(dir, "1", "unknown");
	fs.writeFileSync(other, "preserve");
	const second = new ChristinaLifecycleLock(dir);
	assert.ok(second.acquireOwnership().ok);
	assert.ok(second.releaseOwnership());
	const third = new ChristinaLifecycleLock(dir);
	assert.ok(third.acquireOwnership().ok);
	assert.equal(fs.readFileSync(other, "utf8"), "preserve");
	assert.deepEqual(epochs(dir).sort(), ["1", "3"]);
	assert.ok(third.releaseOwnership());
});

test("a later prune resumes an interrupted lower epoch removal but never removes an empty head", (t) => {
	const dir = fixture(t);
	const first = new ChristinaLifecycleLock(dir);
	assert.ok(first.acquireOwnership().ok);
	assert.ok(first.releaseOwnership());
	const lower = path.join(dir, "1");
	const rmdir = fs.rmdirSync;
	const deny = t.mock.method(fs, "rmdirSync", (...args: Parameters<typeof fs.rmdirSync>) => {
		if (args[0] === lower) throw errorWithCode("EBUSY");
		return rmdir(...args);
	});
	syncBuiltinESMExports();
	const second = new ChristinaLifecycleLock(dir);
	try {
		assert.ok(second.acquireOwnership().ok);
		assert.deepEqual(fs.readdirSync(lower), []);
		assert.ok(second.releaseOwnership());
	} finally {
		deny.mock.restore();
		syncBuiltinESMExports();
	}

	const third = new ChristinaLifecycleLock(dir);
	assert.ok(third.acquireOwnership().ok);
	assert.deepEqual(epochs(dir), ["3"]);
	assert.ok(third.releaseOwnership());
	fs.unlinkSync(path.join(dir, "3", "owner.json"));
	assert.throws(() => new ChristinaLifecycleLock(dir).activePid(), /Unverified christina lease/);
	assert.ok(!new ChristinaLifecycleLock(dir).acquireOwnership().ok);
	assert.deepEqual(epochs(dir), ["3"]);
});

test("a lease remains bounded across claims and preserves its highest live or closed epoch", (t) => {
	const dir = fixture(t);
	for (let epoch = 1; epoch <= 32; epoch++) {
		const lock = new ChristinaLifecycleLock(dir);
		assert.ok(lock.acquireOwnership().ok);
		assert.deepEqual(epochs(dir), [String(epoch)]);
		assert.deepEqual(new ChristinaLifecycleLock(dir).acquireOwnership(), { ok: false, holderPid: process.pid });
		assert.deepEqual(epochs(dir), [String(epoch)]);
		assert.ok(lock.releaseOwnership());
		assert.equal(new ChristinaLifecycleLock(dir).activePid(), undefined);
		assert.deepEqual(epochs(dir), [String(epoch)]);
	}
});

test("a PID without a comparable birth witness is protected, but a proven recycled PID is not", (t) => {
	const dir = fixture(t);
	const first = new ChristinaLifecycleLock(dir);
	assert.ok(first.acquireOwnership().ok);
	const file = path.join(dir, "1", "owner.json");
	const original = JSON.parse(fs.readFileSync(file, "utf8"));
	const probe = new ChristinaLifecycleLock(dir);
	assert.equal(probe.activePid(), process.pid);
	fs.writeFileSync(file, JSON.stringify({ ...original, pidBirth: "invalid" }));
	assert.equal(probe.activePid(), process.pid);
	if (!original.pidBirth) {
		t.diagnostic("OS process birth probe unavailable; verified conservative behavior");
		return;
	}
	const otherBirth = (original.pidBirth as string).replace(/\d$/, (digit) => digit === "7" ? "8" : "7");
	fs.writeFileSync(file, JSON.stringify({ ...original, pidBirth: otherBirth }));
	assert.equal(probe.activePid(), undefined);
	assert.ok(probe.acquireOwnership().ok);
	assert.ok(first.releaseOwnership());
	assert.ok(probe.verifyCurrentOwnership().ok);
	assert.ok(probe.releaseOwnership());
});

test("PID witnesses distinguish reuse from unavailable and incomparable probes deterministically", () => {
	const boot = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
	const linux = `linux:${boot}:pid:[1]:time:[2]`;
	const matrix = [
		[`${linux}|10`, `${linux}|11`],
		["win32|100", "win32|101"],
		["darwin|Fri Jan  1 00:00:00 2021", "darwin|Fri Jan  1 00:00:01 2021"],
	] as const;
	const pid = 42;
	for (const [expected, reused] of matrix) {
		const record = { pid, pidBirth: expected };
		assert.equal(liveLockPid(record, { isAlive: () => true, birth: () => expected }), pid);
		assert.equal(liveLockPid(record, { isAlive: () => true, birth: () => reused }), undefined);
		assert.equal(liveLockPid(record, { isAlive: () => true, birth: () => undefined }), pid);
		assert.equal(liveLockPid(record, { isAlive: () => false, birth: () => expected }), undefined);
	}
	let probes = 0;
	const record = { pid, pidBirth: `${linux}|10`, foregroundPid: pid, foregroundBirth: `${linux}|10`, workerPid: 43 };
	const probe = { isAlive: () => true, birth: () => { probes++; return `${linux}|11`; } };
	assert.equal(liveLockPid({ ...record, workerPid: undefined }, probe), undefined);
	assert.equal(probes, 1, "multiple fields naming the same PID use the same observed witness");
	assert.equal(liveLockPid(record, probe), 43, "a recycled foreground does not prove a legacy worker died");
	assert.equal(liveLockPid(record, { isAlive: () => true, birth: () => `${linux.replace("time:[2]", "time:[3]")}|11` }), pid);
	assert.equal(liveLockPid({ pid, pidBirth: "malformed" }, probe), pid);
});

test("no-hardlink filesystems never expose an empty or partially published compatibility lock", (t) => {
	const root = fixture(t);
	const compat = new WorkerDirectoryLock(root, path.join(root, "worker"));
	const link = t.mock.method(fs, "linkSync", () => { throw errorWithCode("ENOTSUP"); });
	syncBuiltinESMExports();
	try {
		assert.equal(compat.acquireOwnership().ok, false);
		assert.deepEqual(fs.readdirSync(root), []);
		const modern = new ChristinaLifecycleLock(path.join(root, "modern"));
		assert.ok(modern.acquireOwnership().ok);
		assert.ok(modern.releaseOwnership());
	} finally {
		link.mock.restore();
		syncBuiltinESMExports();
	}
	assert.ok(compat.acquireOwnership().ok);
	assert.ok(compat.releaseOwnership());
});
