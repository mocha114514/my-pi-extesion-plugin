import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSharedLifecycle, type SessionStateFallbackRecord } from "./foreground-lifecycle.ts";

export const SESSION_STATE_ENTRY = "mpep-christina-mode-state";

export interface SessionChristinaStateEntry {
	enabled: boolean;
}

/**
 * Determine whether a foreground session should start in christina mode.
 * Explicit per-session state always takes precedence over the long-term default.
 */
export function resolveInitialChristinaEnabled(
	sessionState: boolean | undefined,
	defaultEnabled: boolean,
): boolean {
	return sessionState !== undefined ? sessionState : defaultEnabled;
}

interface SessionChristinaStateLookup {
	value: boolean | undefined;
	needsPersistence: boolean;
}

/**
 * Normalize a process-global session-state fallback entry (including legacy bare
 * booleans retained across a live `/reload` upgrade from an earlier build) into
 * the structured `SessionStateFallbackRecord` matching the host Pi's rollback
 * semantics.
 */
export function getNormalizedSessionFallback(
	sessionId: string | undefined,
	hostRollsBackFailedAppend: boolean,
): SessionStateFallbackRecord | undefined {
	if (!sessionId) return undefined;
	const map = getSharedLifecycle().sessionStateFallback;
	const raw = map.get(sessionId);
	if (raw === undefined) return undefined;
	if (typeof raw === "boolean") {
		const migrated: SessionStateFallbackRecord = {
			enabled: raw,
			unsafeLegacyLeaf: !hostRollsBackFailedAppend,
			unsafeSessionWide: !hostRollsBackFailedAppend,
		};
		map.set(sessionId, migrated);
		return migrated;
	}
	if (raw && typeof raw.enabled === "boolean") {
		if (raw.unsafeLegacyLeaf && Array.isArray(raw.failedEntryIds)) {
			for (const id of raw.failedEntryIds) {
				if (typeof id === "string" && id) {
					recordUnsafeLegacyLeafId(sessionId, id);
				}
			}
		}
		return raw;
	}
	return undefined;
}

/**
 * Record an unsaved Pi 0.85.1 entry ID in the session-scoped hazard set so it
 * survives subsequent successful retries on other persisted branches.
 */
export function recordUnsafeLegacyLeafId(sessionId: string | undefined, leafId: string): void {
	if (!sessionId || !leafId) return;
	const map = getSharedLifecycle().unsafeLegacyLeafIdsBySession;
	let set = map.get(sessionId);
	if (!set) {
		set = new Set<string>();
		map.set(sessionId, set);
	}
	set.add(leafId);
}

/** `null` is an observed empty branch; `undefined` means the host could not
 * establish which leaf was current. Only the former is safe to compare. */
export function readSessionLeaf(ctx: ExtensionContext | undefined): string | null | undefined {
	try {
		const leaf = ctx?.sessionManager.getLeafId?.();
		return leaf === null || (typeof leaf === "string" && leaf.length > 0) ? leaf : undefined;
	} catch { return undefined; }
}

/**
 * Determine whether appending to the current branch on Pi 0.85.1 would attach
 * a child to an unsaved in-memory entry created by an earlier failed append.
 * Checks both the active fallback record AND the durable session-scoped set of
 * failed entry IDs so navigating (`/tree`) back to a previously failed node
 * remains guarded even after a later write succeeded on a persisted branch.
 */
export function isCurrentBranchUnsafeLegacy(
	sessionId: string | undefined,
	record: SessionStateFallbackRecord | undefined,
	ctx: ExtensionContext | undefined,
): boolean {
	if (record?.unsafeLegacyLeaf && record.unsafeSessionWide) {
		return true;
	}
	const failedSet = new Set<string>();
	if (sessionId) {
		const tracked = getSharedLifecycle().unsafeLegacyLeafIdsBySession.get(sessionId);
		if (tracked) {
			for (const id of tracked) failedSet.add(id);
		}
	}
	if (record?.unsafeLegacyLeaf && record.failedEntryIds) {
		for (const id of record.failedEntryIds) failedSet.add(id);
	}
	if (failedSet.size === 0) {
		return Boolean(record?.unsafeLegacyLeaf);
	}
	if (!ctx) return true;
	try {
		const branch = ctx.sessionManager.getBranch?.();
		if (!branch) return true; // A leaf alone cannot rule out an unsafe ancestor.
		for (const entry of branch) {
			const id = (entry as { id?: unknown } | undefined)?.id;
			if (typeof id === "string" && failedSet.has(id)) {
				return true;
			}
		}
		const leafId = ctx.sessionManager.getLeafId?.();
		if (typeof leafId === "string" && failedSet.has(leafId)) {
			return true;
		}
		return false;
	} catch {
		return true;
	}
}

export function readSessionChristinaState(
	ctx: ExtensionContext,
	sessionId: string | undefined,
	hostRollsBackFailedAppend: boolean,
): SessionChristinaStateLookup {
	// If an earlier write for this exact session failed in this process:
	// - Migrate any legacy bare-boolean record first so both reads and writes
	//   observe the same normalized semantics after a live `/reload` upgrade.
	// - On Pi >= 1.5 (`unsafeLegacyLeaf: false`), SessionManager rolled back the
	//   in-memory leaf, so retrying `appendEntry()` once storage recovers is safe.
	// - On Pi 0.85.1 (`unsafeLegacyLeaf: true`), allow retrying ONLY when the
	//   current branch no longer contains any unsaved failed entry (e.g. after `/tree`).
	const fallback = getNormalizedSessionFallback(sessionId, hostRollsBackFailedAppend);
	if (fallback) {
		const blockedOnBranch = isCurrentBranchUnsafeLegacy(sessionId, fallback, ctx);
		return { value: fallback.enabled, needsPersistence: !blockedOnBranch };
	}
	try {
		// Read session entries in append order (rather than only the active tree
		// branch) because christina mode is a session-level toggle: disabling it and
		// navigating to a sibling branch must not resurrect an older `enabled: true`
		// entry on reload.
		const entries = ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i] as { type?: unknown; customType?: unknown; data?: unknown } | undefined;
			if (entry?.type === "custom" && entry.customType === SESSION_STATE_ENTRY) {
				const data = entry.data as Partial<SessionChristinaStateEntry> | undefined;
				if (typeof data?.enabled === "boolean") {
					return { value: data.enabled, needsPersistence: false };
				}
			}
		}
	} catch {
		// Fall back to long-term preference if session entries cannot be inspected.
	}
	return { value: undefined, needsPersistence: true };
}
