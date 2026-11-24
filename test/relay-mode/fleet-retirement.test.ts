import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTick, setTimeout as delay } from "node:timers/promises";
import { FleetSession } from "../../mpep/relay-mode/fleet-session.ts";
import { RelayRosterStore } from "../../mpep/relay-mode/roster-store.ts";
import { workerDir } from "../../mpep/relay-mode/paths.ts";
import type { RelayWorkerManager } from "../../mpep/relay-mode/worker/index.ts";

test("fleet stopped waits for child cleanup and its own roster lease tombstone", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "relay-fleet-release-"));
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
		} as unknown as RelayWorkerManager;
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
			const reopened = RelayRosterStore.open(fleet.key, dir, { cwd: dir });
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
	const dir = mkdtempSync(join(tmpdir(), "relay-fleet-restore-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const key = "fleet-restore";
		const store = RelayRosterStore.open(key, dir, { cwd: dir });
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
			} as unknown as RelayWorkerManager;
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

test("a pending cold restore parks its real archive ID and a settled failure parks an empty roster", async () => {
	const dir = mkdtempSync(join(tmpdir(), "relay-fleet-actual-target-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	try {
		const key = "fleet-actual-target";
		const store = RelayRosterStore.open(key, dir, { cwd: dir });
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
				} as unknown as RelayWorkerManager;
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
