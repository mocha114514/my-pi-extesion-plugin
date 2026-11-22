import * as fs from "node:fs";
import { isTransientStorageError } from "./storage-recovery.ts";

/** Session-local discovery backlog. No polling timer, no new lease authority. */
export class DiscoveryRetry {
	private readonly keys = new Set<string>();
	private directoryState: "complete" | "retry" | "unavailable" = "retry";

	readDirectory(parent: string): fs.Dirent[] | undefined {
		try {
			const entries = fs.readdirSync(parent, { withFileTypes: true });
			this.directoryState = "complete";
			return entries;
		} catch (error) {
			if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
				this.directoryState = "complete";
				return [];
			}
			this.directoryState = isTransientStorageError(error) ? "retry" : "unavailable";
			return undefined;
		}
	}

	/** Retry a full enumeration only if the directory itself could not be listed. */
	get needsDirectory(): boolean { return this.directoryState === "retry"; }

	get enumerated(): boolean { return this.directoryState === "complete"; }

	/** Only a complete directory snapshot with no outstanding key probes can prove uniqueness. */
	get complete(): boolean { return this.enumerated && this.keys.size === 0; }

	needsKey(key: string): boolean { return this.keys.has(key) || !this.enumerated; }

	defer(key: string): void { this.keys.add(key); }

	resolved(key: string): void { this.keys.delete(key); }

	probe<T>(key: string, read: () => T, explicit: boolean): T | undefined {
		this.keys.delete(key);
		try { return read(); }
		catch (error) {
			if (isTransientStorageError(error)) {
				this.keys.add(key); // Move persistent failures behind the other pending keys.
				if (explicit) throw new Error(`Cannot read subagent mailbox "${key}" yet; retry the lookup.`, { cause: error });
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
