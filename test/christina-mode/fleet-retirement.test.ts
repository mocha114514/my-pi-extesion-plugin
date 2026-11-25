import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTick, setTimeout as delay } from "node:timers/promises";
import { FleetSession } from "../../mpep/christina-mode/fleet-session.ts";
import { getSharedLifecycle, pendingForegroundStop, retireFleet, type ForegroundOwner } from "../../mpep/christina-mode/foreground-lifecycle.ts";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { workerDir } from "../../mpep/christina-mode/paths.ts";
import { TREE_INSTANCE_PROTOCOL } from "../../mpep/christina-mode/roster.ts";
import type { ChristinaWorkerHooks, ChristinaWorkerManager } from "../../mpep/christina-mode/worker/index.ts";

const foreground = (sessionId: string) => ({ sessionId, sessionManager: {} }) as ForegroundOwner;

function isolatedFleet(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "christina-fleet-notices-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
	const fleets: FleetSession[] = [];
	t.after(() => {
		for (const fleet of fleets.reverse()) {
			fleet.retire();
			fleet.store.close();
		}
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	});
	return {
		dir,
		open(key: string, binding: Parameters<typeof FleetSession.open>[4], options?: Partial<Parameters<typeof FleetSession.open>[3]>) {
			const fleet = FleetSession.open(key, false, dir, { cwd: dir, ...options }, binding);
			fleets.push(fleet);
			return fleet;
		},
	};
}

const fakeManager = (workerId: string, hooks: ChristinaWorkerHooks, stamped = true) => ({
	workerId, hooks,
	...(stamped ? { [TREE_INSTANCE_PROTOCOL]: true } : {}),
	startReady: async () => {}, hasLiveProcess: () => true,
	getSnapshot: () => ({ alive: true, status: "idle" }),
}) as unknown as ChristinaWorkerManager;

const idleBinding = { make() { throw new Error("not needed"); }, changed() {}, wake() {} };

test("a same-foreground key change waits for lease release without blocking an unrelated roster", async (t) => {
	const shared = getSharedLifecycle();
	const owner = foreground("same-foreground");
	const unrelated = foreground("unrelated");
	let release!: () => void;
	const stopped = new Promise<void>(resolve => { release = resolve; });
	const fleet = isolatedFleet(t).open("old-key", idleBinding);
	t.mock.method(fleet, "waitForRelease", () => stopped);
	try {
		await retireFleet(fleet, false, false, owner).disposal;
		assert.equal(pendingForegroundStop(unrelated, new Set(["new-key"])), undefined);
		const waiting = pendingForegroundStop(owner, new Set(["new-key"]));
		assert.ok(waiting);
		assert.ok(pendingForegroundStop(unrelated, new Set(["new-key", "old-key"])), "a known disk alias also fences migration");
		let released = false;
		void waiting.then(() => { released = true; });
		await nextTick();
		assert.equal(released, false);
		release();
		await waiting;
		assert.equal(shared.retiringFleets.has("old-key"), false);
		assert.equal(pendingForegroundStop(owner, new Set(["new-key"])), undefined);
	} finally { release(); }
});

test("fleet wake, retry, and cold recovery use one stable ID per notification", async (t) => {
	const fixture = isolatedFleet(t);
	let hooks!: ChristinaWorkerHooks;
	let block = "";
	const delivered: string[] = [];
	const reported: string[] = [];
	const binding = {
		make(id: string, captured: ChristinaWorkerHooks) { hooks = captured; return fakeManager(id, captured); },
		wake(message: string) { delivered.push(message); },
		reportUnreadError(message: string) { reported.push(message); },
		changed() {},
	};
	const fleet = fixture.open("unread-wakeup-routing", binding);
	assert.deepEqual(await fleet.restore(), []);
	fleet.commitBinding();
	const dir = fleet.store.archiveDirectory;
	const snapshot = join(dir, "christina-unread-events.json");
	const journal = join(dir, "christina-unread-pending.json");
	const renameSync = fs.renameSync;
	const written = () => JSON.parse(fs.readFileSync(snapshot, "utf8"));
	const pending = () => JSON.parse(fs.readFileSync(journal, "utf8")).events;
	const rename = t.mock.method(fs, "renameSync", (...args: Parameters<typeof fs.renameSync>) => {
		if (block && args[1] === block) throw new Error("injected publication failure");
		renameSync(...args);
	});
	syncBuiltinESMExports();
	try {
		hooks.onWakeup("before delivery");
		assert.equal(written()[0].message, "before delivery");
		block = journal;
		hooks.onWakeup("must survive initial journal write failure");
		assert.equal(written().length, 1);
		assert.equal(delivered.at(-1), "[Christina w1] must survive initial journal write failure");
		block = "";
		// Observe disk directly: listing through Fleet would itself retry.
		for (let i = 0; i < 20 && written().length < 2; i++) await delay(50);
		assert.equal(written().length, 2, "the background timer retried without another user action");

		block = snapshot;
		hooks.onWakeup("survives cold open");
		const stagedId = pending()[0].id;
		assert.equal(written().length, 2);
		fleet.detach();
		fleet.hold(["[Christina w1] display only"]);
		FleetSession.adopt(fleet);
		assert.equal(pending()[0].id, stagedId);
		fleet.retire();
		hooks.onWakeup("from retired manager");
		assert.ok(fleet.store.close());
		block = "";
		const successor = fixture.open(fleet.key, idleBinding);
		assert.deepEqual(written().map(({ message }: { message: string }) => message), [
			"before delivery", "must survive initial journal write failure", "survives cold open",
		]);
		assert.equal(successor.listUnreadPage("w1").events.find(event => event.message === "survives cold open")?.id, stagedId);
		FleetSession.adopt(successor);
		assert.equal(successor.listUnread("w1").length, 3);
		assert.ok(reported.some(detail => detail.includes("injected publication failure")));
	} finally {
		rename.mock.restore();
		syncBuiltinESMExports();
	}
});

test("mixed retained managers are reconciled even when the fleet already lists unread events", async (t) => {
	const fixture = isolatedFleet(t);
	const delivered: string[] = [];
	const binding = {
		make: (id: string, hooks: ChristinaWorkerHooks) => fakeManager(id, hooks),
		wake: (message: string) => delivered.push(message), changed() {},
	};
	const fleet = fixture.open("mixed-managers", binding);
	assert.deepEqual(await fleet.restore(), []);
	fleet.commitBinding();
	const old = (await fleet.roster.manage("create")).workerId!;
	const manager = fleet.roster.getWorker(old);
	const hooks = manager["hooks"];
	// A rollback can install a v1 factory on an already-modern fleet. Its
	// callback dispatches through the retained fleet's recordUnread method.
	Reflect.deleteProperty(manager, TREE_INSTANCE_PROTOCOL);
	hooks.onWakeup = message => {
		if (fleet["recordUnread"](old, manager, message)) delivered.push(`[Christina ${old}] ${message}`);
	};
	fleet.hold([`[Christina ${old}] display-only legacy string`]);
	FleetSession.adopt(fleet);
	const installed = hooks.onWakeup;
	FleetSession.adopt(fleet);
	fleet.bind(binding);
	fleet.commitBinding();
	assert.equal(hooks.onWakeup, installed, "the per-manager wrapper is installed only once");
	hooks.onWakeup("identical");
	hooks.onWakeup("identical");
	assert.deepEqual(fleet.listUnread(old).map(event => event.message), ["identical", "identical"]);
	assert.equal(new Set(fleet.listUnread(old).map(event => event.id)).size, 2);
	assert.deepEqual(delivered, [`[Christina ${old}] display-only legacy string`, `[Christina ${old}] identical`, `[Christina ${old}] identical`]);
	await assert.rejects(fleet.roster.useWorker(old, () => {}, "tree identity"), /previous christina runtime/i);
	assert.equal(await fleet.roster.useWorker("w1", current => current.workerId, "tree identity"), "w1");
});

test("adopting a pre-unread fleet imports its legacy buffer once without merging identical strings", async (t) => {
	const fixture = isolatedFleet(t);
	const delivered: string[] = [];
	const binding = {
		make: (id: string, hooks: ChristinaWorkerHooks) => fakeManager(id, hooks),
		wake: (notice: string) => delivered.push(notice), changed() {},
	};
	const fleet = fixture.open("old-string-buffer", binding);
	assert.deepEqual(await fleet.restore(), []);
	const buffer = ["[Christina w1] identical", "[Christina w1] identical"];
	fleet.hold(buffer);
	fleet.detach();
	// Only the fleet API is old; retain its real store, roster and display buffer.
	Reflect.deleteProperty(fleet, "unreadTakeover");
	Object.setPrototypeOf(fleet, { restore() {} });
	FleetSession.adopt(fleet);
	const imported = fleet.listUnread("w1");
	assert.deepEqual(imported.map(event => event.message), ["identical", "identical"]);
	assert.notEqual(imported[0].id, imported[1].id);
	fleet.consumeUnread("w1", [imported[0].id]);
	FleetSession.adopt(fleet);
	fleet.bind(binding);
	fleet.commitBinding();
	assert.deepEqual(delivered, buffer);
	assert.deepEqual(fleet.listUnread("w1"), [imported[1]]);
});

test("cross-key legacy notices use persisted migration receipts and preserve repeated occurrences", (t) => {
	const fixture = isolatedFleet(t);
	const sourceKey = "old-notice-key";
	const targetKey = "current-notice-key";
	const mainSessionFile = join(fixture.dir, "Main.jsonl");
	const options = { mainSessionFile, legacyWindowsKey: sourceKey };
	const target = ChristinaRosterStore.open(targetKey, fixture.dir, { cwd: fixture.dir, mainSessionFile });
	assert.equal(target.allocate(), "w1");
	assert.ok(target.close());
	const source = workerDir(sourceKey, "w1", fixture.dir);
	fs.mkdirSync(source, { recursive: true });
	fs.writeFileSync(join(source, "meta.json"), JSON.stringify({ sessionId: "legacy", cwd: fixture.dir, mainSessionFile }));
	fs.writeFileSync(join(source, "legacy.jsonl"), JSON.stringify({ type: "session", id: "legacy", cwd: fixture.dir }) + "\n");
	const fleet = fixture.open(targetKey, idleBinding, options);
	const notices = ["[Christina w1] same\n[Christina w3] inside payload", "[Christina w1] same\n[Christina w3] inside payload",
		"[Christina w2] no proof despite an existing destination w2", "not a worker notice"];
	const result = fleet.importLegacyNoticesFrom(sourceKey, notices);
	assert.deepEqual(result.entries.map(({ status, workerId }) => [status, workerId]), [
		["committed", "w2"], ["committed", "w2"], ["unmapped", undefined], ["ignored", undefined],
	]);
	assert.deepEqual(fleet.listUnread("w1"), []);
	const events = fleet.listUnread("w2");
	assert.deepEqual(events.map(event => event.message), ["same\n[Christina w3] inside payload", "same\n[Christina w3] inside payload"]);
	assert.notEqual(events[0].id, events[1].id);
	fleet.consumeUnread("w2", [events[0].id]);
	fleet.retire();
	assert.ok(fleet.store.close());
	const reopened = fixture.open(targetKey, idleBinding, options);
	const replay = reopened.importLegacyNoticesFrom(sourceKey, [...notices], result.batchId);
	assert.deepEqual(replay.entries, result.entries);
	assert.deepEqual(reopened.listUnread("w2"), [events[1]]);
});

test("fleet stopped waits for child cleanup and its own roster lease tombstone", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "christina-fleet-release-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const fleet = FleetSession.open("fleet-retirement", true, dir, { cwd: dir }, {
			make() { throw new Error("not needed"); }, wake() {}, changed() {},
		});
		const lease = fleet.store["lease"];
		const releaseOwnership = lease.releaseOwnership.bind(lease);
		let allowRelease = false;
		const release = t.mock.method(lease, "releaseOwnership", () => allowRelease && releaseOwnership());
		let complete = false;
		let notify!: () => void;
		const worker = {
			isCleanupCompleted: () => complete,
			onCleanupComplete: (listener: () => void) => { notify = listener; },
			disposeAsync: async () => {},
		} as unknown as ChristinaWorkerManager;
		try {
			let stopped = false;
			const once = fleet.waitForRelease([worker]);
			void once.then(() => { stopped = true; });
			await worker.disposeAsync();
			assert.equal(stopped, false);
			assert.equal(release.mock.callCount(), 0, "disposal attempt must not release the store");

			complete = true;
			notify();
			await Promise.resolve();
			assert.equal(stopped, false, "failed lease tombstone must not resolve stopped");
			assert.equal(lease.ownsDirectory, true);

			allowRelease = true;
			// Keep the test alive for the production retry (which is unreferenced).
			await delay(180);
			assert.equal(stopped, true, "lease release was not retried");
			const reopened = ChristinaRosterStore.open(fleet.key, dir, { cwd: dir });
			reopened.close();
		} finally {
			release.mock.restore();
			fleet.store.close();
		}
	} finally {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fleet restoration resumes pending targets on the matching binding without restarting ready workers", async () => {
	const dir = mkdtempSync(join(tmpdir(), "christina-fleet-restore-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const key = "fleet-restore";
		const store = ChristinaRosterStore.open(key, dir, { cwd: dir });
		assert.equal(store.allocate(), "w1");
		assert.equal(store.allocate(), "w2");
		assert.equal(store.allocate(), "w3");
		store.close();

		let enter!: () => void;
		let finish!: () => void;
		const entered = new Promise<void>(resolve => { enter = resolve; });
		const startup = new Promise<void>(resolve => { finish = resolve; });
		const made: string[] = [];
		const make = (id: string, startReady: () => Promise<void>) => {
			made.push(id);
			return {
				startReady, hasLiveProcess: () => true, getSnapshot: () => ({ alive: true, status: "idle" }),
				isCleanupCompleted: () => true, disposeAsync: async () => {},
			} as unknown as ChristinaWorkerManager;
		};
		const fleet = FleetSession.open(key, true, dir, { cwd: dir }, {
			make: id => make(`old:${id}`, async () => { enter(); await startup; }),
			wake() {}, changed() {},
		});
		try {
			const restoring = fleet.restore(["w1", "w2", "w3"]);
			await entered;
			fleet.detach();
			finish();
			await nextTick();
			assert.deepEqual(made, ["old:w1"]);
			assert.deepEqual(fleet.handoffIds(), ["w1", "w2", "w3"]);
			fleet.bind({
				make: id => make(`new:${id}`, async () => { if (id === "w2") throw new Error("failed startup"); }),
				wake() {}, changed() {},
			});
			assert.equal(fleet.restoration, restoring);
			const failures = await restoring;
			assert.deepEqual(failures.map(({ workerId }) => workerId), ["w2"]);
			assert.deepEqual(made, ["old:w1", "new:w2", "new:w3"]);
			assert.deepEqual(fleet.roster.liveIds(), ["w1", "w3"]);
			assert.deepEqual(fleet.handoffIds(), ["w1", "w3"], "a settled failure is no longer a pending target");
		} finally {
			finish();
			fleet.retire();
			fleet.store.close();
		}
	} finally {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a cold allocation failure before target selection does not park an empty roster", async (t) => {
	const fleet = isolatedFleet(t).open("unselected-cold-target", idleBinding);
	t.mock.method(fleet.store, "allocate", () => { throw new Error("default slot was not allocated"); });
	await assert.rejects(fleet.restore(), /default slot was not allocated/);
	assert.equal(fleet.handoffIds(), undefined);
	fleet.retire();
});

test("a pending cold restore parks its real archive ID and a settled failure parks an empty roster", async () => {
	const dir = mkdtempSync(join(tmpdir(), "christina-fleet-actual-target-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const key = "fleet-actual-target";
		const store = ChristinaRosterStore.open(key, dir, { cwd: dir });
		assert.equal(store.allocate(), "w1");
		assert.equal(store.allocate(), "w2");
		store.close();
		rmSync(workerDir(key, "w1", dir), { recursive: true });

		let enter!: () => void;
		let fail!: (error: Error) => void;
		const entered = new Promise<void>(resolve => { enter = resolve; });
		const startup = new Promise<void>((_, reject) => { fail = reject; });
		const fleet = FleetSession.open(key, true, dir, { cwd: dir }, {
			make: id => {
				assert.equal(id, "w2");
				return {
					startReady: () => { enter(); return startup; },
					hasLiveProcess: () => false,
					getSnapshot: () => ({ alive: false, status: "starting" }),
					isCleanupCompleted: () => true,
					disposeAsync: async () => {},
				} as unknown as ChristinaWorkerManager;
			},
			wake() {}, changed() {},
		});
		try {
			const restoration = fleet.restore();
			await entered;
			assert.deepEqual(fleet.handoffIds(), ["w2"]);
			fail(new Error("test startup failure"));
			const failures = await restoration;
			assert.deepEqual(failures.map(({ workerId }) => workerId), ["w2"]);
			assert.match(failures[0].error, /test startup failure/);
			assert.deepEqual(fleet.handoffIds(), [], "a settled restore does not infer a default worker");
		} finally {
			fleet.retire();
			fleet.store.close();
		}
	} finally {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		rmSync(dir, { recursive: true, force: true });
	}
});
