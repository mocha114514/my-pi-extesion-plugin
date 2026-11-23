import * as fs from "node:fs";
import { isAmbiguousWindowsReplaceError, isTransientStorageError } from "./storage-recovery.ts";

const MAX_FOLLOW_UPS = 2;
type ObservedIds = Map<string, Set<string>>;
const activeIdentities = Symbol.for("mpep.subagent.active-identities.v1");
const host = globalThis as typeof globalThis & {
	[activeIdentities]?: { sessionKey: string; ids: ObservedIds };
};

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
	private readonly ambiguousMoves = new Map<string, number>();

	constructor(private readonly observedIds: ObservedIds = new Map()) {}

	/** Pi replaces the extension on /reload, not the main session. Transfer only
	 * exact-name evidence, never pending work, instance objects or write authority.
	 * A retired pool must not be able to edit its successor's observations. */
	static forSession(sessionKey: string): DiscoveryRetry {
		const previous = host[activeIdentities];
		const ids: ObservedIds = new Map();
		if (previous?.sessionKey === sessionKey) {
			for (const [key, names] of previous.ids) ids.set(key, new Set(names));
		}
		host[activeIdentities] = { sessionKey, ids };
		return new DiscoveryRetry(ids);
	}
	// A failure can be non-retryable without making a known mailbox disappear.
	// Keep its name reserved until registration or a proven absence, without polling it.
	private readonly unregistered = new Set<string>();
	private directoryState: "complete" | "retry" | "unavailable" = "retry";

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
		if (!this.enumerated || this.unregistered.size) return false;
		for (const key of this.unpublished.keys()) {
			if (key === refKey || key.endsWith(`-${refKey}`)) return false;
		}
		return true;
	}

	/** A filtered directory listing is not proof of absence on a filesystem
	 * that preserves spelling but resolves aliases. Probe tracked canonical
	 * paths missing from the listing before discarding any identity evidence. */
	trackedKeys(): Set<string> {
		return new Set([...this.observedIds.keys(), ...this.keys, ...this.unregistered, ...this.unpublished.keys()]);
	}

	observeId(key: string, id: string): void {
		this.unpublished.delete(key);
		let ids = this.observedIds.get(key);
		if (!ids) this.observedIds.set(key, ids = new Set());
		ids.add(id);
	}

	hasObservedId(key: string, id: string): boolean {
		return this.observedIds.get(key)?.has(id) === true;
	}

	hasObservedKey(key: string): boolean { return this.observedIds.has(key); }

	needsKey(key: string): boolean {
		return this.keys.has(key) || this.unregistered.has(key) || this.unpublished.has(key) || !this.enumerated;
	}

	/** Spend at most two follow-up probes on an empty slot. An exact lookup or
	 * explicit list can still discover a late publication after quarantine. */
	noteUnpublished(key: string): void {
		this.unregistered.delete(key);
		this.ambiguousMoves.delete(key);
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
	}

	deferRegistered(key: string): void { this.keys.add(key); }

	defer(key: string): void {
		this.reserveIdentity(key);
		this.keys.add(key);
	}

	reserveIdentity(key: string): void { this.unregistered.add(key); }

	resolved(key: string): void {
		this.ambiguousMoves.delete(key);
		this.unpublished.delete(key);
		this.unregistered.delete(key);
		this.keys.delete(key);
	}

	/** Registering a replacement is not proof the name disappeared. Forget its
	 * earlier exact spellings only when absence is actually established. */
	absent(key: string): void {
		this.resolved(key);
		this.observedIds.delete(key);
	}

	deferIfTransient(key: string, error: unknown): boolean {
		if (isAmbiguousWindowsReplaceError(error)) {
			// The handle can close between the failed move and the native probe.
			// Retry only this qualified overwrite; an actual ACL denial must settle.
			this.reserveIdentity(key);
			const used = this.ambiguousMoves.get(key) ?? 0;
			if (used >= MAX_FOLLOW_UPS) {
				this.keys.delete(key);
				return false;
			}
			this.ambiguousMoves.set(key, used + 1);
		} else if (!isTransientStorageError(error)) {
			return false;
		}
		this.defer(key);
		return true;
	}

	probe<T>(key: string, read: () => T, explicit: boolean): T | undefined {
		this.keys.delete(key);
		try { return read(); }
		catch (error) {
			// A failed key rejoins at the tail, behind the rest of this batch.
			if (this.deferIfTransient(key, error) && explicit) {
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
