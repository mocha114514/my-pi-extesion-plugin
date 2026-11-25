import { createHash, randomUUID } from "node:crypto";
import { ChristinaRoster } from "./roster.ts";
import { ChristinaRosterStore } from "./roster-store.ts";
import { ChristinaUnreadEvents, type ChristinaUnreadEvent, type ChristinaUnreadPageOptions } from "./unread-events.ts";
import type { ChristinaWorkerHooks, ChristinaWorkerManager, WorkerLaunchOverrides } from "./worker/index.ts";

const RELOADING = "Christina roster is reloading; retry once the session is ready.";
type RestoreFailures = Awaited<ReturnType<ChristinaRoster["restoreDegraded"]>>;
const MANAGER_UNREAD_HOOK = Symbol.for("mpep.christina-mode.unread-hook.v2");
const RUN_COMPLETION_HOOK = Symbol.for("mpep.christina-mode.run-completion-hook.v1");
const LEGACY_NOTICE_BATCHES = Symbol.for("mpep.christina-mode.legacy-notice-batches.v2");
const UNREAD_RETRY_MS = 250;

type LegacyBatch = { id: string; createdAt: number };
const globals = globalThis as typeof globalThis & { [LEGACY_NOTICE_BATCHES]?: WeakMap<readonly string[], LegacyBatch> };
const legacyBatches = globals[LEGACY_NOTICE_BATCHES] ??= new WeakMap();

export interface ChristinaLegacyNoticeImportEntry {
	index: number;
	sourceWorkerId?: string;
	workerId?: string;
	eventId?: string;
	status: "committed" | "pending" | "unmapped" | "ignored";
}

export interface ChristinaLegacyNoticeImportResult {
	/** Reuse this ID if the same ordered handoff is copied to a new array. */
	batchId: string;
	entries: ChristinaLegacyNoticeImportEntry[];
}

interface FleetBinding {
	make(id: string, hooks: ChristinaWorkerHooks, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager;
	refresh?(manager: ChristinaWorkerManager): void;
	wake(message: string): void;
	reportUnreadError?(message: string): void;
	changed(): void;
}

/** A hot reload replaces the UI and ExtensionAPI, not the RPC pipes. Keeping the
 * fleet alive also preserves in-flight approvals, running turns and follow-ups. */
export class FleetSession {
	readonly roster: ChristinaRoster;
	private binding?: FleetBinding;
	private bindingCommitted = false;
	private readonly notices: string[] = [];
	private unreadEvents?: ChristinaUnreadEvents;
	private pendingUnread?: Map<string, ChristinaUnreadEvent>;
	private unreadRetry?: ReturnType<typeof setTimeout>;
	private unreadRetryDelay?: number;
	private unreadFailure?: string;
	private forwardingUnread?: { manager: ChristinaWorkerManager; message: string };
	private unreadTakeover?: true;
	private retired = false;
	private resumeRestore?: () => void;
	private missedBindings?: Set<string>;
	private restoringIds?: Set<string>;
	private restoreTask?: Promise<RestoreFailures>;
	private stopped?: Promise<void>;

	readonly key: string;
	readonly ephemeral: boolean;
	readonly store: ChristinaRosterStore;

	static open(key: string, ephemeral: boolean, launchCwd: string,
		options: Parameters<typeof ChristinaRosterStore.open>[2], binding: FleetBinding): FleetSession {
		const store = ChristinaRosterStore.open(key, launchCwd, options);
		try {
			const fleet = new FleetSession(key, ephemeral, store, binding);
			fleet.tryFlushUnread();
			return fleet;
		} catch (error) {
			store.close();
			throw error;
		}
	}

	/** Preserve the live objects: running RPC callbacks and queued mutations
	 * close over their identities. Never replace the worker or store prototypes. */
	static adopt(fleet: FleetSession, _launchCwd?: string): FleetSession {
		// A v1 fleet already tried to persist these display strings. A string alone
		// cannot prove a failed save vs. a previously acknowledged event.
		const importBuffer = !fleet.unreadTakeover && typeof fleet.listUnread !== "function";
		if (typeof fleet.restore !== "function") fleet.detach(); // Cancel the original abandonment timer.
		if (Object.getPrototypeOf(fleet) !== FleetSession.prototype) {
			Object.setPrototypeOf(fleet, FleetSession.prototype);
			// Discard only the v1 handle, never an already-bound physical archive.
			if (!fleet.unreadTakeover) fleet.unreadEvents = undefined;
		}
		fleet.reconcileManagers();
		if (importBuffer) fleet.importLegacyNotices(fleet.notices);
		fleet.unreadTakeover = true;
		fleet.tryFlushUnread();
		return fleet;
	}

	private constructor(key: string, ephemeral: boolean, store: ChristinaRosterStore, binding: FleetBinding) {
		this.key = key;
		this.ephemeral = ephemeral;
		this.unreadTakeover = true;
		this.store = store;
		this.stageBinding(binding);
		this.roster = new ChristinaRoster(
			store,
			(id, launchOverrides) => this.createManager(id, launchOverrides),
			() => this.binding?.changed(),
			true,
		);
	}

	private createManager(id: string, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager {
		if (!this.binding) {
			this.missedBindings?.add(id);
			throw new Error(RELOADING);
		}
		const wake = (message: string) => {
			if (this.recordUnread(id, manager, message)) this.deliverWorkerWake(id, manager, message);
		};
		Object.defineProperty(wake, MANAGER_UNREAD_HOOK, { value: true });
		const manager = this.binding.make(id, {
			onWakeup: wake,
			onRunCompletion: this.runCompletionHook(id, () => manager),
			onStateChange: () => this.binding?.changed(),
		}, launchOverrides);
		return manager;
	}

	private deliverWorkerWake(id: string, manager: ChristinaWorkerManager, message: string): void {
		if (this.retired || !this.roster.owns(id, manager)) return;
		const tagged = `[Christina ${id}] ${message}`;
		if (this.binding) this.binding.wake(tagged);
		else this.notices.push(tagged);
	}

	private runCompletionHook(id: string, getManager: () => ChristinaWorkerManager): NonNullable<ChristinaWorkerHooks["onRunCompletion"]> {
		const settle = (message: string) => {
			const manager = getManager();
			if (this.retired || !this.roster.owns(id, manager)) return;
			this.saveWorkerUnread(id, message);
			// The idle probe can finish after a reload or another run. Deliver to the
			// current binding (or buffer), without calling the combined wakeup hook.
			let delivered = false;
			return () => {
				if (delivered) return;
				delivered = true;
				this.deliverWorkerWake(id, manager, message);
			};
		};
		Object.defineProperty(settle, RUN_COMPLETION_HOOK, { value: true });
		return settle;
	}

	private reconcileManagers(): void {
		ChristinaRoster.adopt(this.roster, (id, launchOverrides) => this.createManager(id, launchOverrides));
		for (const manager of this.roster.managers()) {
			const { workerId } = manager;
			const { hooks } = manager as unknown as { hooks?: ChristinaWorkerHooks };
			if (!hooks) continue;
			// A retained manager can already have the combined hook from an older
			// fleet. Check the split hook independently; legacy managers just ignore it.
			if (!hooks.onRunCompletion || !Object.hasOwn(hooks.onRunCompletion, RUN_COMPLETION_HOOK)) {
				hooks.onRunCompletion = this.runCompletionHook(workerId, () => manager);
			}
			const wake = hooks.onWakeup;
			if (!wake || Object.hasOwn(wake, MANAGER_UNREAD_HOOK)) continue;
			const wrapped = (message: string) => {
				if (!this.recordUnread(workerId, manager, message)) return;
				const enclosing = this.forwardingUnread;
				this.forwardingUnread = { manager, message };
				try { wake.call(hooks, message); }
				finally { this.forwardingUnread = enclosing; }
			};
			Object.defineProperty(wrapped, MANAGER_UNREAD_HOOK, { value: true });
			hooks.onWakeup = wrapped;
		}
	}

	private unreadStorage(): ChristinaUnreadEvents {
		return this.unreadEvents ??= ChristinaUnreadEvents.open(this.store);
	}

	private recordUnread(id: string, manager: ChristinaWorkerManager, message: string): boolean {
		if (this.retired || !this.roster.owns(id, manager)) return false;
		// V1 hooks also call recordUnread dynamically. Forward their delivery,
		// but don't record the same invocation twice (equal separate events stay distinct).
		if (this.forwardingUnread?.manager === manager && this.forwardingUnread.message === message) return true;
		this.saveWorkerUnread(id, message);
		return true;
	}

	private saveWorkerUnread(id: string, message: string): void {
		this.enqueueUnread({ id: randomUUID(), workerId: id, message, createdAt: Date.now() });
		this.tryFlushUnread();
	}

	private enqueueUnread(event: ChristinaUnreadEvent): void {
		const pending = this.pendingUnread ??= new Map();
		if (!pending.has(event.id)) pending.set(event.id, event);
	}

	/** Import a proved same-key legacy buffer; keep its original strings for replay. */
	importLegacyNotices(notices: readonly string[]): ChristinaLegacyNoticeImportResult {
		return this.importLegacyNoticesFrom(this.key, notices);
	}

	/** The store receipt, never a same-numbered destination slot, proves cross-key ownership. */
	importLegacyNoticesFrom(sourceKey: string, notices: readonly string[], batchId?: string): ChristinaLegacyNoticeImportResult {
		let batch = legacyBatches.get(notices);
		if (!batch || (batchId !== undefined && batchId !== batch.id)) {
			batch = { id: batchId ?? randomUUID(), createdAt: Date.now() };
			legacyBatches.set(notices, batch);
		}
		const known = new Set(this.store.ids());
		const entries = notices.map((notice, index): ChristinaLegacyNoticeImportEntry => {
			// Only the outer fleet tag identifies the source; message text is never deduplicated.
			const match = /^\[Christina (w[1-9]\d*)\] ([\s\S]*)$/.exec(notice);
			if (!match) return { index, status: "ignored" };
			const sourceWorkerId = match[1];
			// Retained predecessor stores do not expose an import proof API.
			const workerId = sourceKey === this.key ? sourceWorkerId : this.store.importedWorkerId?.(sourceKey, sourceWorkerId);
			if (!workerId || !known.has(workerId)) return { index, sourceWorkerId, status: "unmapped" };
			const eventId = "legacy-" + createHash("sha256").update(JSON.stringify([sourceKey, batch.id, index, sourceWorkerId])).digest("hex");
			this.enqueueUnread({ id: eventId, workerId, message: match[2], createdAt: batch.createdAt });
			return { index, sourceWorkerId, workerId, eventId, status: "pending" };
		});
		if (entries.some(entry => entry.status === "pending") && this.tryFlushUnread()) {
			for (const entry of entries) if (entry.status === "pending") entry.status = "committed";
		}
		return { batchId: batch.id, entries };
	}

	private tryFlushUnread(): boolean {
		if (this.unreadRetry) clearTimeout(this.unreadRetry);
		this.unreadRetry = undefined;
		try {
			const queued = [...(this.pendingUnread?.values() ?? [])];
			this.unreadStorage().persist(queued);
			for (const event of queued) this.pendingUnread?.delete(event.id);
			this.unreadRetryDelay = undefined;
			this.unreadFailure = undefined;
			return true;
		} catch (error) {
			const detail = `Failed to save unread christina events: ${error instanceof Error ? error.message : String(error)}`;
			if (!this.retired) {
				const delay = this.unreadRetryDelay ?? UNREAD_RETRY_MS;
				this.unreadRetryDelay = Math.min(delay * 2, 4_000);
				this.unreadRetry = setTimeout(() => this.tryFlushUnread(), delay);
				this.unreadRetry.unref?.();
			}
			if (detail !== this.unreadFailure) {
				this.unreadFailure = detail;
				// Reporting must not block the original wakeup, even if there is no live UI.
				try {
					if (this.binding?.reportUnreadError) this.binding.reportUnreadError(detail);
					else process.emitWarning(detail);
				} catch { /* Keep the queued event and the original wakeup. */ }
			}
			return false;
		}
	}

	listUnread(id: string) {
		this.roster.row(id); // Includes archived slots, not only resident managers.
		this.tryFlushUnread();
		return this.unreadStorage().list(id);
	}

	listUnreadPage(id: string, options?: ChristinaUnreadPageOptions) {
		this.roster.row(id);
		this.tryFlushUnread();
		return this.unreadStorage().listUnreadPage(id, options);
	}

	consumeUnread(id: string, ids: readonly string[]): void {
		this.roster.row(id);
		this.tryFlushUnread();
		this.unreadStorage().consume(id, ids);
	}

	detach(): void {
		this.binding = undefined;
		this.bindingCommitted = false;
	}

	/** Both front ends share one restoration. A queued worker may reach the
	 * factory between bindings; only that transient failure should be retried. */
	restore(hot?: readonly string[]): Promise<RestoreFailures> {
		if (this.restoreTask) return this.restoreTask;
		this.restoringIds = hot === undefined ? undefined : new Set(hot);
		this.restoreTask = (async () => {
			const failures: RestoreFailures = [];
			let targets = hot;
			try {
				while (!this.retired) {
					if (!this.binding) await new Promise<void>(resolve => { this.resumeRestore = resolve; });
					if (this.retired) break;
					const missed = this.missedBindings = new Set<string>();
					const attempt = await this.roster.restoreDegraded(targets, {
						selected: ids => { this.restoringIds = new Set(ids); },
						settled: id => { if (!missed.has(id)) this.restoringIds?.delete(id); },
					});
					targets = attempt.filter(({ workerId }) => missed.has(workerId)).map(({ workerId }) => workerId);
					failures.push(...attempt.filter(({ workerId }) => !missed.has(workerId)));
					if (!targets.length) return failures;
				}
				throw new Error("Christina roster was retired during restoration.");
			} finally {
				this.missedBindings = undefined;
				// Do not turn a cold allocation failure before target selection into
				// an explicitly empty hot handoff. A retry still needs the default slot.
				this.restoringIds?.clear();
			}
		})();
		return this.restoreTask;
	}

	get restoration(): Promise<RestoreFailures> | undefined { return this.restoreTask; }

	acknowledgeRestoration(): void { this.restoreTask = undefined; }

	/** Undefined means an in-flight cold start has not picked a target yet. */
	handoffIds(): string[] | undefined {
		const resident = this.roster.rows().filter(({ state }) => state === "live" || state === "starting")
			.map(({ workerId }) => workerId);
		if (!resident.length && this.restoreTask && !this.restoringIds) return undefined;
		return [...new Set([...resident, ...(this.restoringIds ?? [])])];
	}

	takeNotices(): string[] { return this.notices.splice(0); }

	/** Transfer any notices already waiting for foreground compaction/tree navigation. */
	hold(notices: readonly string[]): void { this.notices.push(...notices); }

	private stageBinding(binding: FleetBinding): void {
		this.bindingCommitted = false;
		this.binding = {
			...binding,
			wake: notice => {
				if (this.bindingCommitted) binding.wake(notice);
				else this.notices.push(notice);
			},
		};
	}

	bind(binding: FleetBinding): void {
		this.reconcileManagers();
		for (const manager of this.roster.managers()) binding.refresh?.(manager);
		this.stageBinding(binding);
		this.tryFlushUnread();
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		binding.changed();
	}

	commitBinding(): void {
		this.bindingCommitted = true;
		for (const notice of this.takeNotices()) this.binding?.wake(notice);
	}

	retire(): ChristinaWorkerManager[] {
		if (this.retired) return this.roster.managers();
		this.retired = true;
		this.tryFlushUnread();
		this.detach();
		this.notices.length = 0;
		this.roster.retire();
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		return this.roster.managers();
	}

	/** Dispose attempts can finish before a child exits. Reopen only when the
	 * exact store leases are also released, including predecessor void close(). */
	waitForRelease(managers: readonly ChristinaWorkerManager[]): Promise<void> {
		return this.stopped ??= new Promise<void>(resolve => {
			let retry: ReturnType<typeof setTimeout> | undefined;
			let released = false;
			const check = () => {
				if (released || retry || !managers.every(manager => manager.isCleanupCompleted())) return;
				let closed = false;
				try {
					if (this.pendingUnread?.size) this.tryFlushUnread();
					const result = this.store.close();
					if (typeof result === "boolean") closed = result;
					else {
						const legacy = this.store as unknown as {
							lease: { ownsDirectory: boolean };
							legacyGuard?: { ownsDirectory: boolean };
						};
						closed = legacy.lease.ownsDirectory === false && !legacy.legacyGuard;
					}
				} catch { /* Unconfirmed lease release: retry without unblocking a successor. */ }
				if (!closed) {
					retry = setTimeout(() => { retry = undefined; check(); }, 100);
					retry.unref?.();
					return;
				}
				released = true;
				resolve();
			};
			for (const manager of managers) manager.onCleanupComplete(check);
			check();
		});
	}
}

/** The live predecessor manager keeps its RPC machinery but can refresh the
 * same mutable runtime inputs as a current manager; launch defaults stay fixed. */
export function refreshFleetWorker(manager: ChristinaWorkerManager, ...runtime: Parameters<ChristinaWorkerManager["rebindRuntime"]>): void {
	if (typeof manager.rebindRuntime === "function") {
		manager.rebindRuntime(...runtime);
		return;
	}
	const [config, availableModels, projectTrusted, verifyApiKeyForProvider] = runtime;
	Object.assign(manager, { config, availableModels, projectTrusted, verifyApiKeyForProvider });
}
