import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { RpcSubprocess } from "../../mpep/subagent/client.ts";
import { commitDispatch } from "../../mpep/subagent/dispatch.ts";
import { KEPT_READ_FILE, META_FILE } from "../../mpep/subagent/mailbox-meta.ts";
import { emptyUsage, InstancePool, type Instance, type InstanceMeta } from "../../mpep/subagent/pool.ts";
import { onRetiredLeaseRelease, recoveryMailbox } from "../../mpep/subagent/retired-pools.ts";
import { mainSessionKey } from "../../mpep/subagent/paths.ts";
import { writeStartupPrompt } from "../../mpep/subagent/startup-artifacts.ts";

function fixture(t: TestContext) {
	const root = fs.mkdtempSync(path.join(tmpdir(), "mpep-subagent-pool-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	const key = mainSessionKey(undefined, root, randomUUID());
	const pools: InstancePool[] = [];
	const track = <T extends InstancePool>(pool: T): T => {
		pools.push(pool);
		return pool;
	};
	t.after(async () => {
		for (const pool of pools) {
			pool.retire();
			await pool.reapInBackground();
		}
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		fs.rmSync(root, { recursive: true, force: true });
	});
	const add = (pool: InstancePool, id: string, meta?: Partial<InstanceMeta>): Instance => {
		const instance: Instance = {
			meta: { id, agent: "test", cwd: root, sessionId: randomUUID(), task: "", status: "recovered", createdAt: 1, updatedAt: 1, ...meta },
			dir: pool.directoryFor(id), displayItems: [], finalOutput: "", usage: emptyUsage(),
		};
		pool.add(instance);
		return instance;
	};
	return { key, track, add };
}

function writer(pool: InstancePool, instance: Instance, wait?: Promise<void>): RpcSubprocess {
	let alive = true;
	const client = {
		get alive() { return alive; },
		observeSpawn() {},
		revokeStartup() {},
		hasConfirmedExit() { return !alive; },
		async stopAndConfirm() { await wait; alive = false; },
	} as unknown as RpcSubprocess;
	pool.attachClient(instance, client);
	return client;
}

function historyFile(instance: Instance, timestamp = "2026-11-24T00-00-00") {
	return path.join(instance.dir, `${timestamp}_${instance.meta.sessionId}.jsonl`);
}

function writeHistory(instance: Instance, file = historyFile(instance)): void {
	fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: instance.meta.sessionId, version: 3, timestamp: "2026-11-24T00:00:00.000Z", cwd: instance.meta.cwd })}\n`);
}

test("sweep fixes eligible dispatches before waiting for its first writer to stop", async t => {
	const { key, track, add } = fixture(t);
	const pool = track(new InstancePool(key));
	const first = add(pool, "first", { status: "awaiting_decision" });
	const readLater = add(pool, "later", { status: "awaiting_decision", unread: true });
	const newRun = add(pool, "new-run", { status: "awaiting_decision" });
	const stopped = Promise.withResolvers<void>();
	writer(pool, first, stopped.promise);
	const sweeping = pool.sweepUndecided();
	try {
		pool.markRead(readLater);
		pool.saveMeta(newRun, { ...newRun.meta, dispatchId: randomUUID(), runStartedAt: 2 });
	} finally { stopped.resolve(); }
	assert.deepEqual(await sweeping, ["first"]);
	assert.deepEqual(pool.list().map(instance => instance.meta.id), ["later", "new-run"]);
});

test("warm continuation authenticates the actual writer file and a successful empty receipt stays empty", t => {
	const { key, track, add } = fixture(t);
	const pool = track(new InstancePool(key));
	const empty = add(pool, "empty");
	writer(pool, empty);
	const emptyFile = historyFile(empty);
	assert.equal(pool.keep(empty), "none");
	assert.equal(pool.keep(empty), "none");
	pool.assertWarmResumeSource(empty, emptyFile);
	assert.throws(() => pool.assertResumeSource(empty, emptyFile), /prior keep/);
	writeHistory(empty, emptyFile);
	assert.throws(() => pool.assertWarmResumeSource(empty, emptyFile), /empty keep receipt/);
	assert.throws(() => pool.keep(empty), /cannot prove this history/);

	const saved = add(pool, "saved");
	writer(pool, saved);
	const file = historyFile(saved);
	writeHistory(saved, file);
	assert.equal(pool.keep(saved), "resumable");
	pool.assertWarmResumeSource(saved, file);
	assert.throws(() => pool.assertWarmResumeSource(saved, historyFile(saved, "other")), /history/i);
	fs.renameSync(file, `${file}.old`);
	writeHistory(saved, file);
	assert.throws(() => pool.assertWarmResumeSource(saved, file), /history/i);
});

test("overlapping keep and read witnesses require keep first, then check, or explicit abandonment", async t => {
	const { key, track, add } = fixture(t);
	const first = track(new InstancePool(key));
	for (const id of ["ack", "discard"]) {
		const instance = add(first, id, { status: "awaiting_decision", unread: true });
		writeHistory(instance);
		first.keep(instance);
		const receipt = JSON.parse(fs.readFileSync(path.join(instance.dir, ".keep-confirm.json"), "utf8"));
		fs.writeFileSync(path.join(instance.dir, ".keep-handoff.json"), JSON.stringify({ ...receipt, phase: "pending" }));
		fs.writeFileSync(path.join(instance.dir, META_FILE), JSON.stringify({ ...instance.meta, unread: false, readMailbox: recoveryMailbox(instance.meta) }));
		fs.writeFileSync(path.join(instance.dir, KEPT_READ_FILE), JSON.stringify({
			version: 1, sessionId: instance.meta.sessionId, mailbox: recoveryMailbox(instance.meta),
		}));
	}
	first.retire();
	await first.reapInBackground();
	const next = track(new InstancePool(key));
	next.recoverFromDisk();
	const ack = next.get("ack")!;
	assert.equal(ack.meta.unread, true);
	assert.throws(() => next.markRead(ack), /Keep for .* unresolved/);
	assert.equal(next.keep(ack), "resumable");
	assert.equal(ack.meta.unread, true);
	assert.ok(fs.existsSync(path.join(ack.dir, KEPT_READ_FILE)));
	next.markRead(ack);
	assert.equal(ack.meta.unread, false);
	assert.equal(fs.existsSync(path.join(ack.dir, KEPT_READ_FILE)), false);
	assert.equal(await next.dropExplicitly("discard"), true);
	assert.equal(next.get("discard"), undefined);
});

test("rollback deletes only a fresh, exact, undispatched instance without history or writer", async t => {
	const { key, track, add } = fixture(t);
	const pool = track(new InstancePool(key));
	const fresh = add(pool, "fresh");
	writeStartupPrompt(fresh, path.join(fresh.dir, "prompt.md"), "startup artifact");
	fresh.starting = true; // The startup catch still owns its reservation.
	assert.equal(await pool.rollbackUnstarted(fresh), true);
	const replacement = add(pool, "fresh");
	assert.equal(await pool.rollbackUnstarted(fresh), false);
	assert.equal(pool.get("fresh"), replacement);
	writeHistory(replacement);
	assert.equal(await pool.rollbackUnstarted(replacement), false);
	const active = add(pool, "active");
	writer(pool, active);
	assert.equal(await pool.rollbackUnstarted(active), false);
});

test("no-body recovered mailboxes get handoff and late discovery reminders, unless checked", async t => {
	const { key, track, add } = fixture(t);
	const before = track(new InstancePool(key));
	const handed = add(before, "handoff", { unread: false });
	const checked = add(before, "checked", { unread: false });
	before.markRead(checked);
	const after = track(new InstancePool(key, instance => seen.add(instance.meta.id)));
	const seen = new Set<string>();
	const release = Promise.withResolvers<void>();
	const stop = onRetiredLeaseRelease(key, event => {
		if (event.instanceId !== handed.meta.id) return "unrelated";
		try {
			assert.equal(after.recoverReleasedInstance(event).state, "owned");
			release.resolve();
		} catch (error) { release.reject(error); }
		return "done";
	});
	t.after(stop);
	before.retire();
	await before.reapInBackground();
	await release.promise;
	assert.ok(seen.has("handoff"));
	assert.equal(after.get("handoff")?.meta.unread, false);
	// A separate lease release without a handoff can first be seen during list discovery.
	const lateOwner = track(new InstancePool(key));
	add(lateOwner, "late", { unread: false });
	lateOwner.retire();
	await lateOwner.reapInBackground();
	after.rescanFromDisk();
	assert.deepEqual([...seen].sort(), ["handoff", "late"]);
});

test("a failed dispatch with published new metadata never restores the old result", t => {
	const { key, track, add } = fixture(t);
	class InterruptedPool extends InstancePool {
		override commitDispatchMeta(instance: Instance, next: InstanceMeta): void {
			super.commitDispatchMeta(instance, next);
			throw new Error("Simulated lost commit receipt");
		}
	}
	const pool = track(new InterruptedPool(key));
	const instance = add(pool, "current", { status: "awaiting_decision", unread: true });
	const result = path.join(instance.dir, "result.md");
	fs.writeFileSync(result, "old body");
	assert.throws(() => commitDispatch(pool, instance, { ...instance.meta, status: "running", unread: false }), /lost commit receipt/);
	assert.equal(fs.existsSync(result), false);
	pool.assertOwned(instance);
	assert.equal(instance.meta.status, "recovered");
	assert.equal(fs.existsSync(result), false);
});
