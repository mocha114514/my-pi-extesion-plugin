import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSigintCleanup } from "../shared/sigint.ts";
import { FleetSession } from "./fleet-session.ts";
import { buildWorkerSessionKey } from "./paths.ts";
import { ReloadWatch } from "./reload-watch.ts";
import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit } from "./worker/disposal.ts";
import type { RelayWorkerManager } from "./worker/manager.ts";

export const LAUNCH_CWD = process.cwd();
const RETIRING_SLOT = Symbol.for("mpep.relay-mode.retiring.v1");

export interface SessionStateFallbackRecord {
	enabled: boolean;
	/**
	 * True on Pi 0.85.1 where a failed `appendEntry()` advances the in-memory
	 * `leafId` without rolling it back. Retrying `appendEntry()` onto a branch
	 * containing that unsaved leaf would persist a child whose parent does not
	 * exist on disk and disconnect the saved conversation.
	 */
	unsafeLegacyLeaf: boolean;
	/**
	 * Specific unsaved in-memory entry IDs created by failed appends on Pi 0.85.1.
	 * If the user later navigates (`/tree`) back to a persisted ancestor or
	 * sibling branch that does not contain any of these IDs, writing is safe again.
	 */
	failedEntryIds?: string[];
	/**
	 * True when a failed legacy append could not capture a specific unsaved leaf
	 * ID (e.g. migrated from an older bare-boolean fallback record), conservatively
	 * blocking retries for this session on Pi 0.85.1.
	 */
	unsafeSessionWide?: boolean;
}

export interface ForegroundOwner {
	readonly sessionManager: ExtensionContext["sessionManager"];
	readonly sessionId: string;
	runtime?: symbol;
	reloadWatch?: ReloadWatch;
	activation?: { persistEntry: boolean };
	releasePromptGate?: () => void;
	legacyFallbackPending?: boolean;
}

interface ParkedFleet {
	key: string;
	ids?: string[];
	notices: string[];
	stopped: Promise<void>;
	// The predecessor did not record the manager. For its record only, the
	// storage key is the best available identity.
	sessionManager?: ForegroundOwner["sessionManager"];
	activation?: ForegroundOwner["activation"];
}

interface SharedLifecycleState {
	owner?: ForegroundOwner;
	fleet?: FleetSession;
	lateReload?: ParkedFleet;
	retiring: Set<RelayWorkerManager>;
	retiringFleets: Map<string, Promise<void>>;
	preservedEphemeralKeys: Set<string>;
	ephemeralTokens: Map<string, string>;
	sessionStateFallback: Map<string, SessionStateFallbackRecord | boolean>;
	/**
	 * Track unsaved Pi 0.85.1 leaf entry IDs independently from
	 * `sessionStateFallback` so that a successful retry on another persisted
	 * branch clears the pending value while still remembering the broken
	 * in-memory entry ID if the user navigates back to it via `/tree`.
	 */
	unsafeLegacyLeafIdsBySession: Map<string, Set<string>>;
	preservedPendingToolsBySession: Map<string, Set<string>>;
	activeEphemeralKey: string | undefined;
	exitListener: (() => void) | undefined;
	unregisterSigint: (() => void) | undefined;
}

const globals = globalThis as unknown as Record<symbol, unknown>;

export function getSharedLifecycle(): SharedLifecycleState {
	let state = globals[RETIRING_SLOT] as SharedLifecycleState | undefined;
	if (!state) {
		state = {
			fleet: undefined,
			retiring: new Set<RelayWorkerManager>(),
			retiringFleets: new Map(),
			preservedEphemeralKeys: new Set<string>(),
			ephemeralTokens: new Map<string, string>(),
			sessionStateFallback: new Map<string, SessionStateFallbackRecord | boolean>(),
			unsafeLegacyLeafIdsBySession: new Map<string, Set<string>>(),
			preservedPendingToolsBySession: new Map<string, Set<string>>(),
			activeEphemeralKey: undefined,
			exitListener: undefined,
			unregisterSigint: undefined,
		};
		globals[RETIRING_SLOT] = state;
	} else {
		// A live upgrade may inherit the singleton implementation's exit handler.
		// It does not know about fleets; replace it before assigning any new children.
		if (Object.prototype.hasOwnProperty.call(state, "active")) {
			if (state.exitListener) process.off("exit", state.exitListener);
			state.unregisterSigint?.();
			state.exitListener = undefined;
			state.unregisterSigint = undefined;
			Reflect.deleteProperty(state, "active");
			if (state.retiring.size || state.preservedEphemeralKeys?.size) attachGlobalSignalHandlers();
		}
		if (!state.retiringFleets) state.retiringFleets = new Map();
		if (!state.preservedEphemeralKeys) state.preservedEphemeralKeys = new Set<string>();
		if (!state.ephemeralTokens) state.ephemeralTokens = new Map<string, string>();
		if (!state.sessionStateFallback) state.sessionStateFallback = new Map<string, SessionStateFallbackRecord | boolean>();
		if (!state.unsafeLegacyLeafIdsBySession) {
			state.unsafeLegacyLeafIdsBySession = new Map<string, Set<string>>();
			// Live-upgrade migration: seed the new hazard map from any structured
			// fallback records already retained in `sessionStateFallback` before
			// any read or retry can overwrite or delete them.
			for (const [sid, raw] of state.sessionStateFallback) {
				if (raw && typeof raw === "object" && Array.isArray(raw.failedEntryIds) && raw.failedEntryIds.length > 0) {
					state.unsafeLegacyLeafIdsBySession.set(sid, new Set(raw.failedEntryIds));
				}
			}
		}
		if (!state.preservedPendingToolsBySession) state.preservedPendingToolsBySession = new Map<string, Set<string>>();
	}
	return state;
}

export function claimForeground(ctx: ExtensionContext, runtime: symbol, reload: boolean): ForegroundOwner | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;
	const state = getSharedLifecycle();
	const sessionManager = ctx.sessionManager;
	const sessionId = sessionManager.getSessionId() || `pid-${process.pid}`;
	const owner = state.owner;
	if (!owner) {
		const parked = state.lateReload;
		const activation = reload && parked?.sessionManager === sessionManager ? parked.activation : undefined;
		return state.owner = { sessionManager, sessionId, runtime, activation };
	}
	if (owner.sessionManager !== sessionManager || owner.sessionId !== sessionId) return undefined;
	if (owner.runtime === runtime) return owner;
	if (!reload || owner.runtime !== undefined) return undefined;
	owner.runtime = runtime;
	return owner;
}

export function releaseForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner) return;
	owner.runtime = undefined;
	owner.reloadWatch?.finish();
	owner.reloadWatch = undefined;
	owner.releasePromptGate?.();
	owner.releasePromptGate = undefined;
	state.owner = undefined;
}

export function suspendForeground(owner: ForegroundOwner): void {
	owner.runtime = undefined;
	owner.reloadWatch?.finish();
	owner.reloadWatch = new ReloadWatch(() => {
		const shared = getSharedLifecycle();
		if (shared.owner !== owner || owner.runtime !== undefined) return;
		const fleet = shared.fleet;
		// Release the obsolete manager identity even when a disabled/parked
		// runtime had no live fleet, or when async teardown cannot finish.
		releaseForeground(owner);
		if (fleet) void parkFleet(fleet, owner);
		else if (shared.lateReload?.sessionManager === owner.sessionManager) {
			shared.lateReload.activation = owner.activation;
		}
	});
}

export function pendingFleetHandoff(key: string, owner: ForegroundOwner): ParkedFleet | undefined {
	const parked = getSharedLifecycle().lateReload;
	return parked?.key === key && (!parked.sessionManager || parked.sessionManager === owner.sessionManager)
		? parked : undefined;
}

/** Do not make a host session hook depend on indefinite OS/lease recovery.
 * Timing out never cancels the actual observation or unlocks the store. */
export async function waitForForegroundStop(stopped: Promise<void>, timeout = 1_000): Promise<boolean> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			stopped.then(() => true, () => false),
			new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeout); }),
		]);
	} finally { clearTimeout(timer); }
}

export function adoptRetainedFleet(fleet: FleetSession): FleetSession {
	if (typeof fleet.restore === "function") return fleet;
	const state = getSharedLifecycle();
	if (state.exitListener) process.off("exit", state.exitListener);
	state.unregisterSigint?.();
	state.exitListener = undefined;
	state.unregisterSigint = undefined;
	FleetSession.adopt(fleet);
	attachGlobalSignalHandlers();
	return fleet;
}

function forgetEphemeralKey(state: SharedLifecycleState, key: string): void {
	if (state.lateReload?.key === key) state.lateReload = undefined;
	for (const [sessionId, token] of state.ephemeralTokens) {
		if (buildWorkerSessionKey(sessionId, undefined, token) === key) state.ephemeralTokens.delete(sessionId);
	}
}

export function purgePreservedEphemeralKeys(keepKey?: string): void {
	const state = getSharedLifecycle();
	for (const key of [...state.preservedEphemeralKeys]) {
		if (keepKey && key === keepKey) continue;
		if (cleanupPreservedEphemeralWorkerDir(key, LAUNCH_CWD)) {
			state.preservedEphemeralKeys.delete(key);
			forgetEphemeralKey(state, key);
		}
	}
}

export function maybeDetachGlobalSignalHandlers(): void {
	const state = getSharedLifecycle();
	if (
		state.fleet ||
		state.retiring.size > 0 ||
		state.retiringFleets.size > 0 ||
		state.preservedEphemeralKeys.size > 0 ||
		!state.exitListener
	) {
		return;
	}
	const listener = state.exitListener;
	state.exitListener = undefined;
	process.off("exit", listener);
	state.unregisterSigint?.();
	state.unregisterSigint = undefined;
}

function trackGlobalRetiringWorker(target: RelayWorkerManager): void {
	const state = getSharedLifecycle();
	if (target.isCleanupCompleted()) {
		state.retiring.delete(target);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
		return;
	}
	state.retiring.add(target);
	attachGlobalSignalHandlers();
	target.onCleanupComplete(() => {
		state.retiring.delete(target);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
	});
}

/** Disposal may return before the OS confirms exit. Only `stopped` lets a
 * successor reopen the same store; ordinary shutdown can return earlier. */
export function retireFleet(fleet: FleetSession, sync: boolean, keepArchive = false): {
	disposal: Promise<void>;
	stopped: Promise<void>;
} {
	const state = getSharedLifecycle();
	if (state.fleet === fleet) state.fleet = undefined;
	const managers = adoptRetainedFleet(fleet).retire();
	if (fleet.ephemeral) {
		// Record the exact archive generation before giving up ownership.
		if (!keepArchive) recordEphemeralRosterCleanupOnExit(fleet.key, LAUNCH_CWD);
		state.preservedEphemeralKeys.add(fleet.key);
		if (keepArchive) state.activeEphemeralKey = fleet.key;
		else if (state.activeEphemeralKey === fleet.key) state.activeEphemeralKey = undefined;
	}
	const stopped = fleet.waitForRelease(managers);
	state.retiringFleets.set(fleet.key, stopped);
	void stopped.then(() => {
		if (state.retiringFleets.get(fleet.key) === stopped) state.retiringFleets.delete(fleet.key);
		purgePreservedEphemeralKeys(state.activeEphemeralKey);
		maybeDetachGlobalSignalHandlers();
	});
	for (const manager of managers) trackGlobalRetiringWorker(manager);
	if (sync) {
		for (const manager of managers) manager.dispose(true, { preserveEphemeralDir: keepArchive });
		return { disposal: Promise.resolve(), stopped };
	}
	const disposal = Promise.allSettled(managers.map(async manager => {
		await manager.disposeAsync({ preserveEphemeralDir: keepArchive });
	})).then(() => undefined);
	return { disposal, stopped };
}

/** A failed or abandoned hot handoff is not a real session exit. Keep its
 * archives and desired membership available for a later same-session reload. */
export function parkFleet(fleet: FleetSession, owner: ForegroundOwner): Promise<void> {
	adoptRetainedFleet(fleet);
	const previous = pendingFleetHandoff(fleet.key, owner);
	// An attempt that never committed does not replace the original intent.
	// Preserve its notices as well as any newly buffered by this binding.
	const ids = previous ? previous.ids : fleet.handoffIds();
	const notices = [...(previous?.notices ?? []), ...fleet.takeNotices()];
	const { disposal, stopped } = retireFleet(fleet, false, true);
	getSharedLifecycle().lateReload = {
		key: fleet.key, ids, notices, stopped,
		sessionManager: owner.sessionManager, activation: owner.activation,
	};
	return disposal;
}

function disposeAllGlobalWorkersSync(): void {
	const state = getSharedLifecycle();
	if (state.fleet) void retireFleet(state.fleet, true);
	for (const key of state.preservedEphemeralKeys) recordEphemeralRosterCleanupOnExit(key, LAUNCH_CWD);
	for (const manager of [...state.retiring]) manager.dispose(true);
	state.activeEphemeralKey = undefined;
	state.ephemeralTokens.clear();
	state.sessionStateFallback.clear();
	purgePreservedEphemeralKeys();
	maybeDetachGlobalSignalHandlers();
}

export function attachGlobalSignalHandlers(): void {
	const state = getSharedLifecycle();
	if (state.exitListener) return;
	const listener = () => disposeAllGlobalWorkersSync();
	state.exitListener = listener;
	process.on("exit", listener);
	state.unregisterSigint = registerSigintCleanup(listener);
}
