import { RelayRoster } from "./roster.ts";
import { RelayRosterStore } from "./roster-store.ts";
import type { RelayWorkerHooks, RelayWorkerManager } from "./worker/index.ts";

const RELOADING = "Relay roster is reloading; retry once the session is ready.";
type RestoreFailures = Awaited<ReturnType<RelayRoster["restoreDegraded"]>>;

interface FleetBinding {
	make(id: string, hooks: RelayWorkerHooks): RelayWorkerManager;
	refresh?(manager: RelayWorkerManager): void;
	wake(message: string): void;
	changed(): void;
}

/** A hot reload replaces the UI and ExtensionAPI, not the RPC pipes. Keeping the
 * fleet alive also preserves in-flight approvals, running turns and follow-ups. */
export class FleetSession {
	readonly roster: RelayRoster;
	private binding?: FleetBinding;
	private bindingCommitted = false;
	private readonly notices: string[] = [];
	private retired = false;
	private resumeRestore?: () => void;
	private missedBindings?: Set<string>;
	private restoringIds?: Set<string>;
	private restoreTask?: Promise<RestoreFailures>;
	private stopped?: Promise<void>;

	readonly key: string;
	readonly ephemeral: boolean;
	readonly store: RelayRosterStore;

	static open(key: string, ephemeral: boolean, launchCwd: string,
		options: Parameters<typeof RelayRosterStore.open>[2], binding: FleetBinding): FleetSession {
		const store = RelayRosterStore.open(key, launchCwd, options);
		try {
			return new FleetSession(key, ephemeral, store, binding);
		} catch (error) {
			store.close();
			throw error;
		}
	}

	/** 5477dec's fleet/roster layout is compatible, but their prototypes lack
	 * the current restore and release methods. Preserve object identity: the
	 * already-running RPC callbacks and any queued work close over those objects.
	 * Never replace the worker or store prototypes (their internals changed). */
	static adopt(fleet: FleetSession): FleetSession {
		if (typeof fleet.restore === "function") return fleet;
		fleet.detach(); // Cancel the predecessor's own abandonment timer.
		Object.setPrototypeOf(fleet, FleetSession.prototype);
		RelayRoster.adopt(fleet.roster, id => fleet.createManager(id));
		return fleet;
	}

	private constructor(key: string, ephemeral: boolean, store: RelayRosterStore, binding: FleetBinding) {
		this.key = key;
		this.ephemeral = ephemeral;
		this.store = store;
		this.stageBinding(binding);
		this.roster = new RelayRoster(store, id => this.createManager(id), () => this.binding?.changed());
	}

	private createManager(id: string): RelayWorkerManager {
		if (!this.binding) {
			this.missedBindings?.add(id);
			throw new Error(RELOADING);
		}
		const manager = this.binding.make(id, {
			onWakeup: (message) => {
				if (this.retired || !this.roster.owns(id, manager)) return;
				const tagged = `[Relay ${id}] ${message}`;
				if (this.binding) this.binding.wake(tagged);
				else this.notices.push(tagged);
			},
			onStateChange: () => this.binding?.changed(),
		});
		return manager;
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
				throw new Error("Relay roster was retired during restoration.");
			} finally {
				this.missedBindings = undefined;
				// The task can still be awaiting foreground acknowledgement, but its
				// failed targets are no longer pending and must not be resurrected.
				this.restoringIds = new Set();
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
		for (const manager of this.roster.managers()) binding.refresh?.(manager);
		this.stageBinding(binding);
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		binding.changed();
	}

	commitBinding(): void {
		this.bindingCommitted = true;
		for (const notice of this.takeNotices()) this.binding?.wake(notice);
	}

	retire(): RelayWorkerManager[] {
		this.retired = true;
		this.detach();
		this.notices.length = 0;
		this.roster.retire();
		this.resumeRestore?.();
		this.resumeRestore = undefined;
		return this.roster.managers();
	}

	/** Dispose attempts can finish before a child exits. Reopen only when the
	 * exact store leases are also released, including predecessor void close(). */
	waitForRelease(managers: readonly RelayWorkerManager[]): Promise<void> {
		return this.stopped ??= new Promise<void>(resolve => {
			let retry: ReturnType<typeof setTimeout> | undefined;
			let released = false;
			const check = () => {
				if (released || retry || !managers.every(manager => manager.isCleanupCompleted())) return;
				let closed = false;
				try {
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
export function refreshFleetWorker(manager: RelayWorkerManager, ...runtime: Parameters<RelayWorkerManager["rebindRuntime"]>): void {
	if (typeof manager.rebindRuntime === "function") {
		manager.rebindRuntime(...runtime);
		return;
	}
	const [config, availableModels, projectTrusted, verifyApiKeyForProvider] = runtime;
	Object.assign(manager, { config, availableModels, projectTrusted, verifyApiKeyForProvider });
}
