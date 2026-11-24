import * as fs from "node:fs";
import type { VerifiedLegacyMailbox } from "./main-session-migration.ts";
import { SAFE_ID } from "./mailbox-meta.ts";
import { canonicalId } from "./paths.ts";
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
const legacyBindingsSlot = Symbol.for("mpep.subagent.legacy-bindings.v1");
const host = globalThis as typeof globalThis & {
	[legacySlot]?: { sessionKey: string; ids: ObservedIds };
	[sessionSlot]?: Map<string, ObservedIds>;
	[legacyBindingsSlot]?: Map<string, Map<string, VerifiedLegacyMailbox>>;
};

function copyIds(source?: ObservedIds): ObservedIds {
	const copy: ObservedIds = new Map();
	if (source) {
		for (const [key, names] of source) copy.set(key, new Set(names));
	}
	return copy;
}

function sessionIds(): Map<string, ObservedIds> {
	const sessions = host[sessionSlot] ??= new Map<string, ObservedIds>();
	const previous = host[legacySlot];
	if (!previous) return sessions;

	// A downgrade can recreate the old slot after v2 already exists. Its map
	// contains positive observations, not proof that missing v2 names are gone.
	// Union spellings in their own session without sharing the old pool's sets.
	// A live v2 pool also exposes its evidence through the v1 read slot. Only
	// a distinct map can contain observations contributed by another generation.
	if (previous.ids.size && previous.ids !== sessions.get(previous.sessionKey)) {
		const ids = sessions.get(previous.sessionKey) ?? new Map<string, Set<string>>();
		for (const [key, names] of previous.ids) {
			const known = ids.get(key);
			if (known) {
				for (const name of names) known.add(name);
			} else {
				ids.set(key, new Set(names));
			}
		}
		sessions.set(previous.sessionKey, ids);
	}
	return sessions;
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
	// Once the raw binding is known, unresolved storage can hide a match for
	// that canonical key or its suffixes, not an unrelated name.
	private readonly unresolvedBindings = new Set<string>();

	// A failure can be non-retryable without making a known mailbox disappear.
	private readonly unregistered = new Set<string>();
	// Invalid metadata or an identity-only read without publication can block
	// the relevant lookup without starting background work.
	private readonly exactOnly = new Set<string>();
	private directoryState: "complete" | "retry" | "unavailable" = "retry";

	constructor(
		private observedIds: ObservedIds = new Map(),
		private readonly sessionKey?: string,
		private legacyBindings = new Map<string, VerifiedLegacyMailbox>(),
	) {}

	/** A reload or A -> B -> A switch restores only this main session's exact names.
	 * No instance, lease, queue, or retry budget is shared across pool lifetimes. */
	static forSession(sessionKey: string): DiscoveryRetry {
		const sessions = sessionIds();
		const ids = copyIds(sessions.get(sessionKey));
		sessions.set(sessionKey, ids);
		// v1 snapshots the active slot before opening its pool. Publish this
		// session's live evidence so both new observations and proven absences
		// survive a downgrade. No instance, retry state or lease is exported.
		host[legacySlot] = { sessionKey, ids };
		const sessionsWithLegacy = host[legacyBindingsSlot] ??= new Map();
		const bindings = new Map<string, VerifiedLegacyMailbox>(sessionsWithLegacy.get(sessionKey));
		sessionsWithLegacy.set(sessionKey, bindings);
		return new DiscoveryRetry(ids, sessionKey, bindings);
	}

	retireEvidence(): void {
		if (this.sessionKey === undefined) return;
		const sessions = host[sessionSlot];
		if (!this.observedIds.size && sessions?.get(this.sessionKey) === this.observedIds) {
			sessions.delete(this.sessionKey);
		}
		// Leave the last active slot intact for v1. Never republish a retiring
		// pool: a newer session or an older plugin may already own that slot.
		// Late work in this pool must no longer mutate either registry's map.
		this.observedIds = new Map();
		if (!this.legacyBindings.size && host[legacyBindingsSlot]?.get(this.sessionKey) === this.legacyBindings) {
			host[legacyBindingsSlot].delete(this.sessionKey);
		}
		this.legacyBindings = new Map();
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

	/** A suffix must cover newly created names as well as previously tracked aliases. */
	pendingSuffixCandidates(refKey: string, entries: readonly fs.Dirent[] = []): string[] {
		const suffix = `-${refKey}`;
		const candidates = new Set([...this.trackedKeys()].filter(key => key === refKey || key.endsWith(suffix)));
		for (const entry of entries) {
			if (!entry.isDirectory() || !SAFE_ID.test(entry.name)) continue;
			const key = canonicalId(entry.name);
			if (key === refKey || key.endsWith(suffix)) candidates.add(key);
		}
		return [...candidates];
	}

	legacyMailboxes(): VerifiedLegacyMailbox[] {
		return [...this.legacyBindings.values()];
	}

	rememberLegacyMailbox(row: VerifiedLegacyMailbox): void {
		this.legacyBindings.set(JSON.stringify([row.layout, row.name, row.id]), row);
	}

	forgetLegacyPath(layout: VerifiedLegacyMailbox["layout"], name: string): void {
		for (const [key, row] of this.legacyBindings) {
			if (row.layout === layout && row.name === name) this.legacyBindings.delete(key);
		}
	}

	/** Raw identity is enough to rule out a competing spelling, even when its
	 * payload cannot load. Other unresolved failures retain their existing scope. */
	completeForSuffix(refKey: string, verified: ReadonlySet<string>): boolean {
		if (!this.enumerated) return false;
		for (const key of this.unregistered) {
			if (!verified.has(key)) return false;
		}
		const suffix = `-${refKey}`;
		for (const keys of [this.exactOnly, this.unpublished.keys(), this.unresolvedBindings]) {
			for (const key of keys) {
				if (!verified.has(key) && (key === refKey || key.endsWith(suffix))) return false;
			}
		}
		return true;
	}

	/** A filtered directory listing is not proof of absence on a filesystem
	 * that preserves spelling but resolves aliases. Probe tracked canonical
	 * paths missing from the listing before discarding any identity evidence. */
	trackedKeys(): Set<string> {
		return new Set([
			...this.observedIds.keys(), ...this.exactOnly, ...this.keys,
			...this.unregistered, ...this.unpublished.keys(), ...this.unresolvedBindings,
		]);
	}

	observeId(key: string, id: string, registered = false): void {
		this.exactOnly.delete(key);
		this.unpublished.delete(key);
		if (registered) this.clearUnresolved(key);
		else if (this.unregistered.has(key)) {
			// A repaired alias proves the binding, not its payload or ownership.
			// Narrow the old reservation without granting or consuming a retry.
			this.noteQualifiedBinding(key, false);
		}
		let ids = this.observedIds.get(key);
		if (!ids) this.observedIds.set(key, ids = new Set());
		ids.add(id);
	}

	hasObservedId(key: string, id: string): boolean {
		return this.observedIds.get(key)?.has(id) === true;
	}

	/** Spend at most two follow-up probes on an empty slot. An exact lookup or
	 * explicit list can still discover a late publication after quarantine. */
	noteUnpublished(key: string, probe: "discovery" | "identity-only" = "discovery"): void {
		if (probe === "identity-only") {
			// Suffix verification may revisit the slot just checked by exact lookup.
			// Retain a blocker without spending its budget or touching the queue.
			this.exactOnly.add(key);
			return;
		}
		this.clearUnresolved(key);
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
		// resolved() clears scheduling, not the exact IDs previously observed.
		// Corrupt metadata makes this particular key uncertain, not every suffix.
		this.exactOnly.add(key);
	}

	/** A broken auxiliary journal does not invalidate the independently observed
	 * ID. Quarantine this key without making unrelated suffixes unsafe. */
	noteInvalidKeptRead(key: string): void {
		this.noteQualifiedBinding(key, false);
		this.keys.delete(key);
	}

	deferRegistered(key: string, identity: Generation): void {
		if (!this.skipExhausted(key, identity, true)) this.keys.add(key);
	}

	defer(key: string, identity: Generation): void {
		if (this.skipExhausted(key, identity)) return;
		this.reserveIdentity(key, identity);
		this.keys.add(key);
	}

	/** The queue is keyed by path, not generation. An opportunity queued by B
	 * must not authorize another write once the path is verified as exhausted A. */
	skipExhausted(key: string, identity: Generation, registered = false): boolean {
		if ((this.ambiguousMoves.get(key)?.get(generationKey(identity)) ?? 0) <= MAX_FOLLOW_UPS) return false;
		this.keys.delete(key);
		this.noteQualifiedBinding(key, registered);
		return true;
	}

	private clearUnresolved(key: string): void {
		this.unregistered.delete(key);
		this.unresolvedBindings.delete(key);
	}

	private noteQualifiedBinding(key: string, registered: boolean): void {
		this.clearUnresolved(key);
		if (!registered) this.unresolvedBindings.add(key);
	}

	/** Pass only the identity verified by this attempt, not the last cached row. */
	reserveIdentity(key: string, identity?: Generation & { readonly registered?: boolean }): void {
		if (identity) {
			this.noteQualifiedBinding(key, identity.registered === true);
			return;
		}
		this.unresolvedBindings.delete(key);
		this.unregistered.add(key);
	}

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
		this.clearUnresolved(key);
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
		const ambiguous = isAmbiguousWindowsReplaceError(error);
		if (ambiguous) {
			// The handle can close between the failed move and the native probe.
			// Retry only this qualified overwrite; an actual ACL denial must settle.
			const generation = generationKey(identity);
			let moves = this.ambiguousMoves.get(key);
			if (!moves) this.ambiguousMoves.set(key, moves = new Map());
			const count = Math.min((moves.get(generation) ?? 0) + 1, MAX_FOLLOW_UPS + 1);
			moves.set(generation, count);
			this.reserveIdentity(key, identity);
			if (count > MAX_FOLLOW_UPS) {
				this.keys.delete(key);
				return false;
			}
		} else {
			// Even a different error cannot queue an already exhausted generation.
			if (identity && this.skipExhausted(key, identity, identity.registered)) return false;
			// Error classification controls scheduling, not what the read proved.
			this.reserveIdentity(key, identity);
			if (!isTransientStorageError(error)) return false;
		}
		this.keys.add(key);
		return true;
	}

	probe<T>(key: string, read: () => T, explicit: boolean, verified?: () => VerifiedIdentity | undefined): T | undefined {
		// A foreground probe may only rule out a spelling. It must not spend
		// an already scheduled opportunity unless it actually loads the mailbox.
		if (!explicit) this.keys.delete(key);
		try { return read(); }
		catch (error) {
			// A failed key rejoins at the tail, behind the rest of this batch.
			this.keys.delete(key);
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
