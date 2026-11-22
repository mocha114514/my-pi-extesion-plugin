import * as fs from "node:fs";
import { isTransientStorageError } from "./storage-recovery.ts";

/** Session-local discovery backlog. No polling timer, no new lease authority. */
export class DiscoveryRetry {
	private readonly keys = new Set<string>();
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
				if (failure.syscall === "scandir" && failure.path === parent) {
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

	/** Only a complete directory snapshot with no outstanding key probes can prove uniqueness. */
	get complete(): boolean { return this.enumerated && !this.keys.size && !this.unregistered.size; }

	needsKey(key: string): boolean { return this.keys.has(key) || this.unregistered.has(key) || !this.enumerated; }

	defer(key: string): void { this.keys.add(key); }

	reserveIdentity(key: string): void { this.unregistered.add(key); }

	observedReplacement(key: string): void {
		this.reserveIdentity(key);
		this.defer(key);
	}

	resolved(key: string): void {
		this.unregistered.delete(key);
		this.keys.delete(key);
	}

	/** A complete name scan settles absence, not failures for names it did see. */
	forgetMissing(listed: ReadonlySet<string>): void {
		for (const pending of [this.keys, this.unregistered]) {
			for (const key of pending) {
				if (!listed.has(key)) pending.delete(key);
			}
		}
	}

	deferIfTransient(key: string, error: unknown): boolean {
		if (!isTransientStorageError(error)) return false;
		this.keys.add(key);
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
