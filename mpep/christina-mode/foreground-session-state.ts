import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getSharedLifecycle } from "./foreground-lifecycle.ts";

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

export function readSessionChristinaState(
	ctx: ExtensionContext,
	storageKey: string | undefined,
): SessionChristinaStateLookup {
	// Pi rolls back a failed append. Keep the live toggle across reload and
	// retry persistence when the archive becomes writable again.
	const fallback = storageKey ? getSharedLifecycle().sessionStateFallback.get(storageKey) : undefined;
	const enabled = typeof fallback === "boolean" ? fallback : fallback?.enabled;
	if (enabled !== undefined) return { value: enabled, needsPersistence: true };
	try {
		// Read session entries in append order (rather than only the active tree
		// branch) because christina mode is a session-level toggle: disabling it and
		// navigating to a sibling branch must not resurrect an older `enabled: true`
		// entry on reload.
		const entries = ctx.sessionManager.getEntries();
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
