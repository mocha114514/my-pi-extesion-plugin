import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainSessionDir, rosterLockDir, sanitizeId, sessionsDir, workersDir } from "../paths.ts";
import { RelayRosterStore, verifyNoRelayWriters, withClosedRelayRoster } from "../roster-store.ts";
import { RelayLifecycleLock } from "./locks.ts";

const CLEANUP_DIR = ".ephemeral-cleanup";
const JOB_NAME = /^(?:\.retired-|pending-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIRECT_RETRIES = Symbol.for("mpep.relay-mode.ephemeral-cleanup-retries.v1");

interface PendingCleanup {
	identity: string;
	epoch: number;
}

function isEphemeralKey(key: string): boolean {
	return key.startsWith("ephemeral-") && key.length > "ephemeral-".length && sanitizeId(key) === key;
}

function isMissing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function directory(dir: string): fs.BigIntStats | undefined {
	try {
		const stat = fs.lstatSync(dir, { bigint: true });
		if (!stat.isDirectory()) throw new Error(`Not a relay cleanup directory: ${dir}`);
		return stat;
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

function ensureDirectory(dir: string): void {
	try {
		fs.mkdirSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !directory(dir)) throw error;
	}
}

function scopeFor(key: string, launchCwd: string) {
	const sessions = sessionsDir(launchCwd);
	const cleanup = path.join(sessions, CLEANUP_DIR);
	const queue = path.join(cleanup, key);
	return {
		key, launchCwd, sessions, cleanup, queue,
		root: mainSessionDir(key, launchCwd),
		lease: rosterLockDir(key, launchCwd),
	};
}

type CleanupScope = ReturnType<typeof scopeFor>;

function queueEntries(scope: CleanupScope): string[] {
	return directory(scope.cleanup) && directory(scope.queue) ? fs.readdirSync(scope.queue) : [];
}

function identity(dir: string): string | undefined {
	const stat = directory(dir);
	return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/** The durable generation of a roster, including its last closed claim. */
function rosterEpoch(lease: string): number {
	let epoch = 0;
	for (const name of fs.readdirSync(lease)) {
		if (!/^[1-9]\d*$/.test(name)) continue;
		const candidate = Number(name);
		if (!Number.isSafeInteger(candidate)) throw new Error("Invalid relay roster lease epoch");
		epoch = Math.max(epoch, candidate);
	}
	return epoch;
}

function readPending(file: string): PendingCleanup | undefined {
	try {
		if (!fs.lstatSync(file).isFile()) throw new Error("Not a relay cleanup marker file");
		const record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCleanup;
		if (typeof record?.identity !== "string" || !/^\d+:\d+:-?\d+$/.test(record.identity) ||
			!Number.isSafeInteger(record.epoch) || record.epoch < 1) throw new Error("Invalid relay cleanup marker");
		return record;
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

function writePending(file: string, record: PendingCleanup): void {
	const temporary = `${file}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", flush: true });
		fs.renameSync(temporary, file);
	} finally {
		try { fs.unlinkSync(temporary); } catch { /* Unpublished markers are inert. */ }
	}
}

/** Record permanent retirement before releasing the roster lease. Never call when preserving it for reload. */
export function recordEphemeralRosterCleanupOnExit(storageKey: string, launchCwd: string): boolean {
	if (!isEphemeralKey(storageKey)) return false;
	try {
		const scope = scopeFor(storageKey, launchCwd);
		if (!directory(path.dirname(scope.sessions)) || !directory(scope.sessions) || !directory(path.dirname(scope.lease))) {
			return false;
		}
		const store = RelayRosterStore.current(storageKey, launchCwd);
		if (!store) return false;
		store.assertOpen();
		const original = identity(scope.root);
		if (!original) return false;
		const epoch = rosterEpoch(scope.lease);
		if (epoch < 1) return false;
		ensureDirectory(scope.cleanup);
		ensureDirectory(scope.queue);
		// A later owner gets a different marker; recovery can discard a stale
		// request without unlinking the later owner's request at the same key.
		for (const name of queueEntries(scope).filter(isPendingEntry)) {
			const record = readPending(path.join(scope.queue, name));
			if (record?.epoch === epoch && record.identity === original) return true;
		}
		writePending(path.join(scope.queue, `pending-${randomUUID()}`), { identity: original, epoch });
		return true;
	} catch {
		return false;
	}
}

function clearPending(file: string): void {
	try { fs.unlinkSync(file); } catch (error) { if (!isMissing(error)) throw error; }
}

/** Fence the original roster before retiring it. A string result is the exact detached path. */
function detachRoster(scope: CleanupScope, pendingFile?: string): string | boolean {
	const original = identity(scope.root);
	directory(path.dirname(scope.lease));
	if (pendingFile) {
		const pending = readPending(pendingFile);
		if (!pending) return true;
		if (original !== pending.identity) {
			clearPending(pendingFile);
			return true;
		}
		const lease = new RelayLifecycleLock(scope.lease);
		if (lease.activePid() !== undefined) return false;
		if (rosterEpoch(scope.lease) !== pending.epoch) {
			// A concurrent recovery could be updating its own claim. Only drop
			// the stale request if nobody is claiming or has advanced the marker.
			if (lease.activePid() !== undefined || readPending(pendingFile)?.epoch !== pending.epoch) return false;
			clearPending(pendingFile);
			return true;
		}
	} else if (!original) {
		return true;
	}

	// Preflight before advancing the roster epoch, then let the shared cleanup
	// fence recheck every slot and the legacy writer while it holds the lease.
	verifyNoRelayWriters(workersDir(scope.key, scope.launchCwd));
	let detached: string | undefined;
	const closed = withClosedRelayRoster(scope.key, scope.launchCwd, (root) => {
		if (identity(root) !== original) return false;
		if (pendingFile) {
			const pending = readPending(pendingFile);
			if (!pending) return true;
			const epoch = rosterEpoch(scope.lease);
			// Our claim must immediately follow the recorded generation. Reopening
			// and closing the same directory also supersedes the old shutdown.
			if (epoch !== pending.epoch + 1 || pending.identity !== original) return false;
			writePending(pendingFile, { identity: pending.identity, epoch });
		} else if (queueEntries(scope).some((name) => JOB_NAME.test(name))) {
			return false;
		}

		// The private per-key queue is on the sessions filesystem. A successful
		// rename both fences the original pathname and publishes the retry job;
		// no second write is needed if the foreground exits immediately after it.
		ensureDirectory(scope.cleanup);
		ensureDirectory(scope.queue);
		const archive = path.join(scope.queue, `.retired-${randomUUID()}`);
		fs.renameSync(root, archive);
		detached = archive;
		return true;
	});
	if (closed && pendingFile) clearPending(pendingFile);
	return detached ?? closed;
}

function isPendingEntry(name: string): boolean {
	return name.startsWith("pending-") && JOB_NAME.test(name);
}

function removeArchive(detached: string): boolean {
	try {
		if (directory(detached)) fs.rmSync(detached, { recursive: true, force: true });
		return true;
	} catch {
		return false;
	}
}

function clean(scope: CleanupScope, retries?: Set<string>): boolean {
	try {
		if (!directory(path.dirname(scope.sessions)) || !directory(scope.sessions)) return true;
		const entries = queueEntries(scope).filter((name) => JOB_NAME.test(name));
		let complete = true;
		if (entries.length > 0) {
			retries?.add(scope.queue);
			for (const name of entries) {
				try {
					const file = path.join(scope.queue, name);
					const result = isPendingEntry(name) ? detachRoster(scope, file) : file;
					if (!(typeof result === "string" ? removeArchive(result) : result)) complete = false;
				} catch {
					// A blocked retirement does not prevent retrying an isolated archive.
					complete = false;
				}
			}
		} else if (retries && !retries.has(scope.queue)) {
			const result = detachRoster(scope);
			if (typeof result === "boolean") return result;
			retries.add(scope.queue);
			complete = removeArchive(result);
		}
		if (complete) {
			retries?.delete(scope.queue);
			try { fs.rmdirSync(scope.queue); } catch { /* Nonempty or missing queues can be left alone. */ }
		}
		return complete;
	} catch {
		return false;
	}
}

/** Remove a closed ephemeral roster or retry its queued cleanup. Returns false if work remains. */
export function cleanupPreservedEphemeralWorkerDir(storageKey: string, launchCwd: string): boolean {
	if (!isEphemeralKey(storageKey)) return false;
	// Another foreground can recover the detached archive before our next retry.
	// Remember that this call already detached the original, including on reload.
	const global = globalThis as typeof globalThis & { [DIRECT_RETRIES]?: Set<string> };
	return clean(scopeFor(storageKey, launchCwd), global[DIRECT_RETRIES] ??= new Set());
}

/** Make one recovery pass only over recorded jobs in this launch's relay cache. */
export function recoverEphemeralRosterCleanup(launchCwd: string): void {
	try {
		const sessions = sessionsDir(launchCwd);
		const cleanup = path.join(sessions, CLEANUP_DIR);
		if (!directory(path.dirname(sessions)) || !directory(sessions) || !directory(cleanup)) return;
		for (const entry of fs.readdirSync(cleanup, { withFileTypes: true })) {
			if (entry.isDirectory() && isEphemeralKey(entry.name)) clean(scopeFor(entry.name, launchCwd));
		}
	} catch {
		// Inaccessible queues remain intact for a later launch.
	}
}
