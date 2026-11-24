import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import test, { type TestContext } from "node:test";
import { commitDispatch, observeDispatch, recoverDispatch, recoverFailedDispatch } from "../../mpep/subagent/dispatch.ts";
import { cleanWithTemporaryDropLease, hasTemporaryLeaseCleanup, pendingTemporaryLeaseCleanup } from "../../mpep/subagent/drop-cleanup.ts";
import { detachDropHistoryWitness, hasDropHistoryAlias } from "../../mpep/subagent/drop-history-witness.ts";
import { finishDrop, prepareDrop, retireDrop } from "../../mpep/subagent/drop-storage.ts";
import { DropStorage, syncCacheDirectories } from "../../mpep/subagent/durable-storage.ts";
import {
	acknowledgeKeepHandoff, assertCompletedKeepSource, handOffKeep, recoverKeepHandoff, restoreKeepReader, type PendingKeep,
} from "../../mpep/subagent/keep-handoff.ts";
import { META_FILE, readStoredMeta, type InstanceMeta } from "../../mpep/subagent/mailbox-meta.ts";
import type { Instance, InstancePool } from "../../mpep/subagent/pool.ts";
import type { KeptHistoryPin } from "../../mpep/subagent/spawn-policy.ts";
import { WITNESS_PROOF } from "../../mpep/subagent/windows-drop-history-witness.ts";

const windows = process.platform === "win32";

function fixture(t: TestContext, junction = false) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-first-round-"));
	const physical = path.join(root, "agent");
	const logical = junction ? path.join(root, "agent-link") : physical;
	fs.mkdirSync(physical);
	if (junction) fs.symlinkSync(physical, logical, "junction");
	const env = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = logical;
	t.after(() => {
		if (env === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = env;
		if (junction) fs.rmdirSync(logical);
		fs.rmSync(root, { recursive: true, force: true });
	});
	const cache = path.join(logical, "mpep-cache", "subagent");
	const dir = path.join(cache, "sessions", "main", "worker");
	const leaseDir = path.join(cache, "leases", "main", "worker");
	for (const target of [dir, leaseDir]) fs.mkdirSync(target, { recursive: true });
	const meta: InstanceMeta = {
		id: "worker", sessionId: "test-session", agent: "test", task: "previous run",
		status: "kept", createdAt: 1, updatedAt: 1,
	};
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta));
	return { dir, leaseDir, meta, cache };
}

function dispatchPool(commitDispatchMeta: (instance: Instance, meta: InstanceMeta) => void): InstancePool {
	return { assertOwned() {}, commitDispatchMeta } as unknown as InstancePool;
}

test("dispatch restores its staged old result only if old metadata still wins", (t) => {
	const { dir, meta } = fixture(t);
	const instance = { dir, meta } as Instance;
	const file = path.join(dir, "result.md");
	fs.writeFileSync(file, "previous result");
	const pool = dispatchPool(() => {
		assert.equal(fs.existsSync(file), false);
		assert.equal(fs.readFileSync(path.join(dir, ".dispatch", "result.md"), "utf8"), "previous result");
		assert.equal(observeDispatch(dir, meta).pending, true);
		throw new Error("metadata not published");
	});
	assert.throws(() => commitDispatch(pool, instance, { ...meta, status: "running" }), /metadata not published/);
	assert.equal(fs.readFileSync(file, "utf8"), "previous result");
	assert.equal(observeDispatch(dir, meta).pending, false);
});

test("a visible but unsealed dispatch cannot restore its predecessor's result", (t) => {
	const { dir, meta } = fixture(t);
	const instance = { dir, meta } as Instance;
	const file = path.join(dir, "result.md");
	fs.writeFileSync(file, "previous result");
	const pool = dispatchPool((_, next) => {
		fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(next));
		throw new Error("lost metadata barrier receipt");
	});
	assert.throws(() => commitDispatch(pool, instance, { ...meta, status: "running" }), /lost metadata barrier receipt/);
	assert.equal(fs.existsSync(file), false);
	assert.equal(fs.existsSync(path.join(dir, ".dispatch", "result.md")), true);
	assert.throws(() => recoverDispatch(dir, meta), /Cannot confirm the metadata/);
	assert.deepEqual(recoverFailedDispatch(instance), readStoredMeta(dir)?.meta);
	assert.equal(fs.existsSync(file), false);
	assert.equal(fs.existsSync(path.join(dir, ".dispatch")), false);
});

test("empty keep confirmation survives another handoff and cannot authenticate a late file", (t) => {
	const { dir, meta } = fixture(t);
	const pending: PendingKeep = { meta, text: JSON.stringify(meta), historyPin: {} };
	assert.throws(() => assertCompletedKeepSource(dir, pending, path.join(dir, "unknown.jsonl")), /cannot authenticate/);
	handOffKeep(dir, pending);
	acknowledgeKeepHandoff(dir, pending);
	const cold = recoverKeepHandoff(dir, meta)!;
	assert.equal(cold.confirmOnly, true);
	assert.equal(cold.freezeEmpty, true);
	const late = path.join(dir, "late.jsonl");
	fs.writeFileSync(late, "late arrival");
	handOffKeep(dir, cold, true);
	assert.equal(fs.existsSync(path.join(dir, ".keep-handoff.json")), false);
	const transferred = recoverKeepHandoff(dir, meta)!;
	assert.equal(transferred.confirmOnly, true);
	assert.throws(() => assertCompletedKeepSource(dir, transferred, late), /cannot authenticate/);
	assert.equal(fs.readFileSync(late, "utf8"), "late arrival");
});

function reader(file: string, id: string): NonNullable<KeptHistoryPin["held"]> {
	const fd = fs.openSync(file, "r");
	return { fd, selection: {
		file, identity: fs.fstatSync(fd, { bigint: true }), header: { id }, limit: 4096, requiresExtendedDiscovery: false,
	} };
}

test("a late POSIX pin with a confirmed name change hands off a nonempty drop-only binding", { skip: windows }, (t) => {
	const { dir, meta } = fixture(t);
	const pending: PendingKeep = { meta, text: JSON.stringify(meta), historyPin: {} };
	handOffKeep(dir, pending);
	const file = path.join(dir, "late.jsonl");
	fs.writeFileSync(file, "first file");
	const held = reader(file, meta.sessionId);
	try {
		pending.historyPin.held = held;
		fs.renameSync(file, path.join(dir, "parked.jsonl"));
		fs.writeFileSync(file, "replacement");
		assert.throws(() => handOffKeep(dir, pending), /Cannot verify/);
		handOffKeep(dir, pending, true);
		const cold = recoverKeepHandoff(dir, meta)!;
		assert.match(cold.proof ?? "", /^[a-f0-9]{64}$/);
		assert.equal(cold.historyUnavailable, true);
		assert.equal(cold.confirmOnly, false);
		assert.throws(() => restoreKeepReader(dir, cold), /only explicit drop/);
		assert.equal(fs.readFileSync(file, "utf8"), "replacement");
	} finally { fs.closeSync(held.fd!); }
});

test("an obstructed Windows proof before linking does not leave a keep cleanup obligation", { skip: !windows }, (t) => {
	const { dir, leaseDir, meta } = fixture(t);
	const proof = path.join(leaseDir, WITNESS_PROOF);
	fs.mkdirSync(proof);
	fs.writeFileSync(path.join(proof, "sentinel"), "foreign");
	const file = path.join(dir, "original.jsonl");
	fs.writeFileSync(file, "original");
	const held = reader(file, meta.sessionId);
	try {
		const pin = { held };
		assert.throws(() => detachDropHistoryWitness(pin, leaseDir));
		assert.equal(hasDropHistoryAlias(pin), false);
		assert.equal(fs.readFileSync(path.join(proof, "sentinel"), "utf8"), "foreign");
		assert.equal(fs.fstatSync(held.fd!).isFile(), true);
	} finally { fs.closeSync(held.fd!); }
});

test("physical drop recovery and logical cleanup waiters share one active lease", { skip: !windows }, async (t) => {
	const { cache, leaseDir } = fixture(t, true);
	const physical = fs.realpathSync.native(leaseDir);
	assert.notEqual(leaseDir, physical);
	const nested = path.join(cache, "leases", "main", ".private", "nested");
	fs.mkdirSync(nested, { recursive: true });
	const underJunction = path.join(cache, "leases", "main", "alias");
	fs.symlinkSync(nested, underJunction, "junction");
	t.after(() => { if (fs.existsSync(underJunction)) fs.rmdirSync(underJunction); });
	syncCacheDirectories(underJunction);
	syncCacheDirectories(fs.realpathSync.native(underJunction));
	syncCacheDirectories(path.join(physical, "disappeared"), true);
	let finish!: () => void;
	const work = new Promise<void>(resolve => { finish = resolve; });
	const cleanup = cleanWithTemporaryDropLease("test-main", physical, () => work, leaseDir);
	try {
		assert.equal(hasTemporaryLeaseCleanup(leaseDir), true);
		await cleanWithTemporaryDropLease("test-main", physical, () => assert.fail("second election"), leaseDir);
		const waiting = pendingTemporaryLeaseCleanup(leaseDir, "worker", performance.now() + 5000);
		assert.ok(waiting);
		finish();
		await waiting;
	} finally {
		finish();
		await cleanup;
	}
	assert.equal(hasTemporaryLeaseCleanup(leaseDir), false);
});

test("drop removes a case-variant payload without confusing it with the anchor", async (t) => {
	const { dir, leaseDir } = fixture(t);
	const alternate = path.join(dir, ".DROP-ANCHOR");
	const anchor = path.join(dir, ".drop-anchor");
	if (windows) {
		// The directory must be empty to enable this flag on some Windows builds.
		fs.unlinkSync(path.join(dir, META_FILE));
		try { execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", dir, "enable"], { stdio: "pipe", windowsHide: true }); }
		catch { /* Verify the effective behavior below regardless of fsutil. */ }
	}
	fs.writeFileSync(alternate, "payload");
	const storage = new DropStorage();
	try {
		if (windows && fs.existsSync(anchor)) {
			// Some volumes or runners cannot open these names independently.
			// The other spelling is not an anchor and must never be consumed.
			await assert.rejects(prepareDrop(dir, leaseDir, storage), /Noncanonical subagent drop anchor/);
			assert.equal(fs.readFileSync(alternate, "utf8"), "payload");
			t.diagnostic("Case-sensitive lookups unavailable; verified the case-insensitive refusal path before normal drop.");
			fs.unlinkSync(alternate);
		}
		const drop = await prepareDrop(dir, leaseDir, storage);
		retireDrop(dir, drop, leaseDir);
		await finishDrop(dir, drop, leaseDir, storage);
		assert.equal(fs.existsSync(dir), false);
		assert.equal(fs.existsSync(drop.retired), false);
		assert.equal(fs.readdirSync(leaseDir).length, 0);
	} finally { await storage.close(); }
});
