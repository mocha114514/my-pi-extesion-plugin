import type { ChristinaRosterRow } from "./roster-types.ts";
import type { WorkerLaunchOverrides } from "./worker/launch-settings.ts";
import type { ChristinaWorkerManager } from "./worker/manager.ts";
import type { WorkerSnapshot } from "./worker/types.ts";
import { normalizeWorkerName } from "./worker-name.ts";

const LIVE_WORKER_LIMIT = 6;

// Stamped by the manager factory that understands the three-field tree header.
// A stable symbol survives module reloads without confusing roster API shape with wire support.
export const TREE_INSTANCE_PROTOCOL = Symbol.for("mpep.christina-mode.tree-instance-protocol.v1");

type RosterAction = "list" | "create" | "release" | "wake";
type RecoveryAction = "restart" | "reset";
interface SlotStorage {
	ids(): string[];
	allocate(name: string): string;
	nameOf?(id: string): string | undefined;
}

type RosterResult = {
	workers: ChristinaRosterRow[];
	aliveCount: number;
	limit: number;
	workerId?: string;
};

interface WorkerEntry {
	manager?: ChristinaWorkerManager;
	/** Live predecessor writers keep their RPC handlers until explicit recovery. */
	predecessor?: true;
	transition?: "starting" | "releasing";
	leases: number;
	failedStart?: { error: string; snapshot?: WorkerSnapshot };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** The slot already exists even when its new process cannot start. */
export class ChristinaWorkerStartError extends Error {
	readonly workerId: string;

	constructor(workerId: string, message: string, options?: ErrorOptions) {
		super(message, options);
		this.workerId = workerId;
	}
}

export class ChristinaRoster {
	private readonly entries = new Map<string, WorkerEntry>();
	private readonly queued = new Set<(error: Error) => void>();
	private mutationTail = Promise.resolve();
	private retired = false;
	private readonly ids: Set<string>;
	private names = new Map<string, string>();
	private store: SlotStorage;
	private factory: (id: string, launchOverrides?: WorkerLaunchOverrides) => ChristinaWorkerManager;
	private readonly changed: () => void;
	private verifyManagerProtocol: boolean;

	constructor(
		store: SlotStorage,
		factory: (id: string, launchOverrides?: WorkerLaunchOverrides) => ChristinaWorkerManager,
		changed: () => void,
		verifyManagerProtocol = false,
	) {
		this.store = store;
		// This roster owns allocation; its membership need not be read from disk on UI refreshes.
		this.ids = new Set(store.ids());
		this.loadNames();
		this.factory = factory;
		this.changed = changed;
		this.verifyManagerProtocol = verifyManagerProtocol;
	}

	/** A retained roster can contain managers created by different code generations. */
	static adopt(
		roster: ChristinaRoster,
		factory: (id: string, launchOverrides?: WorkerLaunchOverrides) => ChristinaWorkerManager,
		store?: SlotStorage,
	): void {
		const upgrade = Object.getPrototypeOf(roster) !== ChristinaRoster.prototype;
		Object.setPrototypeOf(roster, ChristinaRoster.prototype);
		if (store) roster.store = store;
		if (upgrade || !roster.names) roster.loadNames();
		roster.factory = factory;
		roster.verifyManagerProtocol = true;
		for (const entry of roster.entries.values()) roster.checkManagerProtocol(entry);
	}

	private checkManagerProtocol(entry: WorkerEntry): void {
		const manager = entry.manager as (ChristinaWorkerManager & { [TREE_INSTANCE_PROTOCOL]?: true }) | undefined;
		entry.predecessor = manager && (!Object.hasOwn(manager, TREE_INSTANCE_PROTOCOL) || manager[TREE_INSTANCE_PROTOCOL] !== true)
			? true : undefined;
	}

	rows(): ChristinaRosterRow[] {
		return Array.from(this.ids, (id) => this.readRow(id));
	}

	private loadNames(): void {
		this.names = new Map();
		for (const id of this.ids) {
			const name = this.store.nameOf?.(id);
			if (name !== undefined) this.names.set(id, name);
		}
	}

	nameOf(id: string): string | undefined {
		return this.names.get(id);
	}

	row(id: string): ChristinaRosterRow {
		this.assertKnown(id);
		return this.readRow(id);
	}

	/** Borrow a manager for synchronous inspection only. Use a lease for commands. */
	getWorker(id: string): ChristinaWorkerManager {
		return this.requireEntry(id).manager;
	}

	managers(): ChristinaWorkerManager[] {
		return [...this.entries.values()].flatMap(({ manager }) => manager ? [manager] : []);
	}

	owns(id: string, manager: ChristinaWorkerManager): boolean {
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

	manage(action: "create", workerId: undefined, signal: AbortSignal | undefined,
		launchOverrides: WorkerLaunchOverrides | undefined, name: string): Promise<RosterResult>;
	manage(action: Exclude<RosterAction, "create">, workerId?: string, signal?: AbortSignal): Promise<RosterResult>;
	async manage(
		action: RosterAction,
		workerId?: string,
		signal?: AbortSignal,
		launchOverrides?: WorkerLaunchOverrides,
		name?: string,
	): Promise<RosterResult> {
		this.assertActive();
		signal?.throwIfAborted();
		const hasOverrides = Boolean(launchOverrides?.model !== undefined || launchOverrides?.thinking !== undefined);
		if (action !== "create" && (hasOverrides || name !== undefined)) {
			throw new Error(`Action '${action}' does not accept name or launch overrides.`);
		}
		if (action === "list" || action === "create") {
			if (workerId !== undefined) throw new Error(`Action '${action}' does not accept workerId.`);
			if (action === "list") return this.result();
			return this.mutate(async () => {
				const id = this.allocateSlot(name);
				await this.startRequestedWorker(id, (manager) => manager.startReady(signal), launchOverrides);
				return this.result(id);
			}, signal);
		}
		if (typeof workerId !== "string" || !workerId.trim()) {
			throw new Error(`A nonblank workerId is required to ${action} a christina worker. Use christina_worker({ action: "list" }) to find IDs.`);
		}
		return this.mutate(async () => {
			this.assertKnown(workerId);
			if (action === "release") await this.release(workerId, signal);
			else await this.wake(workerId, signal);
			return this.result(workerId);
		}, signal);
	}

	/** Leases prevent release during a command without serializing commands, even on the same worker. */
	async useWorker<T>(id: string, operation: (manager: ChristinaWorkerManager) => T | Promise<T>, requireCurrentFor?: string): Promise<T> {
		const entry = this.requireEntry(id);
		if (entry.predecessor && requireCurrentFor) {
			throw new Error(`Previous christina runtime for '${id}' cannot verify ${requireCurrentFor}; explicitly restart this worker with christina_control first.`);
		}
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
			return this.startRequestedWorker(id, (manager) => manager.control(action, signal));
		}
		const entry = this.requireEntry(id);
		this.assertCapacity(id);
		// Admission and reservation are synchronous, but the command itself does not
		// hold the global mutation queue or wait for a stalled command on this worker.
		entry.transition = "starting";
		this.notify();
		try {
			this.assertActive();
			if (entry.predecessor) {
				// Reload leaves the old writer and its RPC protocol alone. Explicit
				// recovery must use a new manager, not restart through the old client.
				if (entry.leases) throw new Error(`A command on '${id}' is still using the previous runtime; wait before ${action}.`);
				signal?.throwIfAborted();
				const previous = entry.manager;
				await previous.disposeAsync({ preserveEphemeralDir: true });
				this.assertActive();
				if (!previous.isCleanupCompleted() || previous.hasLiveProcess()) {
					throw new Error(`Previous writer for '${id}' has not confirmed exit and lease release. No replacement was started.`);
				}
				// No yield between removing the confirmed-dead writer and reserving
				// its exact existing slot. Cancellation after teardown is not rollback.
				this.entries.delete(id);
				return await this.startRequestedWorker(id, current => current.control(action));
			}
			const result = await entry.manager.control(action, signal);
			this.assertActive();
			this.assertReady(id, entry.manager);
			return result;
		} finally {
			entry.transition = undefined;
			this.notify();
		}
	}

	private readRow(id: string): ChristinaRosterRow {
		const entry = this.entries.get(id);
		const name = this.nameOf(id);
		const identity = { workerId: id, ...(name !== undefined ? { name } : {}) };
		if (!entry) return { ...identity, state: "released" };
		const snapshot = entry.failedStart?.snapshot ?? entry.manager?.getSnapshot();
		const state = entry.transition ?? (this.isLive(entry, snapshot) ? "live" : "crashed");
		return {
			...identity,
			state,
			...(entry.failedStart ? { startupError: entry.failedStart.error } : {}),
			...(snapshot ? { snapshot: entry.failedStart
				? { ...snapshot, physicalAlive: entry.manager?.hasLiveProcess() ?? false }
				: snapshot } : {}),
		};
	}

	private isLive(entry: WorkerEntry, snapshot?: WorkerSnapshot): boolean {
		if (entry.transition || entry.failedStart || !entry.manager) return false;
		const current = snapshot ?? entry.manager.getSnapshot();
		return !current.shutdownUncertain && current.alive && current.status !== "crashed" && current.status !== "starting" && entry.manager.hasLiveProcess();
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
		return new Error("The christina roster has been retired.");
	}

	private assertActive(): void {
		if (this.retired) throw this.retiredError();
	}

	private assertKnown(id: string): void {
		if (!this.ids.has(id)) {
			throw new Error(`Unknown christina worker '${id}'. Use christina_worker({ action: "list" }) to find IDs.`);
		}
	}

	private allocateSlot(requestedName: string | undefined): string {
		// A create queued by predecessor code must not reserve an unnamed slot.
		const name = normalizeWorkerName(requestedName);
		this.assertCapacity();
		const id = this.store.allocate(name);
		if (this.ids.has(id)) throw new Error(`Christina worker ID '${id}' was already allocated.`);
		this.ids.add(id);
		this.names.set(id, name);
		return id;
	}

	private assertCapacity(excludeId?: string): void {
		let occupied = 0;
		for (const [id, { manager, transition }] of this.entries) {
			// A broken RPC connection is not proof that its OS process exited.
			if (id !== excludeId && (transition || manager?.hasLiveProcess())) occupied++;
		}
		if (occupied >= LIVE_WORKER_LIMIT) {
			throw new Error(`The christina worker process limit (${LIVE_WORKER_LIMIT}) has been reached.`);
		}
	}

	private requireEntry(id: string): WorkerEntry & { manager: ChristinaWorkerManager } {
		this.assertActive();
		this.assertKnown(id);
		const entry = this.entries.get(id);
		if (!entry) {
			throw new Error(`Christina worker '${id}' is released. Use christina_worker({ action: "wake", workerId: ${JSON.stringify(id)} }).`);
		}
		if (entry.transition) throw new Error(`Christina worker '${id}' is ${entry.transition}.`);
		if (!entry.manager || entry.failedStart) {
			const reason = entry.manager ? "is still cleaning up after a failed start" : "has no available manager";
			throw new Error(`Christina worker '${id}' ${reason}.`);
		}
		return entry as WorkerEntry & { manager: ChristinaWorkerManager };
	}

	private mutate<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
		if (this.retired) return Promise.reject(this.retiredError());
		return new Promise((resolve, reject) => {
			const cancel = (error: Error) => {
				this.queued.delete(cancel);
				signal?.removeEventListener("abort", onAbort);
				reject(error);
			};
			const onAbort = () => cancel(new Error("Christina roster operation cancelled before dispatch."));
			if (signal?.aborted) return onAbort();
			this.queued.add(cancel);
			signal?.addEventListener("abort", onAbort, { once: true });
			this.mutationTail = this.mutationTail.then(async () => {
				if (!this.queued.delete(cancel)) return;
				signal?.removeEventListener("abort", onAbort);
				try {
					signal?.throwIfAborted();
					resolve(await operation());
				} catch (error) {
					reject(error);
				}
			});
		});
	}

	private assertReady(id: string, manager: ChristinaWorkerManager): void {
		const snapshot = manager.getSnapshot();
		if (snapshot.shutdownUncertain || !snapshot.alive || snapshot.status === "crashed" || snapshot.status === "starting" || !manager.hasLiveProcess()) {
			throw new Error(snapshot.lastError || `Christina worker '${id}' did not become ready.`);
		}
	}

	private async startRequestedWorker<T>(
		id: string,
		operation: (manager: ChristinaWorkerManager) => Promise<T>,
		launchOverrides?: WorkerLaunchOverrides,
	): Promise<T> {
		const prior = this.entries.get(id);
		if (prior?.manager || prior?.transition) {
			const reason = prior.failedStart ? "is still cleaning up after a failed start" : "already has a manager";
			throw new Error(`Christina worker '${id}' ${reason}.`);
		}
		this.assertCapacity();
		const entry: WorkerEntry = { transition: "starting", leases: 0 };
		this.entries.set(id, entry);
		try {
			entry.manager = this.factory(id, launchOverrides);
			if (this.verifyManagerProtocol) this.checkManagerProtocol(entry);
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
				error: errorMessage(error),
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
			throw new ChristinaWorkerStartError(id, `Could not start christina worker '${id}': ${errorMessage(error)}${cleanup}`, {
				cause: error,
			});
		} finally {
			entry.transition = undefined;
			this.notify();
		}
	}

	private async wake(id: string, signal?: AbortSignal): Promise<void> {
		const entry = this.entries.get(id);
		// Wake is idempotent for a physical process, including an unresponsive
		// one. Only explicit control(restart) may stop a still-live writer.
		if (entry?.manager?.hasLiveProcess()) return;
		if (entry?.transition) throw new Error(`Christina worker '${id}' is ${entry.transition}; wait before waking it.`);
		if (!entry?.manager) {
			await this.startRequestedWorker(id, (manager) => manager.startReady(signal));
			return;
		}
		if (entry.failedStart) throw new Error(`Christina worker '${id}' is still cleaning up after a failed start; wait before waking it.`);
		if (this.isLive(entry)) return;

		// A resident manager may still own a child or its archive lock. Restart it
		// through the same admission checks as control; do not create a second manager.
		try {
			await this.recover(id, "restart", signal);
		} catch (error) {
			this.assertActive();
			const restart = `christina_control({ action: "restart", workerId: ${JSON.stringify(id)} })`;
			throw new Error(`Could not wake crashed christina worker '${id}': ${errorMessage(error)}. After resolving this, retry with ${restart}.`, { cause: error });
		}
	}

	private async release(id: string, signal?: AbortSignal): Promise<void> {
		const entry = this.entries.get(id);
		if (entry?.failedStart && !entry.manager && !entry.transition) {
			this.entries.delete(id);
			this.notify();
			return;
		}
		const active = this.requireEntry(id);
		if (active.predecessor) {
			throw new Error(`Previous christina runtime for '${id}' cannot prove managed release. Explicitly restart this worker with christina_control before release.`);
		}
		if (active.leases > 0) throw new Error(`Christina worker '${id}' has an operation in progress.`);
		const snapshot = active.manager.getSnapshot();
		if (snapshot.shutdownUncertain) {
			throw new Error(`Cannot release '${id}': shutdown is uncertain. Inspect christina_status and use christina_control({ action: "restart", workerId: ${JSON.stringify(id)} }) to recover before retrying.`);
		}
		if (snapshot.pendingApprovals?.length > 0) {
			throw new Error(`Cannot release '${id}': a deletion approval is pending. Inspect christina_approval({ action: "list", workerId: ${JSON.stringify(id)} }) before retrying.`);
		}
		active.transition = "releasing";
		this.notify();
		try {
			this.assertActive();
			await active.manager.releaseIdle(signal);
			this.assertActive();
			if (active.manager.hasLiveProcess()) throw new Error(`Christina worker '${id}' is still running after release.`);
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
