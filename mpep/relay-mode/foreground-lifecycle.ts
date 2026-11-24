import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSigintCleanup } from "../shared/sigint.ts";
import { FleetSession } from "./fleet-session.ts";
import { buildWorkerSessionKey } from "./paths.ts";
import { ReloadWatch } from "./reload-watch.ts";
import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit } from "./worker/disposal.ts";
import type { RelayWorkerManager } from "./worker/manager.ts";

export const LAUNCH_CWD = process.cwd();
const RETIRING_SLOT = Symbol.for("mpep.relay-mode.retiring.v1");
const FOREGROUND_VALIDITY_CHECK_MS = 1_000;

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
	context?: ExtensionContext;
	validityTimer?: ReturnType<typeof setInterval>;
	onInvalidated?: () => void;
	reloadWatch?: ReloadWatch;
	activation?: { persistEntry: boolean; key?: string };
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
	sessionId?: string;
	activation?: ForegroundOwner["activation"];
}

interface SharedLifecycleState {
	owner?: ForegroundOwner;
	fleet?: FleetSession;
	lateReload?: ParkedFleet;
	retiring: Set<RelayWorkerManager>;
	retiringFleets: Map<string, Promise<void>>;
	retiringForegrounds: Map<Promise<void>, Pick<ForegroundOwner, "sessionManager" | "sessionId">>;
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
			retiringForegrounds: new Map(),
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
		if (!state.retiringForegrounds) state.retiringForegrounds = new Map();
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

export function getForegroundSessionId(manager: ForegroundOwner["sessionManager"]): string {
	return manager.getSessionId() || `pid-${process.pid}`;
}

function foregroundIsObsolete(owner: ForegroundOwner): boolean {
	const ctx = owner.context;
	if (!owner.runtime || !ctx) return false;
	try {
		return ctx.mode !== "tui" || !ctx.hasUI || ctx.sessionManager !== owner.sessionManager ||
			getForegroundSessionId(owner.sessionManager) !== owner.sessionId;
	} catch (error) {
		// SDK dispose() invalidates the context without firing session_shutdown.
		// An unrelated error from a custom context is not proof of invalidation.
		return error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.");
	}
}

function reapObsoleteForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner || !foregroundIsObsolete(owner)) return;
	owner.onInvalidated?.();
	if (state.owner === owner) {
		if (state.fleet) void retireFleet(state.fleet, false, false, owner);
		releaseForeground(owner);
	}
}

function observeForeground(owner: ForegroundOwner, ctx: ExtensionContext): void {
	owner.context = ctx;
	// SDK dispose() does not emit session_shutdown. Check the guarded context
	// even if nothing else attempts to claim this foreground afterwards.
	owner.validityTimer = setInterval(() => reapObsoleteForeground(owner), FOREGROUND_VALIDITY_CHECK_MS);
	owner.validityTimer.unref?.();
}

function clearForegroundObservation(owner: ForegroundOwner): void {
	clearInterval(owner.validityTimer);
	owner.validityTimer = undefined;
	owner.context = undefined;
	owner.onInvalidated = undefined;
}

export function claimForeground(ctx: ExtensionContext, runtime: symbol, reload: boolean): ForegroundOwner | undefined {
	if (!ctx.hasUI || ctx.mode !== "tui") return undefined;
	const state = getSharedLifecycle();
	const sessionManager = ctx.sessionManager;
	const sessionId = getForegroundSessionId(sessionManager);
	state.owner?.reloadWatch?.expireIfDue?.();
	if (state.owner) reapObsoleteForeground(state.owner);
	const owner = state.owner;
	const parked = state.lateReload;
	const parkedMatchesSession = parked?.sessionManager === sessionManager && parked.sessionId === sessionId;
	const currentKey = () => buildWorkerSessionKey(sessionId, sessionManager.getSessionFile(), state.ephemeralTokens.get(sessionId));
	if (!owner) {
		const claimed: ForegroundOwner = { sessionManager, sessionId, runtime };
		if (reload && parkedMatchesSession && parked.activation && parked.key === currentKey() &&
			(parked.activation.key === undefined || parked.activation.key === parked.key)) {
			claimed.activation = parked.activation;
		}
		state.owner = claimed;
		observeForeground(claimed, ctx);
		return claimed;
	}
	if (owner.sessionManager !== sessionManager || owner.sessionId !== sessionId) return undefined;
	if (owner.runtime === runtime) return owner;
	if (!reload || owner.runtime !== undefined) return undefined;
	if (owner.activation) {
		// A reused manager can now describe a different archive. Older live
		// owners have no activation key, so fall back to their retained fleet.
		const activationKey = owner.activation.key ?? state.fleet?.key ?? (parkedMatchesSession ? parked.key : undefined);
		if (activationKey !== currentKey()) owner.activation = undefined;
	}
	owner.runtime = runtime;
	observeForeground(owner, ctx);
	return owner;
}

export function releaseForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner) return;
	owner.runtime = undefined;
	clearForegroundObservation(owner);
	owner.reloadWatch?.finish();
	owner.reloadWatch = undefined;
	owner.releasePromptGate?.();
	owner.releasePromptGate = undefined;
	state.owner = undefined;
}

export function suspendForeground(owner: ForegroundOwner): void {
	owner.runtime = undefined;
	clearForegroundObservation(owner);
	owner.reloadWatch?.finish();
	owner.reloadWatch = new ReloadWatch(() => {
		const shared = getSharedLifecycle();
		if (shared.owner !== owner || owner.runtime !== undefined) return;
		const fleet = shared.fleet;
		// Release the obsolete manager identity even when a disabled/parked
		// runtime had no live fleet, or when async teardown cannot finish.
		releaseForeground(owner);
		const parked = shared.lateReload;
		if (fleet) void parkFleet(fleet, owner);
		else if (owner.activation && parked && parked.key === owner.activation.key &&
			parked.sessionManager === owner.sessionManager && parked.sessionId === owner.sessionId) {
			parked.activation = owner.activation;
		}
	});
}

export function pendingFleetHandoff(key: string, owner: ForegroundOwner): ParkedFleet | undefined {
	const parked = getSharedLifecycle().lateReload;
	return parked?.key === key && (!parked.sessionManager || belongsToForeground(parked, owner)) ? parked : undefined;
}

function belongsToForeground(record: Pick<ParkedFleet, "sessionManager" | "sessionId">, owner: ForegroundOwner): boolean {
	return record.sessionManager === owner.sessionManager && (!record.sessionId || record.sessionId === owner.sessionId);
}

export function departingHandoff(owner: ForegroundOwner, keys: ReadonlySet<string>): ParkedFleet | undefined {
	const parked = getSharedLifecycle().lateReload;
	if (!parked) return undefined;
	// The oldest handoff shape only identifies the store, never the foreground.
	return (parked.sessionManager ? belongsToForeground(parked, owner) : keys.has(parked.key)) ? parked : undefined;
}

/** A path/key migration must not open a new store while this foreground's
 * old writers or their lease are still live. Unrelated keys can proceed. */
export function pendingForegroundStop(owner: ForegroundOwner, keys: ReadonlySet<string>): Promise<void> | undefined {
	const shared = getSharedLifecycle();
	const stops = new Set<Promise<void>>();
	for (const key of keys) {
		const stop = shared.retiringFleets.get(key);
		if (stop) stops.add(stop);
	}
	for (const [stop, departing] of shared.retiringForegrounds) {
		if (departing.sessionManager === owner.sessionManager && departing.sessionId === owner.sessionId) stops.add(stop);
	}
	const parked = departingHandoff(owner, keys);
	if (parked) stops.add(parked.stopped);
	return stops.size ? Promise.all(stops).then(() => undefined) : undefined;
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
	if (typeof fleet.listUnread === "function") return fleet;
	const state = getSharedLifecycle();
	if (state.exitListener) process.off("exit", state.exitListener);
	state.unregisterSigint?.();
	state.exitListener = undefined;
	state.unregisterSigint = undefined;
	FleetSession.adopt(fleet, LAUNCH_CWD);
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
export function retireFleet(fleet: FleetSession, sync: boolean, keepArchive = false, owner?: ForegroundOwner): {
	disposal: Promise<void>;
	stopped: Promise<void>;
} {
	const state = getSharedLifecycle();
	if (state.fleet === fleet) {
		owner ??= state.owner;
		state.fleet = undefined;
	}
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
	if (owner) state.retiringForegrounds.set(stopped, { sessionManager: owner.sessionManager, sessionId: owner.sessionId });
	void stopped.then(() => {
		if (state.retiringFleets.get(fleet.key) === stopped) state.retiringFleets.delete(fleet.key);
		state.retiringForegrounds.delete(stopped);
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
	const activation = owner.activation;
	const { disposal, stopped } = retireFleet(fleet, false, true, owner);
	getSharedLifecycle().lateReload = {
		key: fleet.key, ids, notices, stopped,
		sessionManager: owner.sessionManager, sessionId: owner.sessionId,
		activation: !activation?.key || activation.key === fleet.key ? activation : undefined,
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
