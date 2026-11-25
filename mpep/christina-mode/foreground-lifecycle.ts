import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerSigintCleanup } from "../shared/sigint.ts";
import { FleetSession } from "./fleet-session.ts";
import { buildWorkerSessionKey } from "./paths.ts";
import { ReloadWatch } from "./reload-watch.ts";
import { cleanupPreservedEphemeralWorkerDir, recordEphemeralRosterCleanupOnExit } from "./worker/disposal.ts";
import type { ChristinaWorkerManager } from "./worker/manager.ts";

export const LAUNCH_CWD = process.cwd();
const RETIRING_SLOT = Symbol.for("mpep.christina-mode.retiring.v1");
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
	// Optional only for an owner retained from an older extension generation.
	storageKey?: string;
	runtime?: symbol;
	context?: ExtensionContext;
	validityTimer?: ReturnType<typeof setInterval>;
	onInvalidated?: (reason: "pause" | "exit") => void;
	reloadWatch?: ReloadWatch;
	activation?: { persistEntry: boolean; key?: string };
	releasePromptGate?: () => void;
	legacyFallbackPending?: boolean;
}

export interface ParkedFleet {
	key: string;
	ids?: string[];
	notices: string[];
	stopped: Promise<void>;
	// The predecessor did not record the manager. For its record only, the
	// storage key is the best available identity.
	sessionManager?: ForegroundOwner["sessionManager"];
	sessionId?: string;
	activation?: ForegroundOwner["activation"];
	legacyNoticeCount?: number;
	noticeBatchId?: string;
}

interface SharedLifecycleState {
	owner?: ForegroundOwner;
	fleet?: FleetSession;
	lateReload?: ParkedFleet;
	otherParkedFleets: Set<ParkedFleet>;
	managerTokens: WeakMap<ForegroundOwner["sessionManager"], { sessionId: string; token: string }>;
	retiring: Set<ChristinaWorkerManager>;
	retiringFleets: Map<string, Promise<void>>;
	retiringForegrounds: Map<Promise<void>, Pick<ForegroundOwner, "sessionManager" | "sessionId" | "storageKey">>;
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
			otherParkedFleets: new Set(),
			managerTokens: new WeakMap(),
			retiring: new Set<ChristinaWorkerManager>(),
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
		state.otherParkedFleets ??= new Set();
		state.managerTokens ??= new WeakMap();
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

/** Compare the archive the owner actually claimed, not the mutable manager's ID alone. */
export function matchesForeground(owner: ForegroundOwner, manager: ForegroundOwner["sessionManager"]): boolean {
	return manager === owner.sessionManager && getForegroundSessionId(manager) === owner.sessionId &&
		(!owner.storageKey || owner.storageKey === foregroundStorageKey(manager));
}

function ephemeralToken(manager: ForegroundOwner["sessionManager"], sessionId: string, legacyReload = false): string | undefined {
	const shared = getSharedLifecycle();
	const retained = shared.managerTokens.get(manager);
	if (retained?.sessionId === sessionId) return retained.token;
	// Predecessors kept only an ID-indexed token. Borrow it only with proof
	// that this manager used it, never solely because the IDs match.
	const legacy = shared.ephemeralTokens.get(sessionId);
	if (!legacy) return undefined;
	const owner = shared.owner;
	if (owner?.sessionManager === manager && owner.sessionId === sessionId && !owner.storageKey) return legacy;
	const key = buildWorkerSessionKey(sessionId, undefined, legacy);
	if (parkedFleets().some(record => record.key === key && record.sessionManager === manager &&
		(!record.sessionId || record.sessionId === sessionId))) return legacy;
	// 5477dec did not record a manager and cannot authorize activation intent.
	// Exact-key archive replay remains compatible on an actual reload only.
	if (legacyReload && !owner && (shared.fleet?.key === key ||
		parkedFleets().some(record => !record.sessionManager && record.key === key))) return legacy;
}

export function foregroundStorageKey(manager: ForegroundOwner["sessionManager"]): string {
	const sessionId = getForegroundSessionId(manager);
	const file = manager.getSessionFile?.();
	return buildWorkerSessionKey(sessionId, file, file ? undefined : ephemeralToken(manager, sessionId));
}

function foregroundInvalidation(owner: ForegroundOwner, ctx: ExtensionContext): "pause" | "exit" | undefined {
	try {
		if (!matchesForeground(owner, ctx.sessionManager)) return "exit";
		if (ctx.mode !== "tui" || !ctx.hasUI) return "pause";
	} catch (error) {
		// SDK dispose() invalidates the context without firing session_shutdown.
		if (error instanceof Error && error.message.startsWith("This extension ctx is stale after session replacement or reload.")) return "exit";
	}
}

function reapObsoleteForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner || !owner.runtime || !owner.context) return;
	const reason = foregroundInvalidation(owner, owner.context);
	if (!reason) return;
	owner.onInvalidated?.(reason);
	if (state.owner === owner) {
		if (state.fleet) {
			if (reason === "pause") void parkFleet(state.fleet, owner);
			else void retireFleet(state.fleet, false, false, owner);
		}
		releaseForeground(owner);
	}
}

export function watchPausedForeground(owner: ForegroundOwner, ctx: ExtensionContext, onExit: () => void): () => void {
	const timer = setInterval(() => {
		if (foregroundInvalidation(owner, ctx) !== "exit") return;
		clearInterval(timer);
		onExit();
	}, FOREGROUND_VALIDITY_CHECK_MS);
	timer.unref?.();
	return () => clearInterval(timer);
}

function observeForeground(owner: ForegroundOwner, ctx: ExtensionContext): void {
	owner.context = ctx;
	if (owner.validityTimer) return;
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
	let owner = state.owner;
	const file = sessionManager.getSessionFile?.();
	const token = file ? undefined : ephemeralToken(sessionManager, sessionId, reload);
	const currentKey = buildWorkerSessionKey(sessionId, file, token);
	if (owner?.sessionManager === sessionManager && !owner.storageKey && owner.sessionId === sessionId) {
		if (token) state.managerTokens.set(sessionManager, { sessionId, token });
		owner.storageKey = state.fleet?.key ?? owner.activation?.key ?? currentKey;
		migrateLegacySessionState(owner);
	}
	if (owner && !matchesForeground(owner, sessionManager)) {
		if (owner.runtime || owner.sessionManager !== sessionManager) return undefined;
		// The same manager changed archives during reload. Release the old
		// ownership, but leave its handoff available for a proven store import.
		if (state.fleet) void parkFleet(state.fleet, owner);
		releaseForeground(owner);
		owner = undefined;
	}
	if (owner) {
		if (owner.runtime !== runtime && (!reload || owner.runtime !== undefined)) return undefined;
		owner.runtime = runtime;
		observeForeground(owner, ctx);
		return owner;
	}

	const claimed: ForegroundOwner = { sessionManager, sessionId, runtime, storageKey: currentKey };
	const parked = pendingFleetHandoff(currentKey, claimed);
	if (parked?.sessionManager === sessionManager) {
		// 3608556 recorded the manager, but not sessionId or activation.key.
		// Both manager and exact key are required to revive an uncommitted toggle.
		if (parked.activation && (!parked.activation.key || parked.activation.key === currentKey)) claimed.activation = parked.activation;
		migrateLegacySessionState(claimed);
	} else if (reload && (parked || state.fleet?.key === currentKey)) {
		migrateLegacySessionState(claimed);
	}
	if (!file) {
		const generation = token ?? randomUUID().slice(0, 8);
		state.managerTokens.set(sessionManager, { sessionId, token: generation });
		claimed.storageKey = buildWorkerSessionKey(sessionId, undefined, generation);
	}
	state.owner = claimed;
	observeForeground(claimed, ctx);
	return claimed;
}

function moveLegacyValue<T>(map: Map<string, T>, sessionId: string, key: string): void {
	const value = map.get(sessionId);
	if (value !== undefined && !map.has(key)) map.set(key, value);
	map.delete(sessionId);
}

function migrateLegacySessionState(owner: ForegroundOwner): void {
	const { sessionId, storageKey } = owner;
	if (!storageKey || storageKey === sessionId) return;
	const shared = getSharedLifecycle();
	moveLegacyValue(shared.sessionStateFallback, sessionId, storageKey);
	moveLegacyValue(shared.unsafeLegacyLeafIdsBySession, sessionId, storageKey);
	moveLegacyValue(shared.preservedPendingToolsBySession, sessionId, storageKey);
}

export function releaseForeground(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	if (state.owner !== owner) return;
	owner.runtime = undefined;
	clearForegroundObservation(owner);
	owner.reloadWatch?.finish();
	owner.reloadWatch = undefined;
	const unpinPrompt = owner.releasePromptGate;
	owner.releasePromptGate = undefined;
	state.owner = undefined;
	try { unpinPrompt?.(); } catch { /* A host descriptor cannot keep the owner registered. */ }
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
		const parked = owner.storageKey ? pendingFleetHandoff(owner.storageKey, owner) : undefined;
		if (fleet) void parkFleet(fleet, owner);
		else if (owner.activation && parked && parked.key === owner.activation.key) {
			parked.activation = owner.activation;
		}
	});
}

function parkedFleets(): ParkedFleet[] {
	const { lateReload, otherParkedFleets } = getSharedLifecycle();
	return lateReload ? [lateReload, ...otherParkedFleets] : [...otherParkedFleets];
}

export function forgetHandoff(parked: ParkedFleet): void {
	const state = getSharedLifecycle();
	if (state.lateReload === parked) state.lateReload = undefined;
	state.otherParkedFleets.delete(parked);
}

export function clearParkedFleets(): void {
	const state = getSharedLifecycle();
	state.lateReload = undefined;
	state.otherParkedFleets.clear();
}

export function pendingLegacyNoticeCount(parked: ParkedFleet): number {
	return parked.legacyNoticeCount ?? (parked.sessionId === undefined ? parked.notices.length : 0);
}

export function pendingFleetHandoff(key: string, owner: ForegroundOwner): ParkedFleet | undefined {
	return departingHandoffs(owner, new Set([key]))[0];
}

export function parkedForeground(manager: ForegroundOwner["sessionManager"]): ForegroundOwner | undefined {
	const storageKey = foregroundStorageKey(manager);
	const owner = { sessionManager: manager, sessionId: getForegroundSessionId(manager), storageKey };
	const parked = pendingFleetHandoff(storageKey, owner);
	if (parked?.sessionManager === manager) return { ...owner, activation: parked.activation };
}

export function departingHandoffs(owner: ForegroundOwner, keys: ReadonlySet<string>): ParkedFleet[] {
	return parkedFleets().filter(parked => keys.has(parked.key) && (parked.sessionManager
		? parked.sessionManager === owner.sessionManager && (!parked.sessionId || parked.sessionId === owner.sessionId)
		: parked.key === owner.storageKey));
}

/** Drop only the departing foreground's state. Other archives can have the
 * same transcript ID (or their own paused SDK runner). */
export function forgetForegroundArchive(owner: ForegroundOwner): void {
	const state = getSharedLifecycle();
	const key = owner.storageKey;
	if (!key) return;
	for (const parked of departingHandoffs(owner, new Set([key]))) forgetHandoff(parked);
	if (state.activeEphemeralKey === key) state.activeEphemeralKey = undefined;
	if (state.preservedEphemeralKeys.has(key)) recordEphemeralRosterCleanupOnExit(key, LAUNCH_CWD);
	const token = state.managerTokens.get(owner.sessionManager);
	if (token && buildWorkerSessionKey(token.sessionId, undefined, token.token) === key) state.managerTokens.delete(owner.sessionManager);
	state.sessionStateFallback.delete(key);
	state.unsafeLegacyLeafIdsBySession.delete(key);
	state.preservedPendingToolsBySession.delete(key);
	purgePreservedEphemeralKeys(state.activeEphemeralKey);
	maybeDetachGlobalSignalHandlers();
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
		if (departing.sessionManager === owner.sessionManager && departing.sessionId === owner.sessionId &&
			(!departing.storageKey || keys.has(departing.storageKey))) stops.add(stop);
	}
	for (const parked of departingHandoffs(owner, keys)) stops.add(parked.stopped);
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
	if (typeof fleet.listUnread === "function") return FleetSession.adopt(fleet, LAUNCH_CWD);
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
	for (const [sessionId, token] of state.ephemeralTokens) {
		if (buildWorkerSessionKey(sessionId, undefined, token) === key) state.ephemeralTokens.delete(sessionId);
	}
}

export function purgePreservedEphemeralKeys(keepKey?: string): void {
	const state = getSharedLifecycle();
	for (const key of [...state.preservedEphemeralKeys]) {
		if (key === keepKey || parkedFleets().some(parked => parked.key === key)) continue;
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

function trackGlobalRetiringWorker(target: ChristinaWorkerManager): void {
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
	const managers = (typeof fleet.listUnread === "function" ? fleet : adoptRetainedFleet(fleet)).retire();
	if (fleet.ephemeral) {
		// Record the exact archive generation before giving up ownership.
		if (!keepArchive) recordEphemeralRosterCleanupOnExit(fleet.key, LAUNCH_CWD);
		state.preservedEphemeralKeys.add(fleet.key);
		if (keepArchive) state.activeEphemeralKey = fleet.key;
		else if (state.activeEphemeralKey === fleet.key) state.activeEphemeralKey = undefined;
	}
	const stopped = fleet.waitForRelease(managers);
	state.retiringFleets.set(fleet.key, stopped);
	if (owner) state.retiringForegrounds.set(stopped, {
		sessionManager: owner.sessionManager, sessionId: owner.sessionId, storageKey: owner.storageKey,
	});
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
	const state = getSharedLifecycle();
	if (previous) forgetHandoff(previous);
	if (state.lateReload) state.otherParkedFleets.add(state.lateReload);
	state.lateReload = {
		key: fleet.key, ids, notices, stopped,
		legacyNoticeCount: previous ? pendingLegacyNoticeCount(previous) : 0,
		noticeBatchId: previous?.noticeBatchId,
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
	clearParkedFleets();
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
