import * as fs from "node:fs";
import { isAmbiguousWindowsReplaceError, isTransientStorageError } from "./storage-recovery.ts";

const MAX_FOLLOW_UPS = 2;
type ObservedIds = Map<string, Set<string>>;
type Generation = { readonly id: string; readonly sessionId: string };
type VerifiedIdentity = Generation & { readonly registered: boolean };

function generationKey(identity?: Generation): string | undefined {
	return identity && JSON.stringify([identity.id, identity.sessionId]);
}
const legacySlot = Symbol.for("mpep.subagent.active-identities.v1");
const sessionSlot = Symbol.for("mpep.subagent.session-identities.v2");
const host = globalThis as typeof globalThis & {
	[legacySlot]?: { sessionKey: string; ids: ObservedIds };
	[sessionSlot]?: Map<string, ObservedIds>;
};

function copyIds(source?: ObservedIds): ObservedIds {
	const copy: ObservedIds = new Map();
	if (source) {
		for (const [key, names] of source) copy.set(key, new Set(names));
	}
	return copy;
}

function sessionIds(): Map<string, ObservedIds> {
	if (host[sessionSlot]) return host[sessionSlot];
	const sessions = new Map<string, ObservedIds>();
	// A live upgrade can inherit the last session the single-slot implementation knew.
	const previous = host[legacySlot];
	if (previous?.ids.size) sessions.set(previous.sessionKey, copyIds(previous.ids));
	delete host[legacySlot];
	return host[sessionSlot] = sessions;
}

// Node may report a Win32 scandir error with the namespace prefix removed.
// Normalize only the transport spelling, never the case of a path component.
function scandirPath(file: string): string {
	if (process.platform !== "win32") return file;
	if (/^\\\\\?\\UNC\\/i.test(file)) return `\\\\${file.slice(8)}`;
	return /^\\\\\?\\[A-Za-z]:\\/.test(file) ? file.slice(4) : file;
}

/** Session-local discovery backlog. No polling timer, no new lease authority. */
export class DiscoveryRetry {
	// One FIFO shares the eight-probe budget between discovery and registered
	// lease checks. Only unresolved names below make suffix resolution unsafe.
	private readonly keys = new Set<string>();
	// Incomplete publication and ambiguous native errors have separate budgets.
	// Neither counter is a lease or a claim that the mailbox has disappeared.
	private readonly unpublished = new Map<string, number>();
	// Preserve a failed generation's count across an invalid or unpublished read.
	// A separate undefined bucket never borrows a generation from stale memory.
	private readonly ambiguousMoves = new Map<string, Map<string | undefined, number>>();

	// A failure can be non-retryable without making a known mailbox disappear.
	private readonly unregistered = new Set<string>();
	// Invalid metadata needs no background polling. Keep a targeted lookup hint
	// so a repair becomes visible without waiting for the next full enumeration.
	private readonly exactOnly = new Set<string>();
	private directoryState: "complete" | "retry" | "unavailable" = "retry";

	constructor(private observedIds: ObservedIds = new Map(), private readonly sessionKey?: string) {}

	/** A reload or A -> B -> A switch restores only this main session's exact names.
	 * No instance, lease, queue, or retry budget is shared across pool lifetimes. */
	static forSession(sessionKey: string): DiscoveryRetry {
		const sessions = sessionIds();
		const ids = copyIds(sessions.get(sessionKey));
		sessions.set(sessionKey, ids);
		return new DiscoveryRetry(ids, sessionKey);
	}

	retireEvidence(): void {
		if (this.sessionKey === undefined) return;
		const sessions = sessionIds();
		if (!this.observedIds.size && sessions.get(this.sessionKey) === this.observedIds) {
			sessions.delete(this.sessionKey);
		}
		// The registry keeps the final evidence; late work in this retired pool
		// must not change what a subsequent switch/resume will see.
		this.observedIds = new Map();
	}

	readDirectory(parent: string): fs.Dirent[] | undefined {
		try {
			const entries = fs.readdirSync(parent, { withFileTypes: true });
			this.directoryState = "complete";
			return entries;
		} catch (error) {
			const failure = error as NodeJS.ErrnoException | undefined;
			if (failure?.code === "ENOENT") {
				// When d_type is unknown, Node's Dirent conversion can fail at lstat
				// on a vanished child. Only the parent scandir proves an empty view.
				if (failure.syscall === "scandir" && typeof failure.path === "string" && scandirPath(failure.path) === scandirPath(parent)) {
					this.directoryState = "complete";
					return [];
				}
				this.directoryState = "retry";
			} else {
				this.directoryState = isTransientStorageError(error) ? "retry" : "unavailable";
			}
			return undefined;
		}
	}

	/** Retry a full enumeration only if the directory itself could not be listed. */
	get needsDirectory(): boolean { return this.directoryState === "retry"; }

	get enumerated(): boolean { return this.directoryState === "complete"; }

	/** The canonical key of an unpublished directory is already known. Metadata
	 * can publish only an ID that canonicalizes to that key. It cannot hide a
	 * match for an unrelated suffix, even if the publisher never finishes. */
	completeForSuffix(refKey: string): boolean {
		if (!this.enumerated || this.unregistered.size || this.exactOnly.has(refKey)) return false;
		for (const key of this.unpublished.keys()) {
			if (key === refKey || key.endsWith(`-${refKey}`)) return false;
		}
		return true;
	}

	/** A filtered directory listing is not proof of absence on a filesystem
	 * that preserves spelling but resolves aliases. Probe tracked canonical
	 * paths missing from the listing before discarding any identity evidence. */
	trackedKeys(): Set<string> {
		return new Set([
			...this.observedIds.keys(), ...this.exactOnly, ...this.keys,
			...this.unregistered, ...this.unpublished.keys(),
		]);
	}

	observeId(key: string, id: string, registered = false): void {
		this.unpublished.delete(key);
		if (registered) this.unregistered.delete(key);
		let ids = this.observedIds.get(key);
		if (!ids) this.observedIds.set(key, ids = new Set());
		ids.add(id);
	}

	hasObservedId(key: string, id: string): boolean {
		return this.observedIds.get(key)?.has(id) === true;
	}

	hasObservedKey(key: string): boolean { return this.observedIds.has(key); }

	needsKey(key: string): boolean {
		return this.exactOnly.has(key) || this.keys.has(key) || this.unregistered.has(key) ||
			this.unpublished.has(key) || !this.enumerated;
	}

	/** Spend at most two follow-up probes on an empty slot. An exact lookup or
	 * explicit list can still discover a late publication after quarantine. */
	noteUnpublished(key: string): void {
		this.unregistered.delete(key);
		const used = this.unpublished.get(key) ?? 0;
		if (used < MAX_FOLLOW_UPS) {
			this.unpublished.set(key, used + 1);
			this.keys.add(key);
		} else {
			this.keys.delete(key);
		}
	}

	noteInvalid(key: string): void {
		this.resolved(key);
		// Never forget an actual ID merely because its metadata is now invalid.
		if (this.hasObservedKey(key)) this.reserveIdentity(key);
		else this.exactOnly.add(key);
	}

	deferRegistered(key: string, identity?: Generation): void {
		if (!identity || !this.exhausted(key, identity)) this.keys.add(key);
	}

	defer(key: string, identity?: Generation): void {
		this.reserveIdentity(key);
		if (!identity || !this.exhausted(key, identity)) this.keys.add(key);
	}

	/** A positive observation can queue a new generation, but must not reopen a
	 * quarantined generation through a stale handoff or alias lookup. */
	exhausted(key: string, identity: Generation): boolean {
		return (this.ambiguousMoves.get(key)?.get(generationKey(identity)) ?? 0) > MAX_FOLLOW_UPS;
	}

	reserveIdentity(key: string): void { this.unregistered.add(key); }

	resolved(key: string, recovered?: Generation): void {
		this.exactOnly.delete(key);
		// Merely refreshing a foreign row does not resolve a failed overwrite.
		const moves = this.ambiguousMoves.get(key);
		if (recovered && moves) {
			moves.delete(generationKey(recovered));
			moves.delete(undefined);
			if (!moves.size) this.ambiguousMoves.delete(key);
		}
		this.unpublished.delete(key);
		this.unregistered.delete(key);
		this.keys.delete(key);
	}

	/** Registering a replacement is not proof the name disappeared. Forget its
	 * earlier exact spellings only when absence is actually established. */
	absent(key: string): void {
		this.resolved(key);
		this.ambiguousMoves.delete(key);
		this.observedIds.delete(key);
	}

	deferIfTransient(key: string, error: unknown, identity?: VerifiedIdentity): boolean {
		// A verified binding already in the registry cannot hide a suffix match.
		// Without that proof the failure is still unresolved discovery, not a lease check.
		if (identity?.registered) this.unregistered.delete(key);
		else this.reserveIdentity(key);
		if (isAmbiguousWindowsReplaceError(error)) {
			// The handle can close between the failed move and the native probe.
			// Retry only this qualified overwrite; an actual ACL denial must settle.
			const generation = generationKey(identity);
			let moves = this.ambiguousMoves.get(key);
			if (!moves) this.ambiguousMoves.set(key, moves = new Map());
			const failures = moves.get(generation) ?? 0;
			if (failures <= MAX_FOLLOW_UPS) moves.set(generation, failures + 1);
			if (failures >= MAX_FOLLOW_UPS) {
				this.keys.delete(key);
				return false;
			}
		} else if (!isTransientStorageError(error)) {
			return false;
		}
		if (identity?.registered) this.deferRegistered(key);
		else this.defer(key);
		return true;
	}

	probe<T>(key: string, read: () => T, explicit: boolean, verified?: () => VerifiedIdentity | undefined): T | undefined {
		this.keys.delete(key);
		try { return read(); }
		catch (error) {
			// A failed key rejoins at the tail, behind the rest of this batch.
			if (this.deferIfTransient(key, error, verified?.()) && explicit) {
				throw new Error(`Cannot read subagent mailbox "${key}" yet; retry the lookup.`, { cause: error });
			}
			return undefined;
		}
	}

	/** Bound the synchronous work on a context hook. Snapshot before probing: a
	 * persistent error can reinsert its own key, but never runs twice in this pass. */
	nextKeys(): string[] {
		const batch: string[] = [];
		for (const key of this.keys) {
			batch.push(key);
			if (batch.length === 8) break;
		}
		return batch;
	}
}
