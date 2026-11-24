import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainSessionDir, rosterLockDir, sanitizeId, sessionsDir } from "../paths.ts";
import { RelayRosterStore, withClosedRelayRoster } from "../roster-store.ts";
import { fsyncDirectoryBestEffort } from "../storage-fs.ts";
import type { LeaseGeneration } from "./lease-lifecycle.ts";
import { RelayLifecycleLock } from "./locks.ts";

const CLEANUP_DIR = ".ephemeral-cleanup";
const JOB_NAME = /^(?:\.retired-|\.lease-retired-|\.archive-|pending-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIRECT_RETRIES = Symbol.for("mpep.relay-mode.ephemeral-cleanup-retries.v2");
const LEGACY_DIRECT_RETRIES = Symbol.for("mpep.relay-mode.ephemeral-cleanup-retries.v1");

type PendingCleanup = { identity: string; detached?: true } & ({ activity: string | null } | { epoch: number });
// Once the job is durable, retries must never fall back to a replacement root.
type DirectRetries = Map<string, PendingCleanup | true>;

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
	return {
		key, launchCwd, sessions, cleanup,
		queue: path.join(cleanup, key),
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
	if (stat?.ino === 0n) throw new Error(`Relay cleanup cannot verify directory identity: ${dir}`);
	return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readPending(file: string): PendingCleanup | undefined {
	try {
		if (!fs.lstatSync(file).isFile()) throw new Error("Not a relay cleanup marker file");
		const record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCleanup;
		if (typeof record?.identity === "string" && /^\d+:\d+:-?\d+$/.test(record.identity) &&
			(record.detached === undefined || record.detached === true)) {
			if ("activity" in record && (record.activity === null || typeof record.activity === "string" && record.activity)) return record;
			if ("epoch" in record && Number.isSafeInteger(record.epoch) && record.epoch > 0) return record;
		}
		throw new Error("Invalid relay cleanup marker");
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
		if (!fsyncDirectoryBestEffort(path.dirname(file))) throw new Error("Could not sync relay cleanup intent.");
	} finally {
		try { fs.unlinkSync(temporary); } catch { /* Unpublished markers are inert. */ }
	}
}

function publishIntent(scope: CleanupScope, request: PendingCleanup): string {
	ensureDirectory(scope.cleanup);
	ensureDirectory(scope.queue);
	if (!fsyncDirectoryBestEffort(scope.sessions) || !fsyncDirectoryBestEffort(scope.cleanup)) {
		throw new Error("Could not sync the relay cleanup queue.");
	}
	const name = `pending-${randomUUID()}`;
	writePending(path.join(scope.queue, name), request);
	return name;
}

function matchesGeneration(pending: PendingCleanup, generation: LeaseGeneration): boolean {
	return "activity" in pending ? pending.activity === generation.activity : pending.epoch === generation.activityEpoch;
}

function isPendingEntry(name: string): boolean {
	return name.startsWith("pending-") && JOB_NAME.test(name);
}

/** Record permanent retirement before releasing the roster lease. Never call when preserving it for reload. */
export function recordEphemeralRosterCleanupOnExit(storageKey: string, launchCwd: string): boolean {
	if (!isEphemeralKey(storageKey)) return false;
	try {
		const scope = scopeFor(storageKey, launchCwd);
		if (!directory(path.dirname(scope.sessions)) || !directory(scope.sessions) || !directory(path.dirname(scope.lease))) return false;
		const store = RelayRosterStore.current(storageKey, launchCwd);
		if (!store) return false;
		store.assertOpen();
		const original = identity(scope.root);
		const generation = new RelayLifecycleLock(scope.lease).generation();
		if (!original || !generation.activity) return false;
		for (const name of queueEntries(scope).filter(isPendingEntry)) {
			const record = readPending(path.join(scope.queue, name));
			if (record?.identity === original && matchesGeneration(record, generation)) return true;
		}
		publishIntent(scope, { identity: original, activity: generation.activity });
		return true;
	} catch {
		return false;
	}
}

function clearPending(file: string): void {
	try { fs.unlinkSync(file); } catch (error) { if (!isMissing(error)) throw error; }
}

function removeArchive(archive: string, expected: string): boolean {
	const present = identity(archive);
	if (present && present !== expected) return false;
	if (present) fs.rmSync(archive, { recursive: true, force: true });
	return identity(archive) === undefined && fsyncDirectoryBestEffort(path.dirname(archive));
}

type CleanupIntent = { file: string } | { candidate: PendingCleanup; retries: DirectRetries };

function archivePath(file: string): string {
	return path.join(path.dirname(file), path.basename(file).replace(/^pending-/, ".archive-"));
}

function finishArchive(scope: CleanupScope, file: string, current: PendingCleanup, requireProof: boolean): boolean {
	const archive = archivePath(file);
	let present = identity(archive);
	if (!present && !current.detached) {
		// A v2 pass could detach to a random name before it retired the lease.
		// Recover only the exact inode named by the original intent.
		const previous = queueEntries(scope).filter((name) => JOB_NAME.test(name) && name.startsWith(".retired-") &&
			identity(path.join(scope.queue, name)) === current.identity);
		if (previous.length > 1) return false;
		if (previous.length === 1) {
			fs.renameSync(path.join(scope.queue, previous[0]), archive);
			present = identity(archive);
		}
	}
	if (present && present !== current.identity) return false;
	if (!current.detached) {
		if (!present) return !requireProof;
		// Persist detachment on both sides of the rename before deletion. Only
		// then can a missing archive prove that removal already completed.
		if (!fsyncDirectoryBestEffort(scope.sessions)) return false;
		writePending(file, { ...current, detached: true });
	}
	return removeArchive(archive, current.identity);
}

function processIntent(scope: CleanupScope, intent: CleanupIntent): boolean {
	let file = "file" in intent ? intent.file : undefined;
	const pending = "candidate" in intent ? intent.candidate : readPending(intent.file);
	if (!pending) return true;
	const original = identity(scope.root);
	directory(path.dirname(scope.lease));
	const existingLease = !!directory(scope.lease);
	const generation = new RelayLifecycleLock(scope.lease).generation();
	const finishSuperseded = () => {
		if (!file) return true;
		const current = readPending(file);
		if (current && (current.identity !== pending.identity ||
			("activity" in pending ? !("activity" in current) || current.activity !== pending.activity :
				!("epoch" in current) || current.epoch !== pending.epoch) ||
			!finishArchive(scope, file, current, false))) return false;
		clearPending(file);
		return true;
	};

	if ((!original && (!existingLease || !("activity" in pending))) ||
		(original !== undefined && original !== pending.identity) || !matchesGeneration(pending, generation)) {
		return finishSuperseded();
	}

	let superseded = false;
	const complete = withClosedRelayRoster(scope.key, scope.launchCwd, {
		existingLeaseOnly: existingLease,
		inspect(root, heldGeneration) {
			const current = file ? readPending(file) : pending;
			const present = identity(root);
			superseded = !current || !matchesGeneration(current, heldGeneration) ||
				(present !== current.identity && (!!present || !file || !("activity" in current)));
			return superseded ? "superseded" : "ready";
		},
		detach(root, heldGeneration) {
			const current = file ? readPending(file) : pending;
			if (!current || current.detached || identity(root) !== current.identity || !matchesGeneration(current, heldGeneration)) {
				throw new Error("Relay cleanup target changed while being fenced.");
			}
			const bound = { identity: current.identity, activity: heldGeneration.activity };
			if (!file && "retries" in intent) {
				// Do not arm a direct retry until both writer fences are held.
				intent.retries.set(scope.queue, current);
				file = path.join(scope.queue, publishIntent(scope, bound));
				intent.retries.set(scope.queue, true);
			} else if (file && !("activity" in current)) {
				writePending(file, bound);
			}
			if (!file || directory(archivePath(file))) throw new Error("Unverified relay cleanup archive target.");
			fs.renameSync(root, archivePath(file));
		},
		finish() {
			const current = file && readPending(file);
			return Boolean(file && current && finishArchive(scope, file, current, true));
		},
	});
	if (!complete) return false;
	if (superseded) return finishSuperseded();
	if (file) clearPending(file);
	return true;
}

function clean(scope: CleanupScope, retries?: DirectRetries): boolean {
	try {
		if (!directory(path.dirname(scope.sessions)) || !directory(scope.sessions)) {
			retries?.delete(scope.queue);
			return true;
		}
		const entries = queueEntries(scope).filter((name) => JOB_NAME.test(name));
		let complete = true;
		if (retries) {
			const saved = retries.get(scope.queue);
			if (entries.length) {
				retries.set(scope.queue, true);
			} else if (saved !== true) {
				let request = saved;
				if (!request) {
					directory(path.dirname(scope.lease));
					const lease = new RelayLifecycleLock(scope.lease);
					const { activity } = lease.generation();
					const original = identity(scope.root);
					// Do not pair a replaced directory with another generation's intent.
					if (!original || lease.generation().activity !== activity) return true;
					request = { identity: original, activity };
				}
				complete = processIntent(scope, { candidate: request, retries });
			}
		}
		for (const name of entries.filter(isPendingEntry)) {
			try {
				if (!processIntent(scope, { file: path.join(scope.queue, name) })) complete = false;
			} catch {
				complete = false;
			}
		}
		// Only older releases leave standalone archives. Never remove a modern
		// archive except through its identity-bearing intent above.
		const current = queueEntries(scope).filter((name) => JOB_NAME.test(name));
		const reserved = new Set(current.filter(isPendingEntry).map((name) => readPending(path.join(scope.queue, name))?.identity));
		for (const name of current) {
			if (!name.startsWith(".retired-") && !name.startsWith(".lease-retired-")) continue;
			try {
				const file = path.join(scope.queue, name);
				const present = identity(file);
				if (present && (reserved.has(present) || !removeArchive(file, present))) complete = false;
			} catch {
				complete = false;
			}
		}
		if (queueEntries(scope).some((name) => JOB_NAME.test(name) && name.startsWith(".archive-"))) complete = false;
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
	const globals = globalThis as typeof globalThis & { [DIRECT_RETRIES]?: DirectRetries; [LEGACY_DIRECT_RETRIES]?: Set<string> };
	const retries = globals[DIRECT_RETRIES] ??= new Map();
	const previous = globals[LEGACY_DIRECT_RETRIES];
	const scope = scopeFor(storageKey, launchCwd);
	// The v1 set means the caller already observed a durable job. Even if
	// another process drained that queue, this retry must never retarget.
	if (previous?.delete(scope.queue)) retries.set(scope.queue, true);
	return clean(scope, retries);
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
