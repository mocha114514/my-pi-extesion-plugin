import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ChristinaRosterStore } from "../../mpep/christina-mode/roster-store.ts";
import { ChristinaRoster, TREE_INSTANCE_PROTOCOL } from "../../mpep/christina-mode/roster.ts";
import type { ChristinaWorkerManager } from "../../mpep/christina-mode/worker/manager.ts";
import type { WorkerSnapshot } from "../../mpep/christina-mode/worker/types.ts";

function gate() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => { open = resolve; });
	return { open, wait };
}

class FakeManager {
	readonly id: string;
	physical = false;
	connected = false;
	status: WorkerSnapshot["status"] = "starting";
	cleanupCompleted = false;
	readonly cleanupListeners: (() => void)[] = [];
	readonly recoveryActions: ("restart" | "reset")[] = [];
	readonly disposals: { preserveEphemeralDir: boolean }[] = [];
	onStart?: () => Promise<void>;
	onRelease?: () => Promise<void>;
	onDispose?: () => Promise<void>;
	onRecover?: () => Promise<void>;

	constructor(id: string) {
		this.id = id;
	}

	async startReady(): Promise<void> {
		await this.onStart?.();
		this.physical = this.connected = true;
		this.status = "idle";
	}

	async releaseIdle(): Promise<void> {
		await this.onRelease?.();
		this.physical = this.connected = false;
	}

	async control(action: "restart" | "reset"): Promise<string> {
		this.recoveryActions.push(action);
		await this.onRecover?.();
		this.physical = this.connected = true;
		this.status = "idle";
		return `${this.id}: ${action}`;
	}

	getSnapshot(): WorkerSnapshot {
		return {
			status: this.status,
			alive: this.connected,
			sessionId: this.id,
			cwd: ".",
			contextTokens: null,
			turns: 0,
			silenceSeconds: 0,
			stallTimeoutSeconds: 30,
			finalOutput: "",
			recentItems: [],
			pendingApprovals: [],
		};
	}

	hasLiveProcess(): boolean {
		return this.physical;
	}

	crash(processExited = true): void {
		this.connected = false;
		this.physical = !processExited;
		this.status = "crashed";
	}

	async disposeAsync(options: { preserveEphemeralDir: boolean }): Promise<void> {
		this.disposals.push(options);
		if (this.onDispose) await this.onDispose();
		else this.completeCleanup();
	}

	isCleanupCompleted(): boolean {
		return this.cleanupCompleted;
	}

	onCleanupComplete(listener: () => void): void {
		this.cleanupListeners.push(listener);
	}

	completeCleanup(): void {
		this.physical = this.connected = false;
		this.cleanupCompleted = true;
		for (const listener of this.cleanupListeners.splice(0)) listener();
	}
}

function setup(initialIds: string[] = [], configure?: (manager: FakeManager) => void) {
	const ids = [...initialIds];
	const created: FakeManager[] = [];
	const observed: string[][] = [];
	let storeReads = 0;
	let sequence = Math.max(0, ...ids.map((id) => Number(id.slice(1))));
	const roster = new ChristinaRoster({
		ids: () => {
			storeReads++;
			return [...ids];
		},
		allocate: () => {
			const id = `w${++sequence}`;
			ids.push(id);
			return id;
		},
	}, (id) => {
		const manager = new FakeManager(id);
		created.push(manager);
		configure?.(manager);
		return manager as unknown as ChristinaWorkerManager;
	}, () => observed.push(roster.rows().map(({ state }) => state)));
	return { roster, created, observed, ids, get storeReads() { return storeReads; } };
}

test("each takeover checks the actual manager stamp and recovery replaces only the predecessor", async () => {
	const { roster, created } = setup(["w1", "w2"]);
	await roster.manage("wake", "w1");
	await roster.manage("wake", "w2");
	const [current, legacy] = created;
	Object.assign(current, { [TREE_INSTANCE_PROTOCOL]: true });
	Object.assign(legacy, { [TREE_INSTANCE_PROTOCOL]: false });
	const replacements: FakeManager[] = [];
	const factory = (id: string) => {
		const manager = Object.assign(new FakeManager(id), { [TREE_INSTANCE_PROTOCOL]: true });
		replacements.push(manager);
		return manager as unknown as ChristinaWorkerManager;
	};
	ChristinaRoster.adopt(roster, factory);
	assert.equal(await roster.useWorker("w1", manager => manager, "tree identity"), current);
	await assert.rejects(roster.useWorker("w2", () => {}, "tree identity"), /previous christina runtime/i);
	await assert.rejects(roster.manage("release", "w2"), /cannot prove managed release/i);
	assert.equal(await roster.recover("w2", "restart"), "w2: restart");
	assert.deepEqual(legacy.disposals, [{ preserveEphemeralDir: true }]);
	assert.deepEqual(legacy.recoveryActions, []);
	ChristinaRoster.adopt(roster, factory);
	assert.equal(await roster.useWorker("w2", manager => manager, "tree identity"), replacements[0]);
	assert.equal(await roster.useWorker("w1", manager => manager, "tree identity"), current);
});

test("fresh and archived rosters stay at zero until an explicit create or wake", async () => {
	const fresh = setup();
	const empty = await fresh.roster.manage("list");
	assert.equal(empty.aliveCount, 0);
	assert.deepEqual(empty.workers, []);
	assert.deepEqual(fresh.ids, []);
	assert.deepEqual(fresh.created, []);
	assert.equal((await fresh.roster.manage("create", undefined, undefined, undefined, "Fresh worker")).workerId, "w1");
	assert.deepEqual(fresh.roster.liveIds(), ["w1"]);

	const archived = setup(["w1", "w2", "w3"]);
	const parked = await archived.roster.manage("list");
	assert.equal(parked.aliveCount, 0);
	assert.deepEqual(parked.workers, ["w1", "w2", "w3"].map(workerId => ({ workerId, state: "released" })));
	assert.deepEqual(archived.created, []);
	assert.equal((await archived.roster.manage("wake", "w3")).workerId, "w3");
	assert.deepEqual(archived.created.map(({ id }) => id), ["w3"]);
	assert.deepEqual(archived.roster.liveIds(), ["w3"]);
	assert.deepEqual(archived.ids, ["w1", "w2", "w3"]);
});

test("membership is read once, then updated in memory when allocating", async () => {
	const state = setup(["w5", "w2"]);
	const { roster } = state;
	assert.deepEqual(roster.rows().map(({ workerId }) => workerId), ["w5", "w2"]);
	assert.equal(roster.row("w2").state, "released");
	await roster.manage("wake", "w5");
	assert.deepEqual(roster.liveIds(), ["w5"]);
	const created = await roster.manage("create", undefined, undefined, undefined, "New member");
	assert.equal(created.workerId, "w6");
	assert.equal(roster.row("w6").state, "live");
	assert.deepEqual((await roster.manage("list")).workers.map(({ workerId }) => workerId), ["w5", "w2", "w6"]);
	assert.equal(state.storeReads, 1);
});

test("released slots and failed creates reserve their names under NFC and case folding", async t => {
	const root = mkdtempSync(join(tmpdir(), "christina-roster-names-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = join(root, "agent");
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		rmSync(root, { recursive: true, force: true });
	});
	const store = ChristinaRosterStore.open("roster-names", root, { cwd: root });
	try {
		const roster = new ChristinaRoster(store, id => {
			const manager = new FakeManager(id);
			if (id === "w2") manager.onStart = async () => { throw new Error("fixture launch failed"); };
			return manager as unknown as ChristinaWorkerManager;
		}, () => {});
		const create = (name: string) => roster.manage("create", undefined, undefined, undefined, name);

		assert.equal((await create("  Café  ")).workerId, "w1");
		assert.equal(store.nameOf("w1"), "Café");
		await assert.rejects(create("CAFE\u0301"), /already in use/);
		await roster.manage("release", "w1");
		assert.equal(roster.row("w1").state, "released");
		await assert.rejects(create("CAFE\u0301"), /already in use/);

		await assert.rejects(create("Résumé"), /w2.*fixture launch failed/);
		assert.equal(roster.row("w2").state, "crashed");
		assert.equal(store.nameOf("w2"), "Résumé");
		await assert.rejects(create("RE\u0301SUME\u0301"), /already in use/);
		assert.deepEqual(store.ids(), ["w1", "w2"], "name conflicts must not allocate a slot");
		assert.equal((await create("Distinct worker")).workerId, "w3");
	} finally {
		store.close();
	}
});

test("roster actions validate targets and give released workers an exact wake command", async () => {
	const { roster, created } = setup(["w1"]);
	await assert.rejects(roster.manage("list", "w1"), /does not accept workerId/);
	await assert.rejects(Reflect.apply(roster.manage, roster, ["create", "w1", undefined, undefined, "Invalid target"]), /does not accept workerId/);
	await assert.rejects(roster.manage("wake"), /nonblank workerId/);
	await assert.rejects(roster.manage("release", "   "), /nonblank workerId/);
	await assert.rejects(roster.manage("wake", "w2"), /Unknown christina worker 'w2'/);
	await assert.rejects(roster.manage("release", "w2"), /Unknown christina worker 'w2'/);

	const hint = /christina_worker\(\{ action: "wake", workerId: "w1" \}\)/;
	assert.throws(() => roster.getWorker("w1"), hint);
	await assert.rejects(roster.recover("w1", "restart"), hint);
	await assert.rejects(roster.useWorker("w1", () => assert.fail("released worker was used")), hint);
	await assert.rejects(roster.manage("release", "w1"), hint);
	assert.deepEqual(created, []);
});

test("concurrent creates respect the six-process cap without allocating an extra ID", async () => {
	const { roster, ids, created } = setup();
	const creates = await Promise.allSettled(Array.from({ length: 7 }, (_, i) =>
		roster.manage("create", undefined, undefined, undefined, `Concurrent ${i + 1}`),
	));
	const full = await roster.manage("list");
	assert.equal(full.aliveCount, 6);
	assert.equal(full.limit, 6);
	assert.equal(ids.length, 6);
	assert.equal(creates.filter(({ status }) => status === "fulfilled").length, 6);
	assert.match(String(creates[6].status === "rejected" && creates[6].reason), /process limit/);

	const live = await roster.manage("wake", "w1");
	assert.deepEqual(live, { ...full, workerId: "w1" });
	assert.equal(created.length, 6);
	assert.deepEqual(created[0].recoveryActions, []);

	const released = await roster.manage("release", "w1");
	assert.equal(released.workerId, "w1");
	assert.equal(released.aliveCount, 5);
	assert.deepEqual(roster.row("w1"), { workerId: "w1", name: "Concurrent 1", state: "released" });
	const woke = await roster.manage("wake", "w1");
	assert.equal(woke.workerId, "w1");
	assert.equal(woke.aliveCount, 6);
	assert.equal(ids.length, 6);
});

test("releasing the last worker leaves zero processes and permits an explicit wake or create", async () => {
	const { roster, created, ids } = setup();
	assert.equal((await roster.manage("create", undefined, undefined, undefined, "First worker")).workerId, "w1");
	const released = await roster.manage("release", "w1");
	assert.equal(released.workerId, "w1");
	assert.equal(released.aliveCount, 0);
	assert.deepEqual(released.workers, [{ workerId: "w1", name: "First worker", state: "released" }]);
	assert.deepEqual(roster.liveIds(), []);
	assert.deepEqual(roster.managers(), []);
	assert.equal(created.length, 1, "release must not start a replacement");

	const woke = await roster.manage("wake", "w1");
	assert.equal(woke.workerId, "w1");
	assert.equal(woke.aliveCount, 1);
	assert.deepEqual(ids, ["w1"]);
	assert.notEqual(created[0], created[1]);

	assert.equal((await roster.manage("release", "w1")).aliveCount, 0);
	const replacement = await roster.manage("create", undefined, undefined, undefined, "Replacement");
	assert.equal(replacement.workerId, "w2");
	assert.equal(replacement.aliveCount, 1);
	assert.equal(roster.row("w1").state, "released");
	assert.deepEqual(roster.liveIds(), ["w2"]);
});

test("leases exclude release on the same worker, but unrelated commands and recovery remain concurrent", async () => {
	const { roster, created } = setup(["w1", "w2"]);
	await roster.manage("wake", "w1");
	await roster.manage("wake", "w2");
	const send = gate();
	const leased = roster.useWorker("w1", () => send.wait);
	assert.equal(await roster.useWorker("w2", (worker) => worker.getSnapshot().sessionId), "w2");
	await assert.rejects(roster.manage("release", "w1"), /operation in progress/);
	send.open();
	await leased;

	created[0].onRelease = async () => { throw new Error("Deletion approval is pending"); };
	await assert.rejects(roster.manage("release", "w1"), /approval is pending/);
	assert.equal(roster.row("w1").state, "live");

	const releaseStarted = gate();
	const stop = gate();
	created[0].onRelease = async () => {
		releaseStarted.open();
		await stop.wait;
	};
	const releasing = roster.manage("release", "w1");
	await releaseStarted.wait;
	assert.equal(roster.row("w1").state, "releasing");
	assert.equal((await roster.manage("list")).aliveCount, 2);
	await assert.rejects(roster.useWorker("w1", () => assert.fail("releasing worker was used")), /releasing/);
	await assert.rejects(roster.recover("w1", "reset"), /releasing/);
	assert.equal(await roster.useWorker("w2", (worker) => worker.getSnapshot().sessionId), "w2");
	const ready = gate();
	created[1].onRecover = () => ready.wait;
	const recovery = roster.recover("w2", "restart");
	try {
		assert.deepEqual(roster.rows().map(({ state }) => state), ["releasing", "starting"]);
		ready.open();
		assert.equal(await recovery, "w2: restart");
		assert.equal(roster.row("w1").state, "releasing");
	} finally {
		ready.open();
		stop.open();
		await Promise.all([releasing, recovery]);
	}
});

test("release can finish while the only peer is recovering, and wake does not duplicate recovery", async () => {
	const { roster, created } = setup(["w1", "w2"]);
	await roster.manage("wake", "w1");
	await roster.manage("wake", "w2");
	const ready = gate();
	created[1].onRecover = () => ready.wait;
	const recovery = roster.recover("w2", "restart");
	try {
		assert.equal(roster.row("w2").state, "starting");
		assert.equal((await roster.manage("list")).aliveCount, 2);
		const wakeWhileRestarting = await roster.manage("wake", "w2");
		assert.equal(wakeWhileRestarting.workers.find(row => row.workerId === "w2")?.state, "starting");
		assert.deepEqual(created[1].recoveryActions, ["restart"], "wake reports the existing transition without starting a second child");
		assert.equal((await roster.manage("release", "w1")).aliveCount, 1);
		assert.deepEqual(roster.rows().map(({ state }) => state), ["released", "starting"]);
		assert.deepEqual(roster.liveIds(), []);
	} finally {
		ready.open();
		await recovery;
	}
	assert.deepEqual(roster.liveIds(), ["w2"]);
});

test("a disconnected child occupies a physical slot and recovery reserves a replacement slot", async () => {
	const { roster, created, ids } = setup();
	await Promise.all(Array.from({ length: 6 }, (_, i) =>
		roster.manage("create", undefined, undefined, undefined, `Resident ${i + 1}`),
	));
	const worker = created[0];
	worker.crash(false);
	assert.equal((await roster.manage("list")).aliveCount, 6);
	await assert.rejects(roster.manage("create", undefined, undefined, undefined, "Over capacity"), /process limit/);
	const woken = await roster.manage("wake", "w1");
	assert.equal(woken.workers.find(({ workerId }) => workerId === "w1")?.state, "crashed");
	assert.deepEqual(worker.recoveryActions, [], "wake must not restart a physically live child");
	assert.equal(created.length, 6);

	worker.crash();
	const { workerId } = await roster.manage("create", undefined, undefined, undefined, "Spare worker");
	assert.equal(workerId, "w7");
	await assert.rejects(roster.recover("w1", "restart"), /process limit/);
	await assert.rejects(roster.recover("w1", "reset"), /process limit/);
	await assert.rejects(roster.manage("wake", "w1"), /process limit/);
	assert.deepEqual(worker.recoveryActions, []);
	await roster.manage("release", "w7");

	const recovering = gate();
	worker.onRecover = () => recovering.wait;
	const recovery = roster.recover("w1", "reset");
	assert.equal(roster.row("w1").state, "starting");
	assert.equal((await roster.manage("list")).aliveCount, 5);
	await assert.rejects(roster.manage("create", undefined, undefined, undefined, "During recovery"), /process limit/);
	worker.physical = true; // The replacement process has spawned but is not RPC-ready.
	assert.equal((await roster.manage("list")).aliveCount, 6);
	assert.equal(ids.length, 7);
	assert.equal(await roster.useWorker("w2", (manager) => manager.getSnapshot().sessionId), "w2");
	recovering.open();
	assert.equal(await recovery, "w1: reset");
	assert.equal((await roster.manage("list")).aliveCount, 6);
});

test("failed wake of a crashed resident preserves its manager and advises explicit restart", async () => {
	const { roster, created } = setup(["w1"]);
	await roster.manage("wake", "w1");
	const [resident] = roster.managers();
	created[0].crash();
	created[0].onRecover = async () => { throw new Error("Recovery failed"); };
	await assert.rejects(
		roster.manage("wake", "w1"),
		/Recovery failed.*christina_control\(\{ action: "restart", workerId: "w1" \}\)/,
	);
	assert.equal(roster.getWorker("w1"), resident);
	assert.equal(roster.row("w1").state, "crashed");
	assert.equal((await roster.manage("list")).aliveCount, 0);
});

test("startup failures keep diagnostics and reserve a slot until the disconnected child exits", async () => {
	let failOnce = true;
	const { roster, created } = setup([], (manager) => {
		if (!failOnce) return;
		failOnce = false;
		manager.onStart = async () => {
			manager.crash(false);
			throw new Error("handshake failed");
		};
		manager.onDispose = async () => {}; // The physical child has not exited yet.
	});
	await assert.rejects(roster.manage("create", undefined, undefined, undefined, "Failed handshake"), /w1.*handshake failed/);
	assert.deepEqual(created[0].disposals, [{ preserveEphemeralDir: true }]);
	assert.equal(roster.row("w1").state, "crashed");
	assert.equal(roster.row("w1").snapshot?.lastError, "handshake failed");
	await Promise.all(Array.from({ length: 5 }, (_, i) =>
		roster.manage("create", undefined, undefined, undefined, `Healthy ${i + 1}`),
	));
	await assert.rejects(roster.manage("create", undefined, undefined, undefined, "No spare capacity"), /process limit/);
	created[0].completeCleanup();
	assert.equal(roster.managers().length, 5);
	assert.equal(await roster.recover("w1", "restart"), "w1: restart");
	assert.equal(roster.liveIds().length, 6);
});

test("a failed explicit wake preserves healthy peers and allows explicit reset of the failed slot", async () => {
	const { roster } = setup(["w1", "w2"], (manager) => {
		if (manager.id === "w1") manager.onStart = async () => { throw new Error("bad archive"); };
	});
	await roster.manage("wake", "w2");
	await assert.rejects(roster.manage("wake", "w1"), /w1.*bad archive/);
	assert.match(roster.row("w1").startupError ?? "", /bad archive/);
	assert.deepEqual(roster.liveIds(), ["w2"]);
	assert.equal(await roster.recover("w1", "reset"), "w1: reset");
	assert.deepEqual(roster.liveIds(), ["w1", "w2"]);
});

test("cancelling a queued create neither waits for the head nor reserves a slot", async () => {
	const started = gate();
	const resume = gate();
	const { roster, ids } = setup(["w1"], (manager) => {
		manager.onStart = async () => { started.open(); await resume.wait; };
	});
	const head = roster.manage("wake", "w1");
	await started.wait;
	const controller = new AbortController();
	const queued = roster.manage("create", undefined, controller.signal, undefined, "Cancelled request");
	controller.abort();
	await assert.rejects(queued, /cancelled/);
	resume.open();
	await head;
	assert.deepEqual(ids, ["w1"]);
});

test("retirement immediately rejects queued work, suppresses callbacks, and retains managers for shutdown", async () => {
	const booted = gate();
	const boot = gate();
	const { roster, observed, ids } = setup(["w1"], (manager) => {
		manager.onStart = async () => {
			booted.open();
			await boot.wait;
		};
	});
	const waking = roster.manage("wake", "w1");
	await booted.wait;
	const queued = roster.manage("create", undefined, undefined, undefined, "Retired request");
	const [manager] = roster.managers();
	assert.equal(roster.owns("w1", manager), true);
	const notifications = observed.length;
	roster.retire();
	await assert.rejects(queued, /retired/);
	await assert.rejects(roster.manage("list"), /retired/);
	await assert.rejects(roster.useWorker("w1", () => assert.fail("retired worker was used")), /retired/);
	assert.equal(roster.owns("w1", manager), false);
	assert.deepEqual(roster.managers(), [manager]);
	assert.deepEqual(ids, ["w1"]);
	boot.open();
	await assert.rejects(waking, /retired/);
	assert.equal(observed.length, notifications);
	assert.deepEqual(roster.managers(), [manager]);
});

test("create forwards per-worker launch overrides to the factory and rejects overrides on other actions", async () => {
	const ids = ["w1"];
	let sequence = 1;
	const seen: Array<{ id: string; overrides?: { model?: string; thinking?: string } }> = [];
	const roster = new ChristinaRoster(
		{
			ids: () => [...ids],
			allocate: () => {
				const id = `w${++sequence}`;
				ids.push(id);
				return id;
			},
		},
		(id, overrides) => {
			seen.push({ id, overrides });
			return new FakeManager(id) as unknown as ChristinaWorkerManager;
		},
		() => {},
	);

	await roster.manage("wake", "w1");
	await roster.manage("create", undefined, undefined, { model: "provider/custom", thinking: "low" }, "Custom model");
	assert.deepEqual(seen, [
		{ id: "w1", overrides: undefined },
		{ id: "w2", overrides: { model: "provider/custom", thinking: "low" } },
	]);
	await assert.rejects(
		Reflect.apply(roster.manage, roster, ["wake", "w1", undefined, { model: "provider/custom" }]),
		/Action 'wake' does not accept name or launch overrides/,
	);
	await assert.rejects(
		Reflect.apply(roster.manage, roster, ["list", undefined, undefined, { thinking: "low" }]),
		/Action 'list' does not accept name or launch overrides/,
	);
});
