import * as fs from "node:fs";

/** A transient storage failure is not evidence that the mailbox is absent. Malformed
 * records, on the other hand, should not cause I/O on every subsequent model context. */
function retryable(error: unknown): boolean {
	const code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code !== undefined && ["EIO", "EBUSY", "EACCES", "EPERM", "EMFILE", "ENFILE", "ESTALE", "ETIMEDOUT", "ENOSPC"].includes(code);
}

/** Session-local discovery backlog. No polling timer, no new lease authority. */
export class DiscoveryRetry {
	private readonly keys = new Set<string>();
	private directoryPending = false;

	readDirectory(parent: string): fs.Dirent[] | undefined {
		try {
			const entries = fs.readdirSync(parent, { withFileTypes: true });
			this.directoryPending = false;
			return entries;
		} catch (error) {
			this.directoryPending = retryable(error);
			return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
		}
	}

	/** Retry a full enumeration only if the directory itself could not be listed. */
	get needsDirectory(): boolean { return this.directoryPending; }

	needsKey(key: string): boolean { return this.keys.has(key) || this.directoryPending; }

	defer(key: string): void { this.keys.add(key); }

	probe<T>(key: string, read: () => T, explicit: boolean): T | undefined {
		this.keys.delete(key);
		try { return read(); }
		catch (error) {
			if (retryable(error)) {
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
