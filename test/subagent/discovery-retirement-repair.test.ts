import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { DiscoveryRetry } from "../../mpep/subagent/discovery-retry.ts";
import { prepareDrop } from "../../mpep/subagent/drop-storage.ts";
import { DropStorage } from "../../mpep/subagent/durable-storage.ts";
import { claimInstanceLease } from "../../mpep/subagent/lease.ts";
import { META_FILE, type InstanceMeta } from "../../mpep/subagent/mailbox-meta.ts";
import { migrateLegacyMainSession } from "../../mpep/subagent/main-session-migration.ts";
import {
	instanceDir, instanceLeaseDir, legacyV2MainSessionKey, mainSessionDir, mainSessionIdentity, mainSessionStorageKey,
} from "../../mpep/subagent/paths.ts";
import { InstancePool } from "../../mpep/subagent/pool.ts";
import { adoptV1Retirements, onRetiredLeaseRelease, reportRetiredLeaseRelease, retirementBlockReason } from "../../mpep/subagent/retired-pools.ts";
import { compareWindowsLeaseBoot } from "../../mpep/subagent/windows-process-job.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function fixture(t: TestContext) {
	const { root, runner } = sandbox(t);
	const identity = mainSessionIdentity(path.join(root, "main.jsonl"), root, "main-session");
	const key = mainSessionStorageKey(identity);
	const old = legacyV2MainSessionKey(identity);
	const open = (binding = identity) => {
		const poolKey = mainSessionStorageKey(binding);
		const pool = new InstancePool(poolKey, undefined, DiscoveryRetry.forSession(poolKey), binding);
		t.after(async () => { pool.retire(); await pool.reapInBackground(); });
		return pool;
	};
	const write = (sessionKey: string, id: string, fields: Partial<InstanceMeta> = {}) => {
		const dir = instanceDir(sessionKey, id);
		const meta: InstanceMeta = {
			id, mainSession: identity, sessionId: `child-${id}`, agent: "test", task: "fixture",
			status: "kept", createdAt: 1, updatedAt: 1, ...fields,
		};
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta));
		return { dir, meta };
	};
	return { identity, key, old, open, write, runner };
}

function storageError(message: string) {
	return Object.assign(new Error(message), { code: "EIO" });
}

test("suffix uses a fresh identity-only enumeration and fails closed if it cannot list", t => {
	const { key, old, open, write } = fixture(t);
	const pool = open();
	write(key, "alpha-note");
	pool.recoverFromDisk();
	const late = write(key, "beta-note");
	assert.throws(() => pool.resolveSuffixDiscovery("note"), /Ambiguous.*alpha-note, beta-note/);
	assert.equal(fs.existsSync(instanceLeaseDir(key, "beta-note")), false);
	fs.rmSync(late.dir, { recursive: true });
	const legacy = write(old, "gamma-note");
	assert.throws(() => pool.resolveSuffixDiscovery("note"), /discovery is incomplete/);
	assert.equal(fs.existsSync(legacy.dir), true);
	assert.equal(fs.existsSync(instanceLeaseDir(old, "gamma-note")), false);
	fs.rmSync(legacy.dir, { recursive: true });

	const readdir = fs.readdirSync;
	const failure = t.mock.method(fs, "readdirSync", (dir: fs.PathLike, ...args: unknown[]) => {
		if (dir === mainSessionDir(key)) throw storageError("directory unavailable");
		return Reflect.apply(readdir, fs, [dir, ...args]);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => pool.resolveSuffixDiscovery("note"), /discovery is incomplete/);
	} finally { failure.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(pool.resolveSuffixDiscovery("note")?.meta.id, "alpha-note");
});

test("legacy exact spellings survive failed and invalid reads until proven absent", async t => {
	const { key, old, open, write } = fixture(t);
	const pool = open();
	const exact = write(old, "note");
	write(key, "alpha-note");
	const claim = claimInstanceLease(instanceLeaseDir(old, "note"));
	assert.ok("lease" in claim);
	try { pool.recoverFromDisk(); }
	finally { claim.lease.release(); }
	assert.equal(pool.legacyListStatus().blocked[0]?.id, "note");
	const meta = path.join(exact.dir, META_FILE);
	const read = fs.readFileSync;
	const fault = t.mock.method(fs, "readFileSync", (file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
		if (file === meta) throw storageError("legacy metadata unavailable");
		return Reflect.apply(read, fs, [file, ...args]);
	});
	syncBuiltinESMExports();
	try { pool.rescanFromDisk(); }
	finally { fault.mock.restore(); syncBuiltinESMExports(); }
	fs.writeFileSync(meta, "not-yet-valid");
	pool.retire();
	await pool.reapInBackground();
	const reloaded = open();
	reloaded.recoverFromDisk();
	assert.throws(() => reloaded.retryExactDiscovery("note"), /exact subagent instance "note" is unavailable/);
	assert.throws(() => reloaded.resolveSuffixDiscovery("note"), /exact subagent instance "note" is unavailable/);
	fs.rmSync(exact.dir, { recursive: true });
	assert.equal(reloaded.retryExactDiscovery("note"), undefined);
	assert.equal(reloaded.resolveSuffixDiscovery("note")?.meta.id, "alpha-note");
});

test("migration does not rename unless the old election's addressing prefix is durable", t => {
	const { identity, key, old, write } = fixture(t);
	const { dir } = write(old, "note");
	const to = instanceDir(key, "note");
	const root = instanceLeaseDir(old, "note");
	const oldBoundary = path.join(root, "0", "owner.json");
	const rollingFloor = path.join(root, ".rolling", ".floor");
	const open = fs.openSync;
	let obstructed = oldBoundary;
	let checks = 0;
	const fault = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		if (args[0] === obstructed && args[1] === (process.platform === "win32" ? "r+" : "r")) {
			checks++;
			throw storageError("lease prefix barrier interrupted");
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		for (const entry of [oldBoundary, rollingFloor]) {
			obstructed = entry;
			assert.equal(migrateLegacyMainSession(identity, "note")[0]?.state, "unavailable");
			assert.equal(fs.existsSync(dir), true);
			assert.equal(fs.existsSync(to), false);
		}
		assert.equal(checks, 2);
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(migrateLegacyMainSession(identity, "note")[0]?.state, "migrated");
	const fence = claimInstanceLease(root);
	assert.ok("foreignOwner" in fence);
	assert.equal(fence.foreignOwner.migrationTarget, key);
});

test("an interrupted prepared v2 drop rolls back only its own witnesses, then migrates the live mailbox", async t => {
	const { identity, key, old, write } = fixture(t);
	const { dir } = write(old, "note");
	fs.writeFileSync(path.join(dir, "result.md"), "preserve live result");
	const leaseDir = instanceLeaseDir(old, "note");
	const claim = claimInstanceLease(leaseDir);
	assert.ok("lease" in claim);
	const storage = new DropStorage();
	let proof!: string;
	try {
		const drop = await prepareDrop(dir, leaseDir, storage);
		proof = path.join(leaseDir, `.drop-proof-${drop.nonce}`);
		assert.equal(migrateLegacyMainSession(identity, "note")[0]?.state, "busy");
		assert.equal(fs.existsSync(proof), true);
	} finally { await storage.close(); claim.lease.release(); }

	const marker = path.join(dir, ".drop-anchor");
	const unlink = fs.unlinkSync;
	const fault = t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
		if (args[0] === marker) throw storageError("marker unlink interrupted");
		return unlink(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(migrateLegacyMainSession(identity, "note")[0]?.state, "unavailable");
		assert.equal(fs.existsSync(proof), false);
		assert.equal(fs.existsSync(marker), true);
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(migrateLegacyMainSession(identity, "note")[0]?.state, "migrated");
	const dest = instanceDir(key, "note");
	assert.equal(fs.existsSync(path.join(dest, ".drop-anchor")), false);
	assert.equal(fs.readFileSync(path.join(dest, "result.md"), "utf8"), "preserve live result");
});

test("Windows leases for another installation stay foreign even when the hostname matches", { skip: process.platform !== "win32" }, t => {
	const { key } = fixture(t);
	const probeKey = Symbol.for("mpep.subagent.windows-boot-probe.v1");
	const priorProbe = Object.getOwnPropertyDescriptor(globalThis, probeKey);
	const boot = `win-system-v1:${"a".repeat(64)}:123456789123456`;
	const foreign = `win-system-v1:${"b".repeat(64)}:123456789123455`;
	Reflect.set(globalThis, probeKey, { bootId: boot, retryAt: 0 });
	t.after(() => {
		if (priorProbe) Object.defineProperty(globalThis, probeKey, priorProbe);
		else Reflect.deleteProperty(globalThis, probeKey);
	});
	assert.equal(compareWindowsLeaseBoot(boot), "same-boot");
	assert.equal(compareWindowsLeaseBoot(boot.slice(0, -1) + "5"), "prior-boot");
	assert.equal(compareWindowsLeaseBoot(`${boot}\n`), "unknown");
	assert.equal(compareWindowsLeaseBoot(foreign), "foreign");
	const dir = instanceLeaseDir(key, "note");
	const lease = claimInstanceLease(dir);
	assert.ok("lease" in lease);
	const file = path.join(dir, ".rolling", "0", "owner.json");
	const owner = JSON.parse(fs.readFileSync(file, "utf8"));
	const saved = JSON.stringify({ ...owner, host: hostname(), pid: 4242, windowsBootId: foreign });
	fs.writeFileSync(file, saved);
	const probe = t.mock.method(process, "kill", () => { throw Object.assign(new Error("no such process"), { code: "ESRCH" }); });
	assert.ok("foreignOwner" in claimInstanceLease(dir));
	assert.equal(probe.mock.callCount(), 0);
	assert.equal(fs.readFileSync(file, "utf8"), saved);
	assert.equal(fs.existsSync(path.join(dir, ".rolling", "1")), false);
});

test("an unrelated v2 observer does not consume a release before the matching runner binds", async t => {
	const { identity, key, old, open, write } = fixture(t);
	const other = open({ ...identity, sessionId: "different-main-id" });
	assert.equal(legacyV2MainSessionKey(other.mainSession!), old);
	const { dir, meta } = write(old, "note", { status: "recovered", unread: true });
	let unrelated = 0;
	const stopWrong = onRetiredLeaseRelease(old, release => {
		const result = other.recoverReleasedInstance(release);
		assert.equal(result.state, "unrelated");
		unrelated++;
		return "unrelated";
	});
	t.after(stopWrong);
	reportRetiredLeaseRelease(old, meta);
	await Promise.resolve();
	assert.equal(unrelated, 1);
	assert.equal(fs.existsSync(dir), true);
	assert.equal(fs.existsSync(instanceLeaseDir(old, meta.id)), false);

	const matching = open();
	let handled = 0;
	const stopRight = onRetiredLeaseRelease(old, release => {
		const result = matching.recoverReleasedInstance(release);
		assert.equal(result.state, "owned");
		handled++;
		return "done";
	});
	t.after(stopRight);
	await Promise.resolve();
	assert.equal(handled, 1);
	assert.equal(fs.existsSync(instanceDir(key, meta.id)), true);
});

const v1Slot = Symbol.for("mpep.subagent.retirement-queue.v1");
function useV1Queue(t: TestContext) {
	const prior = Object.getOwnPropertyDescriptor(globalThis, v1Slot);
	const legacy = { pending: new Set<object>(), exiting: false, add(_pool: object) { assert.fail("old add still active"); } };
	Reflect.set(globalThis, v1Slot, legacy);
	t.after(() => {
		if (prior) Object.defineProperty(globalThis, v1Slot, prior);
		else Reflect.deleteProperty(globalThis, v1Slot);
	});
	return legacy;
}

test("v1 retirements added after takeover forward to the modern adapter", t => {
	const legacy = useV1Queue(t);
	const directPool = () => ({
		sessionKey: "fixture", leases: new Map(), guardedClients: new Map(), finalizingExit: false,
		persistMeta() { assert.fail("no lease to persist"); }, release() { assert.fail("no lease to release"); },
	});
	const first = directPool();
	legacy.pending.add(first);
	adoptV1Retirements();
	assert.equal(first.finalizingExit, true);
	assert.equal(legacy.pending.size, 0);
	const late = directPool();
	legacy.add(late);
	assert.equal(late.finalizingExit, true);
});

test("an unknown in-flight historical retirement blocks tools and startup UI until Pi exits", async t => {
	const { runner } = fixture(t);
	const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
	const previous = Object.getOwnPropertyDescriptor(globalThis, slot);
	let touched = 0;
	const unknown = Object.freeze({
		reapBeforeExit() { touched++; },
		async reapInBackground() { touched++; return true; },
	});
	const historical = { pending: new Map([[unknown, undefined]]), listeners: new Map(), projected: new Map(), exiting: false };
	Reflect.set(globalThis, slot, historical);
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, slot, previous);
		else Reflect.deleteProperty(globalThis, slot);
	});
	const warning = t.mock.method(process, "emitWarning", () => undefined);
	const first = runner();
	const notifications: [string, string][] = [];
	Object.assign(first.context, { hasUI: true, ui: { notify: (text: string, level: string) => notifications.push([text, level]) } });
	await first.emit("session_start");
	assert.equal(historical.pending.size, 0);
	assert.equal(warning.mock.callCount(), 1);
	assert.deepEqual(notifications, [[retirementBlockReason(), "error"]]);
	await assert.rejects(first.call("subagent_list", {}), /Completely exit and restart Pi/);
	await first.shutdown();
	const reloaded = runner();
	await reloaded.emit("session_start");
	await assert.rejects(reloaded.call("subagent_check", { instance: "note" }), /switching sessions will not reset/);
	assert.equal(touched, 0);
});
