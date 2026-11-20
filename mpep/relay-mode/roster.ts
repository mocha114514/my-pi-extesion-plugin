import type { RelayRosterRow } from "./roster-types.ts";
import type { RelayWorkerManager } from "./worker/manager.ts";
import type { WorkerSnapshot } from "./worker/types.ts";

const LIVE_WORKER_LIMIT = 6;

type RosterAction = "list" | "create" | "release" | "wake";
type RecoveryAction = "restart" | "reset";

type RosterResult = {
	workers: RelayRosterRow[];
	aliveCount: number;
	limit: number;
	workerId?: string;
};

interface WorkerEntry {
	manager?: RelayWorkerManager;
	transition?: "starting" | "releasing";
	leases: number;
	failedStart?: { snapshot?: WorkerSnapshot };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export class RelayRoster {
	private readonly entries = new Map<string, WorkerEntry>();
	private readonly queued = new Set<(error: Error) => void>();
	private mutationTail = Promise.resolve();
	private retired = false;
	private readonly ids: Set<string>;
	private readonly store: { ids(): string[]; allocate(): string };
	private readonly factory: (id: string) => RelayWorkerManager;
	private readonly changed: () => void;

	constructor(
		store: { ids(): string[]; allocate(): string },
		factory: (id: string) => RelayWorkerManager,
		changed: () => void,
	) {
		this.store = store;
		// This roster owns allocation; its membership need not be read from disk on UI refreshes.
		this.ids = new Set(store.ids());
		this.factory = factory;
		this.changed = changed;
	}

	rows(): RelayRosterRow[] {
		return Array.from(this.ids, (id) => this.readRow(id));
	}

	row(id: string): RelayRosterRow {
		this.assertKnown(id);
		return this.readRow(id);
	}

	/** Borrow a manager for synchronous inspection only. Use a lease for commands. */
	getWorker(id: string): RelayWorkerManager {
		return this.requireEntry(id).manager;
	}

	managers(): RelayWorkerManager[] {
		return [...this.entries.values()].flatMap(({ manager }) => manager ? [manager] : []);
	}

	owns(id: string, manager: RelayWorkerManager): boolean {
		return !this.retired && this.entries.get(id)?.manager === manager;
	}

	liveIds(): string[] {
		return this.rows().filter(({ state }) => state === "live").map(({ workerId }) => workerId);
	}

	retire(): void {
		if (this.retired) return;
		this.retired = true;
		for (const reject of this.queued) reject(this.retiredError());
		this.queued.clear();
		// Keep managers attached for the foreground owner to dispose, including any
		// whose startup or shutdown was in progress when the roster retired.
	}

	async manage(action: RosterAction, workerId?: string): Promise<RosterResult> {
		this.assertActive();
		if (action === "list" || action === "create") {
			if (workerId !== undefined) throw new Error(`Action '${action}' does not accept workerId.`);
			if (action === "list") return this.result();
			return this.mutate(async () => {
				this.assertCapacity();
				const id = this.allocate();
				await this.start(id, (manager) => manager.startReady());
				return this.result(id);
			});
		}
		if (typeof workerId !== "string" || !workerId.trim()) {
			throw new Error(`A nonblank workerId is required to ${action} a relay worker. Use relay_worker({ action: "list" }) to find IDs.`);
		}
		return this.mutate(async () => {
			this.assertKnown(workerId);
			if (action === "release") await this.release(workerId);
			else await this.wake(workerId);
			return this.result(workerId);
		});
	}

	restore(hot?: readonly string[]): Promise<void> {
		const previous = hot === undefined ? undefined : [...new Set(hot)];
		return this.mutate(async () => {
			const targets = previous ?? [this.ids.has("w1") ? "w1" : this.ids.values().next().value ?? this.allocate()];
			const failures: unknown[] = [];
			for (const id of targets) {
				this.assertActive();
				try {
					this.assertKnown(id);
					await this.start(id, (manager) => manager.startReady());
				} catch (error) {
					failures.push(error);
				}
			}
			this.assertActive();
			if (failures.length === 1) throw failures[0];
			if (failures.length > 0) {
				throw new AggregateError(failures, `Failed to restore relay workers: ${failures.map(errorMessage).join("; ")}`);
			}
		});
	}

	/** Leases prevent release during a command without serializing commands, even on the same worker. */
	async useWorker<T>(id: string, operation: (manager: RelayWorkerManager) => T | Promise<T>): Promise<T> {
		const entry = this.requireEntry(id);
		entry.leases++;
		try {
			const result = await operation(entry.manager);
			this.assertActive();
			return result;
		} finally {
			entry.leases--;
		}
	}

	/** Restart and reset can spawn a process, so they must not bypass slot admission. */
	async recover(id: string, action: RecoveryAction, signal?: AbortSignal): Promise<string> {
		this.assertActive();
		this.assertKnown(id);
		if (signal?.aborted) throw new Error("Operation aborted.");
		const prior = this.entries.get(id);
		if (prior?.failedStart && !prior.manager && !prior.transition) {
			return this.start(id, (manager) => manager.control(action, signal));
		}
		const entry = this.requireEntry(id);
		this.assertCapacity(id);
		// Releasing excludes the target from live peers immediately. Do not let
		// a concurrent recovery stop its only remaining live peer from under it.
		if (
			[...this.entries.values()].some(({ transition }) => transition === "releasing") &&
			this.isLive(entry) &&
			!this.hasOtherLive(id)
		) {
			throw new Error(`Cannot ${action} '${id}' while releasing another worker: at least one live relay worker must remain.`);
		}
		// Admission and reservation are synchronous, but the command itself does not
		// hold the global mutation queue or wait for a stalled command on this worker.
		entry.transition = "starting";
		this.notify();
		try {
			this.assertActive();
			const result = await entry.manager.control(action, signal);
			this.assertActive();
			this.assertReady(id, entry.manager);
			return result;
		} finally {
			entry.transition = undefined;
			this.notify();
		}
	}

	private readRow(id: string): RelayRosterRow {
		const entry = this.entries.get(id);
		if (!entry) return { workerId: id, state: "released" };
		const snapshot = entry.failedStart?.snapshot ?? entry.manager?.getSnapshot();
		const state = entry.transition ?? (this.isLive(entry, snapshot) ? "live" : "crashed");
		return { workerId: id, state, ...(snapshot ? { snapshot } : {}) };
	}

	private isLive(entry: WorkerEntry, snapshot?: WorkerSnapshot): boolean {
		if (entry.transition || entry.failedStart || !entry.manager) return false;
		const current = snapshot ?? entry.manager.getSnapshot();
		return !current.shutdownUncertain && current.alive && current.status !== "crashed" && current.status !== "starting" && entry.manager.hasLiveProcess();
	}

	private hasOtherLive(id: string): boolean {
		for (const [peerId, peer] of this.entries) {
			if (peerId !== id && this.isLive(peer)) return true;
		}
		return false;
	}

	private result(workerId?: string): RosterResult {
		this.assertActive();
		const workers = this.rows();
		// Report actual processes, not RPC readiness or reservations for children not spawned yet.
		let aliveCount = 0;
		for (const { manager } of this.entries.values()) {
			if (manager?.hasLiveProcess()) aliveCount++;
		}
		return {
			workers,
			aliveCount,
			limit: LIVE_WORKER_LIMIT,
			...(workerId === undefined ? {} : { workerId }),
		};
	}

	private retiredError(): Error {
		return new Error("The relay roster has been retired.");
	}

	private assertActive(): void {
		if (this.retired) throw this.retiredError();
	}

	private assertKnown(id: string): void {
		if (!this.ids.has(id)) {
			throw new Error(`Unknown relay worker '${id}'. Use relay_worker({ action: "list" }) to find IDs.`);
		}
	}

	private allocate(): string {
		const id = this.store.allocate();
		if (this.ids.has(id)) throw new Error(`Relay worker ID '${id}' was already allocated.`);
		this.ids.add(id);
		return id;
	}

	private assertCapacity(excludeId?: string): void {
		let occupied = 0;
		for (const [id, { manager, transition }] of this.entries) {
			// A broken RPC connection is not proof that its OS process exited.
			if (id !== excludeId && (transition || manager?.hasLiveProcess())) occupied++;
		}
		if (occupied >= LIVE_WORKER_LIMIT) {
			throw new Error(`The relay worker process limit (${LIVE_WORKER_LIMIT}) has been reached.`);
		}
	}

	private requireEntry(id: string): WorkerEntry & { manager: RelayWorkerManager } {
		this.assertActive();
		this.assertKnown(id);
		const entry = this.entries.get(id);
		if (!entry) {
			throw new Error(`Relay worker '${id}' is released. Use relay_worker({ action: "wake", workerId: ${JSON.stringify(id)} }).`);
		}
		if (entry.transition) throw new Error(`Relay worker '${id}' is ${entry.transition}.`);
		if (!entry.manager || entry.failedStart) {
			const reason = entry.manager ? "is still cleaning up after a failed start" : "has no available manager";
			throw new Error(`Relay worker '${id}' ${reason}.`);
		}
		return entry as WorkerEntry & { manager: RelayWorkerManager };
	}

	private mutate<T>(operation: () => Promise<T>): Promise<T> {
		if (this.retired) return Promise.reject(this.retiredError());
		return new Promise((resolve, reject) => {
			this.queued.add(reject);
			this.mutationTail = this.mutationTail.then(async () => {
				if (!this.queued.delete(reject)) return;
				try {
					resolve(await operation());
				} catch (error) {
					reject(error);
				}
			});
		});
	}

	private assertReady(id: string, manager: RelayWorkerManager): void {
		const snapshot = manager.getSnapshot();
		if (snapshot.shutdownUncertain || !snapshot.alive || snapshot.status === "crashed" || snapshot.status === "starting" || !manager.hasLiveProcess()) {
			throw new Error(snapshot.lastError || `Relay worker '${id}' did not become ready.`);
		}
	}

	private async start<T>(id: string, operation: (manager: RelayWorkerManager) => Promise<T>): Promise<T> {
		const prior = this.entries.get(id);
		if (prior?.manager || prior?.transition) {
			const reason = prior.failedStart ? "is still cleaning up after a failed start" : "already has a manager";
			throw new Error(`Relay worker '${id}' ${reason}.`);
		}
		this.assertCapacity();
		const entry: WorkerEntry = { transition: "starting", leases: 0 };
		this.entries.set(id, entry);
		try {
			entry.manager = this.factory(id);
			this.notify();
			this.assertActive();
			const result = await operation(entry.manager);
			this.assertActive();
			this.assertReady(id, entry.manager);
			return result;
		} catch (error) {
			this.assertActive();
			const manager = entry.manager;
			const snapshot = manager?.getSnapshot();
			entry.failedStart = {
				snapshot: snapshot && { ...snapshot, alive: false, status: "crashed", lastError: errorMessage(error) },
			};
			let cleanupError: unknown;
			if (manager) {
				try {
					await manager.disposeAsync({ preserveEphemeralDir: true });
				} catch (failure) {
					cleanupError = failure;
				}
				this.assertActive();
				// A timed-out disposal may still own a child and its worker directory.
				// Keep it reachable until the manager confirms cleanup is complete.
				if (manager.isCleanupCompleted()) entry.manager = undefined;
				else manager.onCleanupComplete(() => {
					if (!this.owns(id, manager)) return;
					entry.manager = undefined;
					this.notify();
				});
			}
			const cleanup = cleanupError === undefined ? "" : `; cleanup failed: ${errorMessage(cleanupError)}`;
			throw new Error(`Could not start relay worker '${id}': ${errorMessage(error)}${cleanup}`, { cause: error });
		} finally {
			entry.transition = undefined;
			this.notify();
		}
	}

	private async wake(id: string): Promise<void> {
		const entry = this.entries.get(id);
		// Wake is idempotent for a physical process, including an unresponsive
		// one. Only explicit control(restart) may stop a still-live writer.
		if (entry?.manager?.hasLiveProcess()) return;
		if (entry?.transition) throw new Error(`Relay worker '${id}' is ${entry.transition}; wait before waking it.`);
		if (!entry?.manager) {
			await this.start(id, (manager) => manager.startReady());
			return;
		}
		if (entry.failedStart) throw new Error(`Relay worker '${id}' is still cleaning up after a failed start; wait before waking it.`);
		if (this.isLive(entry)) return;

		// A resident manager may still own a child or its archive lock. Restart it
		// through the same admission checks as control; do not create a second manager.
		try {
			await this.recover(id, "restart");
		} catch (error) {
			this.assertActive();
			const restart = `relay_control({ action: "restart", workerId: ${JSON.stringify(id)} })`;
			throw new Error(`Could not wake crashed relay worker '${id}': ${errorMessage(error)}. After resolving this, retry with ${restart}.`, { cause: error });
		}
	}

	private async release(id: string): Promise<void> {
		const entry = this.entries.get(id);
		if (entry?.failedStart && !entry.manager && !entry.transition) {
			this.entries.delete(id);
			this.notify();
			return;
		}
		const active = this.requireEntry(id);
		if (active.leases > 0) throw new Error(`Relay worker '${id}' has an operation in progress.`);
		// A physical child being stopped needs a stable live replacement, even if
		// the target's RPC has already failed. Starting and crashed peers do not count.
		const snapshot = active.manager.getSnapshot();
		if (snapshot.shutdownUncertain) {
			throw new Error(`Cannot release '${id}': shutdown is uncertain. Inspect relay_status and use relay_control({ action: "restart", workerId: ${JSON.stringify(id)} }) to recover before retrying.`);
		}
		if (snapshot.pendingApprovals?.length > 0) {
			throw new Error(`Cannot release '${id}': a deletion approval is pending. Inspect relay_approval({ action: "list", workerId: ${JSON.stringify(id)} }) before retrying.`);
		}
		if (active.manager.hasLiveProcess() && !this.hasOtherLive(id)) {
			throw new Error(`Cannot release '${id}': at least one live relay worker must remain. Use relay_worker({ action: "list" }) to inspect and recover or start another worker.`);
		}
		active.transition = "releasing";
		this.notify();
		try {
			this.assertActive();
			await active.manager.releaseIdle();
			this.assertActive();
			if (active.manager.hasLiveProcess()) throw new Error(`Relay worker '${id}' is still running after release.`);
			this.entries.delete(id);
		} finally {
			active.transition = undefined;
			this.notify();
		}
	}

	private notify(): void {
		if (this.retired) return;
		try {
			this.changed();
		} catch {
			// A UI observer must not interrupt a reserved lifecycle transition.
		}
	}
}
