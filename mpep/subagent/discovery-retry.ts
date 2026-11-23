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
	const sessions = host[sessionSlot] ??= new Map<string, ObservedIds>();
	const previous = host[legacySlot];
	if (!previous) return sessions;

	// A downgrade can recreate the old slot after v2 already exists. Its map
	// contains positive observations, not proof that missing v2 names are gone.
	// Union spellings in their own session without sharing the old pool's sets.
	if (previous.ids.size) {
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
	delete host[legacySlot];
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
	// With a verified binding, a qualified overwrite failure can hide a match
	// for that canonical key or its suffixes, not an unrelated name.
	private readonly unresolvedMoves = new Set<string>();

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

	/** Snapshot before probing: each read can change the candidate's state.
	 * The exact canonical key was already attempted by explicit ID lookup. */
	pendingSuffixCandidates(refKey: string): Set<string> {
		const candidates = new Set<string>();
		const suffix = `-${refKey}`;
		for (const keys of [this.exactOnly, this.unpublished.keys()]) {
			for (const key of keys) {
				if (key.endsWith(suffix)) candidates.add(key);
			}
		}
		return candidates;
	}

	/** An invalid or not-yet-published record can hide an ID only under its own
	 * canonical key. An incomplete enumeration or unclassified I/O failure is
	 * different: we cannot narrow those failures to a verified set of names. */
	completeForSuffix(refKey: string): boolean {
		if (!this.enumerated || this.unregistered.size) return false;
		const suffix = `-${refKey}`;
		for (const keys of [this.exactOnly, this.unpublished.keys(), this.unresolvedMoves]) {
			for (const key of keys) {
				if (key === refKey || key.endsWith(suffix)) return false;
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
			...this.unregistered, ...this.unpublished.keys(),
		]);
	}

	observeId(key: string, id: string, registered = false): void {
		this.unpublished.delete(key);
		if (registered) this.clearUnresolved(key);
		let ids = this.observedIds.get(key);
		if (!ids) this.observedIds.set(key, ids = new Set());
		ids.add(id);
	}

	hasObservedId(key: string, id: string): boolean {
		return this.observedIds.get(key)?.has(id) === true;
	}

	hasObservedKey(key: string): boolean { return this.observedIds.has(key); }

	needsKey(key: string): boolean {
		// A registered foreign row may outlive its last retry. Its canonical slot
		// still needs a targeted read when an explicit lookup uses a new spelling.
		return this.exactOnly.has(key) || this.keys.has(key) || this.unregistered.has(key) ||
			this.unpublished.has(key) || this.ambiguousMoves.has(key) || !this.enumerated;
	}

	/** Spend at most two follow-up probes on an empty slot. An exact lookup or
	 * explicit list can still discover a late publication after quarantine. */
	noteUnpublished(key: string): void {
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

	deferRegistered(key: string, identity: Generation): void {
		if (!this.skipExhausted(key, identity, true)) this.keys.add(key);
	}

	defer(key: string, identity: Generation): void {
		if (this.skipExhausted(key, identity)) return;
		this.reserveIdentity(key);
		this.keys.add(key);
	}

	/** The queue is keyed by path, not generation. An opportunity queued by B
	 * must not authorize another write once the path is verified as exhausted A. */
	skipExhausted(key: string, identity: Generation, registered = false): boolean {
		if ((this.ambiguousMoves.get(key)?.get(generationKey(identity)) ?? 0) <= MAX_FOLLOW_UPS) return false;
		this.keys.delete(key);
		this.noteQualifiedMove(key, registered);
		return true;
	}

	private clearUnresolved(key: string): void {
		this.unregistered.delete(key);
		this.unresolvedMoves.delete(key);
	}

	private noteQualifiedMove(key: string, registered: boolean): void {
		this.clearUnresolved(key);
		if (!registered) this.unresolvedMoves.add(key);
	}

	reserveIdentity(key: string): void {
		this.unresolvedMoves.delete(key);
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
			if (identity) this.noteQualifiedMove(key, identity.registered);
			else this.reserveIdentity(key);
			if (count > MAX_FOLLOW_UPS) {
				this.keys.delete(key);
				return false;
			}
		} else {
			// Even a different error cannot queue an already exhausted generation.
			if (identity && this.skipExhausted(key, identity, identity.registered)) return false;
			if (identity?.registered) this.clearUnresolved(key);
			else this.reserveIdentity(key);
			if (!isTransientStorageError(error)) return false;
		}
		this.keys.add(key);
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
