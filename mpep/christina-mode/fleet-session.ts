import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
	attachWorkerId,
	isChristinaWorkerNoticeEvent,
	serializeChristinaJson,
	type ChristinaNoticeEvent,
	type ChristinaWorkerEventPayload,
	type ChristinaWorkerNoticeEvent,
} from "./protocol.ts";
import { ChristinaOutputStore, type WorkerCompletionOutput, type WorkerOutput, type WorkerOutputSummary } from "./output-store.ts";
import { ChristinaRoster } from "./roster.ts";
import { ChristinaRosterStore } from "./roster-store.ts";
import { ChristinaUnreadEvents, type ChristinaUnreadEvent, type ChristinaUnreadPageOptions } from "./unread-events.ts";
import type { ChristinaWorkerHooks, ChristinaWorkerManager, WorkerLaunchOverrides } from "./worker/index.ts";

const RELOADING = "Christina roster is reloading; retry once the session is ready.";
const MANAGER_UNREAD_HOOK = Symbol.for("mpep.christina-mode.unread-hook.v4");
const RUN_COMPLETION_HOOK = Symbol.for("mpep.christina-mode.run-completion-hook.v3");
const NOTICE_IMPORT_BATCHES = Symbol.for("mpep.christina-mode.notice-import-batches.v1");
const UNREAD_RETRY_MS = 250;

type NoticeImportBatch = { id: string; createdAt: number };
const globals = globalThis as typeof globalThis & {
	[NOTICE_IMPORT_BATCHES]?: WeakMap<readonly ChristinaNoticeEvent[], NoticeImportBatch>;
};
const noticeImportBatches = globals[NOTICE_IMPORT_BATCHES] ??= new WeakMap();

export interface ChristinaNoticeImportEntry {
	index: number;
	sourceWorkerId?: string;
	workerId?: string;
	eventId?: string;
	status: "committed" | "pending" | "unmapped" | "ignored";
}

export interface ChristinaNoticeImportResult {
	/** Reuse this ID if the same ordered handoff is copied to a new array. */
	batchId: string;
	entries: ChristinaNoticeImportEntry[];
}

interface FleetBinding {
	make(id: string, hooks: ChristinaWorkerHooks, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager;
	refresh?(manager: ChristinaWorkerManager): void;
	wake(notice: ChristinaNoticeEvent): void;
	reportUnreadError?(message: string): void;
	changed(): void;
}

/** A hot reload replaces the UI and ExtensionAPI, not the RPC pipes. Keeping the
 * fleet alive also preserves in-flight approvals, running turns and follow-ups. */
export class FleetSession {
	readonly roster: ChristinaRoster;
	private binding?: FleetBinding;
	private bindingCommitted = false;
	private readonly notices: ChristinaNoticeEvent[] = [];
	private unreadEvents?: ChristinaUnreadEvents;
	private pendingUnread?: Map<string, ChristinaUnreadEvent>;
	private unreadRetry?: ReturnType<typeof setTimeout>;
	private unreadRetryDelay?: number;
	private unreadFailure?: string;
	private forwardingUnread?: { manager: ChristinaWorkerManager; payload: ChristinaWorkerEventPayload };
	private retired = false;
	// Only a retained fleet from before explicit-only startup can have these.
	private resumeRestore?: () => void;
	private restoreTask?: Promise<unknown>;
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
		if (Object.getPrototypeOf(fleet) !== FleetSession.prototype) {
			fleet.detach(); // Also cancels the oldest runtime's abandonment timer.
			// Replacing the roster prototype removes the automatic restore entry
			// points. A predecessor task may still settle an already-dispatched
			// start, but cannot allocate or start another slot through our roster.
			void fleet.restoreTask?.catch(() => {});
			fleet.restoreTask = undefined;
			Object.setPrototypeOf(fleet, FleetSession.prototype);
		}
		fleet.reconcileManagers();
		fleet.tryFlushUnread();
		return fleet;
	}

	private constructor(key: string, ephemeral: boolean, store: ChristinaRosterStore, binding: FleetBinding) {
		this.key = key;
		this.ephemeral = ephemeral;
		this.store = store;
		this.stageBinding(binding);
		this.roster = new ChristinaRoster(
			ChristinaRosterStore.namedSlots(store),
			(id, launchOverrides) => this.createManager(id, launchOverrides),
			() => this.binding?.changed(),
			true,
		);
	}

	private createManager(id: string, launchOverrides?: WorkerLaunchOverrides): ChristinaWorkerManager {
		if (!this.binding) throw new Error(RELOADING);
		const wake = (payload: ChristinaWorkerEventPayload) => {
			const notice = this.forwardingUnread?.payload === payload ? payload : this.withoutOutputReference(payload);
			if (this.recordUnread(id, manager, notice)) this.deliverWorkerWake(id, manager, notice);
		};
		Object.defineProperty(wake, MANAGER_UNREAD_HOOK, { value: true });
		const manager = this.binding.make(id, {
			onWakeup: wake,
			onRunCompletion: this.runCompletionHook(id, () => manager),
			onStateChange: () => this.binding?.changed(),
		}, launchOverrides);
		return manager;
	}

	private deliverWorkerWake(id: string, manager: ChristinaWorkerManager, payload: ChristinaWorkerEventPayload): void {
		if (this.retired || !this.roster.owns(id, manager)) return;
		const notice = attachWorkerId(id, payload, this.roster.nameOf(id));
		if (this.binding) this.binding.wake(notice);
		else this.notices.push(notice);
	}

	private runCompletionHook(id: string, getManager: () => ChristinaWorkerManager): NonNullable<ChristinaWorkerHooks["onRunCompletion"]> {
		const settle = (payload: ChristinaWorkerEventPayload, completion?: WorkerCompletionOutput) => {
			const manager = getManager();
			if (this.retired || !this.roster.owns(id, manager)) return;
			const notice = this.withStoredOutput(id, payload, completion);
			this.saveWorkerUnread(id, notice);
			// The idle probe can finish after a reload or another run. Deliver to the
			// current binding (or buffer), without calling the combined wakeup hook.
			let delivered = false;
			return () => {
				if (delivered) return;
				delivered = true;
				this.deliverWorkerWake(id, manager, notice);
			};
		};
		Object.defineProperty(settle, RUN_COMPLETION_HOOK, { value: true });
		return settle;
	}

	private reconcileManagers(): void {
		ChristinaRoster.adopt(
			this.roster,
			(id, launchOverrides) => this.createManager(id, launchOverrides),
			ChristinaRosterStore.namedSlots(this.store),
		);
		for (const manager of this.roster.managers()) {
			const { workerId } = manager;
			const { hooks } = manager as unknown as { hooks?: ChristinaWorkerHooks };
			if (!hooks) continue;
			if (!hooks.onRunCompletion || !Object.hasOwn(hooks.onRunCompletion, RUN_COMPLETION_HOOK)) {
				hooks.onRunCompletion = this.runCompletionHook(workerId, () => manager);
			}
			const wake = hooks.onWakeup;
			if (!wake || Object.hasOwn(wake, MANAGER_UNREAD_HOOK)) continue;
			const wrapped = (payload: ChristinaWorkerEventPayload) => {
				const notice = this.withoutOutputReference(payload);
				if (!this.recordUnread(workerId, manager, notice)) return;
				const enclosing = this.forwardingUnread;
				this.forwardingUnread = { manager, payload: notice };
				try { wake.call(hooks, notice); }
				finally { this.forwardingUnread = enclosing; }
			};
			Object.defineProperty(wrapped, MANAGER_UNREAD_HOOK, { value: true });
			hooks.onWakeup = wrapped;
		}
	}

	private outputStorage(): ChristinaOutputStore {
		// A retained predecessor store keeps its original lease and prototype.
		const archive = this.store.archiveDirectory;
		if (archive) return new ChristinaOutputStore(archive);
		this.store.assertOpen();
		return new ChristinaOutputStore(dirname((this.store as unknown as { dir: string }).dir));
	}

	getOutput(workerId: string, outputId: string): WorkerOutput | undefined {
		this.roster.row(workerId);
		return this.outputStorage().getOutput(workerId, outputId);
	}

	getLatestOutput(workerId: string): WorkerOutputSummary | undefined {
		this.roster.row(workerId);
		return this.outputStorage().getLatestOutput(workerId);
	}

	private withoutOutputReference<T extends ChristinaWorkerEventPayload>(payload: T): T {
		if (payload.eventType !== "worker_finished") return payload;
		// A retained manager may still report a preview without supplying source text.
		// Never turn that preview, or a reference from another archive, into an output ID.
		const legacy = payload as T & { outputId?: string; totalLength?: number; untrustedPreview?: unknown };
		const { outputId, totalLength, untrustedPreview, ...event } = legacy;
		if (!payload.hasTextOutput && outputId === undefined && totalLength === undefined && untrustedPreview === undefined) return payload;
		return {
			...event,
			summary: payload.hasTextOutput
				? `Worker finished in ${payload.elapsedSeconds}s. No full report is available for this completion; inspect the session tree and nodes.`
				: payload.summary,
			nextActions: (payload.nextActions ?? []).filter(action => !Object.hasOwn(action.args ?? {}, "outputId")),
		} as T;
	}

	private withStoredOutput(id: string, payload: ChristinaWorkerEventPayload, completion?: WorkerCompletionOutput): ChristinaWorkerEventPayload {
		if (payload.eventType === "worker_finished" && payload.hasTextOutput && completion) {
			try {
				const { outputId, totalLength } = this.outputStorage().persist(id, completion);
				const reference = { outputId, totalLength };
				return {
					...payload, ...reference,
					nextActions: [
						{ tool: "christina_status", args: { workerId: id, view: "output", outputId } },
						...payload.nextActions,
					],
				};
			} catch (error) {
				const detail = `Failed to save christina worker ${id} output: ${error instanceof Error ? error.message : String(error)}`;
				try {
					if (this.binding?.reportUnreadError) this.binding.reportUnreadError(detail);
					else process.emitWarning(detail);
				} catch { /* The terminal event still needs to reach the owner. */ }
			}
		}
		return this.withoutOutputReference(payload);
	}

	private unreadStorage(): ChristinaUnreadEvents {
		return this.unreadEvents ??= ChristinaUnreadEvents.open(this.store);
	}

	private recordUnread(id: string, manager: ChristinaWorkerManager, payload: ChristinaWorkerEventPayload): boolean {
		if (this.retired || !this.roster.owns(id, manager)) return false;
		if (this.forwardingUnread?.manager === manager && this.forwardingUnread.payload === payload) return true;
		this.saveWorkerUnread(id, payload);
		return true;
	}

	private saveWorkerUnread(id: string, payload: ChristinaWorkerEventPayload): void {
		const message = serializeChristinaJson(attachWorkerId(id, payload, this.roster.nameOf(id)));
		this.enqueueUnread({ id: randomUUID(), workerId: id, message, createdAt: Date.now() });
		this.tryFlushUnread();
	}

	private enqueueUnread(event: ChristinaUnreadEvent): void {
		const pending = this.pendingUnread ??= new Map();
		if (!pending.has(event.id)) pending.set(event.id, event);
	}

	/** A proven handoff uses the destination's identity, including its name if one survived import. */
	remapWorkerNotice(notice: ChristinaWorkerNoticeEvent, workerId: string): ChristinaWorkerNoticeEvent {
		const remapped = attachWorkerId(workerId, notice, this.roster.nameOf(workerId));
		if (workerId === notice.workerId || !("nextActions" in remapped) || !remapped.nextActions) return remapped;
		return {
			...remapped,
			nextActions: remapped.nextActions.map(action => action.args?.workerId === notice.workerId
				? { ...action, args: { ...action.args, workerId } }
				: action),
		};
	}

	/** Import buffered notices across a proven store handoff without losing unread durability. */
	importNoticesFrom(
		sourceKey: string,
		notices: readonly ChristinaNoticeEvent[],
		batchId?: string,
	): ChristinaNoticeImportResult {
		let batch = noticeImportBatches.get(notices);
		if (!batch || (batchId !== undefined && batchId !== batch.id)) {
			batch = { id: batchId ?? randomUUID(), createdAt: Date.now() };
			noticeImportBatches.set(notices, batch);
		}
		const known = new Set(this.store.ids());
		const entries = notices.map((notice, index): ChristinaNoticeImportEntry => {
			if (!isChristinaWorkerNoticeEvent(notice)) return { index, status: "ignored" };
			const sourceWorkerId = notice.workerId;
			const workerId = sourceKey === this.key
				? sourceWorkerId
				: this.store.importedWorkerId?.(sourceKey, sourceWorkerId);
			if (!workerId || !known.has(workerId)) return { index, sourceWorkerId, status: "unmapped" };
			let remapped = this.remapWorkerNotice(notice, workerId);
			if (remapped.eventType === "worker_finished") {
				const { outputId } = remapped;
				let output: WorkerOutput | undefined;
				if (outputId) {
					try { output = this.outputStorage().getOutput(workerId, outputId); }
					catch { /* An unavailable report does not block importing the notice itself. */ }
				}
				if (!output) remapped = this.withoutOutputReference(remapped);
			}
			const eventId = "handoff-" + createHash("sha256")
				.update(JSON.stringify([sourceKey, batch.id, index, sourceWorkerId]))
				.digest("hex");
			this.enqueueUnread({
				id: eventId,
				workerId,
				message: serializeChristinaJson(remapped),
				createdAt: batch.createdAt,
			});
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

	takeNotices(): ChristinaNoticeEvent[] {
		return this.notices.splice(0).map(notice =>
			notice.eventType === "worker_finished" && !notice.outputId ? this.withoutOutputReference(notice) : notice);
	}

	/** Transfer any notices already waiting for foreground compaction/tree navigation. */
	hold(notices: readonly ChristinaNoticeEvent[]): void { this.notices.push(...notices); }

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
		// Unblock an old, detached restore task so it can exit without retrying.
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
