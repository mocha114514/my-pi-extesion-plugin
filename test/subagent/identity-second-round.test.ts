import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { finishDrop, prepareDrop, retireDrop } from "../../mpep/subagent/drop-storage.ts";
import { DropStorage } from "../../mpep/subagent/durable-storage.ts";
import { claimInstanceLease } from "../../mpep/subagent/lease.ts";
import { META_FILE, type InstanceMeta } from "../../mpep/subagent/mailbox-meta.ts";
import { migrateLegacyMainSession } from "../../mpep/subagent/main-session-migration.ts";
import {
	instanceDir, instanceLeaseDir, legacySessionIdDirectory, legacyV2MainSessionKey, mainSessionDir,
	mainSessionIdentity, mainSessionStorageKey,
} from "../../mpep/subagent/paths.ts";
import { emptyUsage, InstancePool } from "../../mpep/subagent/pool.ts";
import { sandbox } from "./helpers/lifecycle-runner.ts";

function mailbox(dir: string, id: string, mainSession?: InstanceMeta["mainSession"], body = `body for ${id}`): void {
	const meta: InstanceMeta = {
		id, mainSession, sessionId: "child-session", agent: "test", task: "private legacy task",
		status: "kept", createdAt: 1, updatedAt: 1,
	};
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, META_FILE), JSON.stringify(meta));
	fs.writeFileSync(path.join(dir, "result.md"), body);
}

function diskFixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-subagent-identity-recovery-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const identity = mainSessionIdentity("main.jsonl", root, "main-session");
	const oldKey = legacyV2MainSessionKey(identity);
	const newKey = mainSessionStorageKey(identity);
	const pool = new InstancePool(newKey, undefined, undefined, identity);
	t.after(async () => {
		try {
			pool.retire();
			await pool.reapInBackground();
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
	return { identity, oldKey, newKey, pool };
}

test("a newly published v3 exact ID takes precedence over an already listed suffix", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	const identity = mainSessionIdentity(undefined, root, r.id);
	const key = mainSessionStorageKey(identity);
	mailbox(instanceDir(key, "agent-report"), "agent-report", identity, "listed suffix");
	await r.call("subagent_list", {});
	mailbox(instanceDir(key, "report"), "report", identity, "new exact mailbox");
	mailbox(instanceDir(legacyV2MainSessionKey(identity), "report"), "report", identity, "old exact mailbox");

	const readDirectory = fs.readdirSync;
	let listCalls = 0;
	const probe = t.mock.method(fs, "readdirSync", (...args: Parameters<typeof fs.readdirSync>) => {
		if (args[0] === mainSessionDir(key)) listCalls++;
		return Reflect.apply(readDirectory, fs, args);
	});
	syncBuiltinESMExports();
	try {
		const checked = await r.call("subagent_check", { instance: "report" });
		assert.equal(checked.details.instanceId, "report");
		assert.match(checked.content[0].text, /new exact mailbox/);
		assert.doesNotMatch(checked.content[0].text, /listed suffix|old exact mailbox/);
		assert.equal(listCalls, 0);
	} finally { probe.mock.restore(); syncBuiltinESMExports(); }
});

test("verified legacy exact IDs block suffix fallback; retry imports them only after release", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	const identity = mainSessionIdentity(undefined, root, r.id);
	const oldKey = legacyV2MainSessionKey(identity);
	const key = mainSessionStorageKey(identity);
	mailbox(instanceDir(key, "agent-busy"), "agent-busy", identity);
	mailbox(instanceDir(key, "agent-unknown"), "agent-unknown", identity);
	mailbox(instanceDir(oldKey, "busy"), "busy", identity, "legacy busy body");
	mailbox(instanceDir(oldKey, "unknown"), "unknown", { ...identity, sessionId: "different-main" }, "unproven secret");
	const live = claimInstanceLease(instanceLeaseDir(oldKey, "busy"));
	assert.ok("lease" in live);
	try {
		const text: string = (await r.call("subagent_list", {})).content[0].text;
		assert.match(text, /^  busy \[busy\]$/m);
		assert.match(text, /legacy storage could not be verified and was not imported/);
		assert.doesNotMatch(text, /^  unknown\s|legacy busy body|unproven secret/m);
		await assert.rejects(r.call("subagent_check", { instance: "busy" }), /verified legacy subagent instance "busy" is busy/);
		const checked = await r.call("subagent_check", { instance: "unknown" });
		assert.equal(checked.details.instanceId, "agent-unknown");
		assert.doesNotMatch(checked.content[0].text, /unproven secret/);
		assert.equal(fs.existsSync(instanceLeaseDir(oldKey, "unknown")), false);
	} finally { live.lease.release(); }
	const checked = await r.call("subagent_check", { instance: "busy" });
	assert.equal(checked.details.instanceId, "busy");
	assert.match(checked.content[0].text, /legacy busy body/);
	assert.equal(fs.existsSync(instanceDir(oldKey, "busy")), false);
});

test("a canonical pre-v2 path locates a mixed-case raw ID without authorizing its aliases", async t => {
	const { root, runner } = sandbox(t);
	const r = runner();
	const identity = mainSessionIdentity(undefined, root, r.id);
	const key = mainSessionStorageKey(identity);
	const old = path.join(legacySessionIdDirectory(identity)!, "agent-task");
	mailbox(old, "Agent-Task", identity, "unfenced history");
	mailbox(instanceDir(key, "other-agent-task"), "other-agent-task", identity);
	await assert.rejects(r.call("subagent_check", { instance: "Agent-Task" }), /"Agent-Task" is unfenced/);
	const text: string = (await r.call("subagent_list", {})).content[0].text;
	assert.match(text, /^  Agent-Task \[unfenced\]$/m);
	assert.doesNotMatch(text, /unfenced history/);
	assert.equal((await r.call("subagent_check", { instance: "agent-task" })).details.instanceId, "other-agent-task");
	assert.equal(fs.existsSync(old), true);
	assert.equal(fs.existsSync(instanceDir(key, "Agent-Task")), false);
	assert.equal(fs.existsSync(instanceLeaseDir(key, "Agent-Task")), false);
});

test("creation reserves a verified legacy slot but does not claim an unproven candidate", t => {
	const { identity, oldKey, newKey, pool } = diskFixture(t);
	const add = (id: string) => pool.add({
		meta: { id, sessionId: "new-child", agent: "test", task: "", status: "recovered", createdAt: 1, updatedAt: 1 },
		dir: instanceDir(newKey, id), displayItems: [], usage: emptyUsage(), finalOutput: "",
	});
	// Publish after enumeration, with neither the canonical nor requested on-disk spelling.
	pool.recoverFromDisk();
	const known = path.join(legacySessionIdDirectory(identity)!, "Agent-Known");
	mailbox(known, "Agent-Known", identity);
	assert.throws(() => add("agent-known"), /verified legacy mailbox slot is conflict/);
	assert.equal(fs.existsSync(instanceLeaseDir(newKey, "agent-known")), false);

	const unproven = instanceDir(oldKey, "agent-new");
	mailbox(unproven, "agent-new");
	add("agent-new");
	assert.deepEqual(pool.get("agent-new")?.meta.mainSession, identity);
	assert.equal(fs.existsSync(unproven), true);
	assert.equal(fs.existsSync(instanceLeaseDir(oldKey, "agent-new")), false);
});

test("an interrupted v2 rename is sealed before a v3 exact lookup can read its result", t => {
	const { identity, oldKey, newKey, pool } = diskFixture(t);
	const id = "recover-move";
	const from = instanceDir(oldKey, id);
	const to = instanceDir(newKey, id);
	mailbox(from, id, identity);
	const rename = fs.renameSync;
	let moved = false;
	const fault = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
		rename(...args);
		if (args[0] === path.toNamespacedPath(from) && args[1] === path.toNamespacedPath(to)) {
			moved = true;
			throw Object.assign(new Error("migration rename reply interrupted"), { code: "EIO" });
		}
	});
	syncBuiltinESMExports();
	try {
		assert.equal(migrateLegacyMainSession(identity, id)[0].state, "unavailable");
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(moved, true);
	assert.equal(fs.existsSync(from), false);
	assert.equal(fs.existsSync(to), true);
	// Empty old session folders may be removed by the previous layout's reaper.
	fs.rmdirSync(path.dirname(from));
	const pending = claimInstanceLease(instanceLeaseDir(newKey, id));
	assert.ok("lease" in pending);
	try {
		assert.throws(() => pool.retryExactDiscovery(id), /exact subagent instance .* unavailable/);
		assert.equal(pool.get(id), undefined);
		assert.deepEqual(pool.legacyListStatus().blocked.map(row => [row.id, row.state]), [[id, "busy"]]);
	} finally { pending.lease.release(); }

	const open = fs.openSync;
	const barrier = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		if (args[0] === path.join(to, META_FILE) && args[1] === (process.platform === "win32" ? "r+" : "r")) {
			throw Object.assign(new Error("destination metadata barrier interrupted"), { code: "EIO" });
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.throws(() => pool.retryExactDiscovery(id), /Cannot read subagent mailbox .* retry|exact subagent instance .* unavailable/);
		assert.deepEqual(pool.legacyListStatus().blocked.map(row => [row.id, row.state]), [[id, "unavailable"]]);
	} finally { barrier.mock.restore(); syncBuiltinESMExports(); }
	assert.equal(pool.retryExactDiscovery(id)?.finalOutput, `body for ${id}`);
	assert.deepEqual(pool.legacyListStatus().blocked, []);
	assert.deepEqual(migrateLegacyMainSession(identity, id), []);
	const fenced = claimInstanceLease(instanceLeaseDir(oldKey, id));
	assert.ok("foreignOwner" in fenced);
	assert.equal(fenced.foreignOwner.migrationTarget, newKey);
});

test("a Darwin migration flushes the sealed old owner file before moving the payload", { skip: process.platform !== "darwin" }, t => {
	const { identity, oldKey, newKey } = diskFixture(t);
	const id = "darwin-fence";
	const from = instanceDir(oldKey, id);
	const to = instanceDir(newKey, id);
	const oldRolling = path.join(instanceLeaseDir(oldKey, id), ".rolling") + path.sep;
	mailbox(from, id, identity);
	const open = fs.openSync;
	let oldFenceBarriers = 0;
	const fault = t.mock.method(fs, "openSync", (...args: Parameters<typeof fs.openSync>) => {
		if (typeof args[0] === "string" && args[0].startsWith(oldRolling) && args[0].endsWith(`${path.sep}owner.json`) && args[1] === "r+") {
			if (++oldFenceBarriers === 1) throw Object.assign(new Error("old lease volume flush interrupted"), { code: "EIO" });
		}
		return open(...args);
	});
	syncBuiltinESMExports();
	try {
		assert.equal(migrateLegacyMainSession(identity, id)[0].state, "unavailable");
		assert.equal(fs.existsSync(from), true);
		assert.equal(fs.existsSync(to), false);
		assert.equal(migrateLegacyMainSession(identity, id)[0].state, "migrated");
		assert.equal(oldFenceBarriers, 2);
	} finally { fault.mock.restore(); syncBuiltinESMExports(); }
});

test("v2 recovery finishes committed tombstones and drained proofs under the old lease", async t => {
	const { identity, oldKey, newKey, pool } = diskFixture(t);
	const storage = new DropStorage();
	const leases: { release(): void }[] = [];
	async function retire(id: string) {
		const dir = instanceDir(oldKey, id);
		const leaseDir = instanceLeaseDir(oldKey, id);
		mailbox(dir, id, identity);
		const claim = claimInstanceLease(leaseDir);
		assert.ok("lease" in claim);
		leases.push(claim.lease);
		const drop = await prepareDrop(dir, leaseDir, storage);
		retireDrop(dir, drop, leaseDir);
		return { dir, leaseDir, lease: claim.lease, drop, drained: path.join(leaseDir, `.drop-proof-${drop.nonce}.drained`) };
	}
	try {
		const retired = await retire("retired");
		const orphan = await retire("orphan");
		const unbound = await retire("unbound");
		mailbox(unbound.dir, "unbound"); // A replacement with no main-session binding.
		const pathFloor = path.join(unbound.leaseDir, ".rolling", ".floor");
		const floor = fs.readFileSync(pathFloor, "utf8");

		const unlink = fs.unlinkSync;
		const fault = t.mock.method(fs, "unlinkSync", (...args: Parameters<typeof fs.unlinkSync>) => {
			if (args[0] === orphan.drained) throw Object.assign(new Error("proof unlink interrupted"), { code: "EIO" });
			return unlink(...args);
		});
		syncBuiltinESMExports();
		try {
			await assert.rejects(finishDrop(orphan.dir, orphan.drop, orphan.leaseDir, storage), /proof unlink interrupted/);
		} finally { fault.mock.restore(); syncBuiltinESMExports(); }
		assert.equal(fs.existsSync(orphan.drop.retired), false);
		assert.equal(fs.existsSync(orphan.drained), true);
		orphan.lease.release();
		unbound.lease.release();

		await pool["scanDrops"](mainSessionDir(newKey));
		assert.equal(fs.existsSync(retired.drop.retired), true, "the old writer still owns this lease");
		assert.equal(fs.existsSync(orphan.drained), false);
		retired.lease.release();
		await pool["scanDrops"](mainSessionDir(newKey));
		assert.equal(fs.existsSync(retired.drop.retired), false);
		assert.equal(fs.existsSync(unbound.drop.retired), true);
		assert.equal(fs.readFileSync(pathFloor, "utf8"), floor, "no election for the unbound live mailbox");
		assert.equal(fs.existsSync(path.join(unbound.dir, "owner.lock")), false);
		assert.equal(pool.list().length, 0);
	} finally {
		for (const lease of leases) { try { lease.release(); } catch { /* Already released. */ } }
		await storage.close();
	}
});
