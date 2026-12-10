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
import {
	attachWorkerId,
	buildRosterReadyEvent,
	serializeChristinaJson,
	type ChristinaNoticeEvent,
	type ChristinaWorkerEventPayload,
} from "../../mpep/christina-mode/protocol.ts";
import { TREE_INSTANCE_PROTOCOL } from "../../mpep/christina-mode/roster.ts";

function samplePayload(text: string): ChristinaWorkerEventPayload {
	return {
		eventType: "worker_finished",
		elapsedSeconds: 1,
		hasTextOutput: false,
		summary: `Worker finished: ${text}`,
		nextActions: [],
	};
}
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
	const delivered: ChristinaNoticeEvent[] = [];
	const reported: string[] = [];
	const binding = {
		make(id: string, captured: ChristinaWorkerHooks) { hooks = captured; return fakeManager(id, captured); },
		wake(event: ChristinaNoticeEvent) { delivered.push(event); },
		reportUnreadError(message: string) { reported.push(message); },
		changed() {},
	};
	const name = "Unread courier";
	const fleet = fixture.open("unread-wakeup-routing", binding);
	fleet.commitBinding();
	assert.equal((await fleet.roster.manage("create", undefined, undefined, undefined, name)).workerId, "w1");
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
		const before = samplePayload("before delivery");
		const retryPayload = samplePayload("must survive initial journal write failure");
		const coldPayload = samplePayload("survives cold open");
		const displayOnly = attachWorkerId("w1", samplePayload("display only"));
		hooks.onWakeup(before);
		assert.deepEqual(JSON.parse(written()[0].message), attachWorkerId("w1", before, name));
		block = journal;
		hooks.onWakeup(retryPayload);
		assert.equal(written().length, 1);
		assert.deepEqual(delivered.at(-1), attachWorkerId("w1", retryPayload, name));
		block = "";
		// Observe disk directly: listing through Fleet would itself retry.
		for (let i = 0; i < 20 && written().length < 2; i++) await delay(50);
		assert.equal(written().length, 2, "the background timer retried without another user action");

		block = snapshot;
		hooks.onWakeup(coldPayload);
		const stagedId = pending()[0].id;
		assert.equal(written().length, 2);
		fleet.detach();
		fleet.hold([displayOnly]);
		FleetSession.adopt(fleet);
		assert.equal(pending()[0].id, stagedId);
		fleet.retire();
		hooks.onWakeup(samplePayload("from retired manager"));
		assert.ok(fleet.store.close());
		block = "";
		const successor = fixture.open(fleet.key, idleBinding);
		assert.deepEqual(
			written().map(({ message }: { message: string }) => JSON.parse(message)),
			[attachWorkerId("w1", before, name), attachWorkerId("w1", retryPayload, name), attachWorkerId("w1", coldPayload, name)],
		);
		const coldSerialized = serializeChristinaJson(attachWorkerId("w1", coldPayload, name));
		assert.equal(successor.listUnreadPage("w1").events.find(event => event.message === coldSerialized)?.id, stagedId);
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
	const delivered: ChristinaNoticeEvent[] = [];
	const binding = {
		make: (id: string, hooks: ChristinaWorkerHooks) => fakeManager(id, hooks),
		wake: (event: ChristinaNoticeEvent) => delivered.push(event), changed() {},
	};
	const fleet = fixture.open("mixed-managers", binding);
	fleet.commitBinding();
	const peer = (await fleet.roster.manage("create", undefined, undefined, undefined, "Current peer")).workerId!;
	const old = (await fleet.roster.manage("create", undefined, undefined, undefined, "Retained peer")).workerId!;
	const manager = fleet.roster.getWorker(old);
	const hooks = manager["hooks"];
	const displayOnly = attachWorkerId(old, samplePayload("display-only retained event"));
	const identical = samplePayload("identical");
	Reflect.deleteProperty(manager, TREE_INSTANCE_PROTOCOL);
	hooks.onWakeup = payload => {
		if (fleet["recordUnread"](old, manager, payload)) delivered.push(attachWorkerId(old, payload));
	};
	fleet.hold([displayOnly]);
	FleetSession.adopt(fleet);
	const installed = hooks.onWakeup;
	FleetSession.adopt(fleet);
	fleet.bind(binding);
	fleet.commitBinding();
	assert.equal(hooks.onWakeup, installed, "the per-manager wrapper is installed only once");
	hooks.onWakeup(identical);
	hooks.onWakeup(identical);
	const expectedEvent = attachWorkerId(old, identical, "Retained peer");
	assert.deepEqual(fleet.listUnread(old).map(event => JSON.parse(event.message)), [expectedEvent, expectedEvent]);
	assert.equal(new Set(fleet.listUnread(old).map(event => event.id)).size, 2);
	// The historical wake callback still delivers its original, unnamed notice.
	const legacyDelivery = attachWorkerId(old, identical);
	assert.deepEqual(delivered, [displayOnly, legacyDelivery, legacyDelivery]);
	await assert.rejects(fleet.roster.useWorker(old, () => {}, "tree identity"), /previous christina runtime/i);
	assert.equal(await fleet.roster.useWorker(peer, current => current.workerId, "tree identity"), peer);
});

test("cross-key structured notices use persisted migration receipts and preserve repeated occurrences", (t) => {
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
	const repeatedPayload = samplePayload("same\n[Christina w3] inside payload");
	const notices: ChristinaNoticeEvent[] = [
		attachWorkerId("w1", repeatedPayload),
		attachWorkerId("w1", repeatedPayload),
		attachWorkerId("w2", samplePayload("no proof despite an existing destination w2")),
		buildRosterReadyEvent(["w1"]),
	];
	const result = fleet.importNoticesFrom(sourceKey, notices);
	assert.deepEqual(result.entries.map(({ status, workerId }) => [status, workerId]), [
		["committed", "w2"], ["committed", "w2"], ["unmapped", undefined], ["ignored", undefined],
	]);
	assert.deepEqual(fleet.listUnread("w1"), []);
	const events = fleet.listUnread("w2");
	const remappedExpected = attachWorkerId("w2", repeatedPayload);
	assert.deepEqual(events.map(event => JSON.parse(event.message)), [remappedExpected, remappedExpected]);
	assert.notEqual(events[0].id, events[1].id);
	fleet.consumeUnread("w2", [events[0].id]);
	fleet.retire();
	assert.ok(fleet.store.close());
	const reopened = fixture.open(targetKey, idleBinding, options);
	const replay = reopened.importNoticesFrom(sourceKey, [...notices], result.batchId);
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

test("a zero-slot fleet holds its roster lease until retirement", async (t) => {
	const fixture = isolatedFleet(t);
	const fleet = fixture.open("zero-slot-lease", idleBinding);
	fleet.commitBinding();
	assert.deepEqual(fleet.store.ids(), []);
	assert.deepEqual(fleet.roster.managers(), []);
	assert.equal(ChristinaRosterStore.current(fleet.key, fixture.dir), fleet.store);

	const { stopped } = retireFleet(fleet, false);
	await stopped;
	assert.equal(ChristinaRosterStore.current(fleet.key, fixture.dir), undefined);
	const successor = fixture.open(fleet.key, idleBinding);
	successor.commitBinding();
	assert.deepEqual(successor.store.ids(), []);
	assert.deepEqual(successor.roster.liveIds(), []);
});
