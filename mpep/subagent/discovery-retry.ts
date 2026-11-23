import * as fs from "node:fs";
import { isTransientStorageError } from "./storage-recovery.ts";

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
	private readonly observedIds = new Map<string, Set<string>>();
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

	get complete(): boolean { return this.enumerated && !this.unregistered.size; }

	observeId(key: string, id: string): void {
		let ids = this.observedIds.get(key);
		if (!ids) this.observedIds.set(key, ids = new Set());
		ids.add(id);
	}

	hasObservedId(key: string, id: string): boolean {
		return this.observedIds.get(key)?.has(id) === true;
	}

	hasObservedKey(key: string): boolean { return this.observedIds.has(key); }

	needsKey(key: string): boolean { return this.keys.has(key) || this.unregistered.has(key) || !this.enumerated; }

	deferRegistered(key: string): void { this.keys.add(key); }

	defer(key: string): void {
		this.reserveIdentity(key);
		this.keys.add(key);
	}

	reserveIdentity(key: string): void { this.unregistered.add(key); }

	resolved(key: string): void {
		this.unregistered.delete(key);
		this.keys.delete(key);
	}

	/** Registering a replacement is not proof the name disappeared. Forget its
	 * earlier exact spellings only when absence is actually established. */
	absent(key: string): void {
		this.resolved(key);
		this.observedIds.delete(key);
	}

	/** A complete name scan settles absence, not failures for names it did see. */
	forgetMissing(listed: ReadonlySet<string>): void {
		for (const key of this.observedIds.keys()) {
			if (!listed.has(key)) this.observedIds.delete(key);
		}
		for (const pending of [this.keys, this.unregistered]) {
			for (const key of pending) {
				if (!listed.has(key)) pending.delete(key);
			}
		}
	}

	deferIfTransient(key: string, error: unknown): boolean {
		if (!isTransientStorageError(error)) return false;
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
