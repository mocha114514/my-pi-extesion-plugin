import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { mainSessionDir, rosterLockDir, sanitizeId, sessionsDir } from "../paths.ts";
import { ChristinaRosterStore, verifyEphemeralRosterMetadata, verifyNoChristinaWriters, withClosedChristinaRoster } from "../roster-store.ts";
import { fsyncDirectoryBestEffort } from "../storage-fs.ts";
import type { LeaseGeneration } from "./lease-lifecycle.ts";
import { ChristinaLifecycleLock } from "./locks.ts";

const CLEANUP_DIR = ".ephemeral-cleanup";
const JOB_NAME = /^(?:\.retired-|\.lease-retired-|\.archive-|pending-)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DIRECT_RETRIES = Symbol.for("mpep.christina-mode.ephemeral-cleanup-retries.v2");
const LEGACY_DIRECT_RETRIES = Symbol.for("mpep.christina-mode.ephemeral-cleanup-retries.v1");

type CleanupPhase = { detached?: true; deleting?: never } | { detached: true; deleting: true };
type PendingCleanup = { identity: string } & CleanupPhase & ({ activity: string | null } | { epoch: number });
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
		if (!stat.isDirectory()) throw new Error(`Not a christina cleanup directory: ${dir}`);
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
	if (stat?.ino === 0n) throw new Error(`Christina cleanup cannot verify directory identity: ${dir}`);
	return stat && `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function readPending(file: string): PendingCleanup | undefined {
	try {
		if (!fs.lstatSync(file).isFile()) throw new Error("Not a christina cleanup marker file");
		const record = JSON.parse(fs.readFileSync(file, "utf8")) as PendingCleanup;
		if (typeof record?.identity === "string" && /^\d+:\d+:-?\d+$/.test(record.identity) &&
			(record.detached === undefined || record.detached === true) &&
			(record.deleting === undefined || record.deleting === true && record.detached === true)) {
			if ("activity" in record && !("epoch" in record) &&
				(record.activity === null || typeof record.activity === "string" && record.activity)) return record;
			if ("epoch" in record && !("activity" in record) && Number.isSafeInteger(record.epoch) && record.epoch > 0) return record;
		}
		throw new Error("Invalid christina cleanup marker");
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
		if (!fsyncDirectoryBestEffort(path.dirname(file))) throw new Error("Could not sync christina cleanup intent.");
	} finally {
		try { fs.unlinkSync(temporary); } catch { /* Unpublished markers are inert. */ }
	}
}

function publishIntent(scope: CleanupScope, request: PendingCleanup): string {
	ensureDirectory(scope.cleanup);
	ensureDirectory(scope.queue);
	if (!fsyncDirectoryBestEffort(scope.sessions) || !fsyncDirectoryBestEffort(scope.cleanup)) {
		throw new Error("Could not sync the christina cleanup queue.");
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
		const store = ChristinaRosterStore.current(storageKey, launchCwd);
		if (!store) return false;
		store.assertOpen();
		const original = identity(scope.root);
		const generation = new ChristinaLifecycleLock(scope.lease).generation();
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

function verifyArchive(archive: string): void {
	verifyNoChristinaWriters(path.join(archive, "workers"));
	verifyEphemeralRosterMetadata(archive);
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

function findArchive(scope: CleanupScope, file: string, current: PendingCleanup): string | undefined {
	const archive = archivePath(file);
	const present = identity(archive);
	if (present) {
		if (present !== current.identity) throw new Error("Christina cleanup archive identity changed.");
		return archive;
	}
	if (current.detached) return undefined;
	// Older cleaners detached to random names. Only the exact inode named by
	// the marker can authorize completion and retirement of its old lease.
	const previous = queueEntries(scope).filter((name) => JOB_NAME.test(name) && name.startsWith(".retired-"))
		.map((name) => path.join(scope.queue, name)).filter((dir) => identity(dir) === current.identity);
	if (previous.length > 1) throw new Error("Ambiguous christina cleanup archive.");
	return previous[0];
}

function finishArchive(scope: CleanupScope, file: string, current: PendingCleanup, requireProof: boolean): boolean {
	const archive = archivePath(file);
	const present = findArchive(scope, file, current);
	if (!present && !current.detached) return !requireProof;
	if (present && !current.deleting) {
		// Detachment alone (including older detached markers) proves nothing
		// about the contents. Record verification before recursive removal can
		// partially destroy the very evidence that let us verify the archive.
		verifyArchive(present);
		if (identity(present) !== current.identity) return false;
		if (present !== archive) {
			if (directory(archive)) return false;
			fs.renameSync(present, archive);
		}
		if (identity(archive) !== current.identity || !fsyncDirectoryBestEffort(scope.sessions)) return false;
		writePending(file, { ...current, detached: true, deleting: true });
	} else if (!fsyncDirectoryBestEffort(scope.queue)) {
		// A retry may see a deletion marker whose rename was not yet synced.
		return false;
	}
	// A verified phase only applies to the same physical directory at the
	// exact marker-derived path, never to a same-name successor.
	return removeArchive(archive, current.identity);
}

function processIntent(scope: CleanupScope, intent: CleanupIntent): boolean {
	let file = "file" in intent ? intent.file : undefined;
	const pending = "candidate" in intent ? intent.candidate : readPending(intent.file);
	if (!pending) return true;
	directory(path.dirname(scope.lease));
	const existingLease = !!directory(scope.lease);
	let superseded = false;
	const complete = withClosedChristinaRoster(scope.key, scope.launchCwd, {
		existingLeaseOnly: existingLease,
		preflightArchive() {
			const current = file && readPending(file);
			const archive = file && current && findArchive(scope, file, current);
			if (archive && !current.deleting) verifyNoChristinaWriters(path.join(archive, "workers"));
		},
		inspect(root, heldGeneration) {
			const current = file ? readPending(file) : pending;
			if (!current) return "superseded";
			const present = identity(root);
			superseded = !matchesGeneration(current, heldGeneration) ||
				(present !== current.identity && (!!present || !file));
			// A successor's root and lease are out of scope. Its maintenance
			// fence still serializes any changes to the older archive and marker.
			if (superseded) return file ? "finish-only" : "superseded";
			if (file && "epoch" in current && (present === current.identity || current.detached || findArchive(scope, file, current))) {
				// The numeric head advanced for maintenance, not for a reopen.
				// Bind the proven legacy intent to activity before any further retry.
				const { epoch: _epoch, ...target } = current;
				writePending(file, { ...target, activity: heldGeneration.activity });
			}
			return "ready";
		},
		detach(root, heldGeneration) {
			const current = file ? readPending(file) : pending;
			if (!current || current.detached || identity(root) !== current.identity || !matchesGeneration(current, heldGeneration)) {
				throw new Error("Christina cleanup target changed while being fenced.");
			}
			const bound = { identity: current.identity, activity: heldGeneration.activity };
			if (!file && "retries" in intent) {
				file = path.join(scope.queue, publishIntent(scope, bound));
				intent.retries.set(scope.queue, true);
			}
			if (!file || directory(archivePath(file))) throw new Error("Unverified christina cleanup archive target.");
			fs.renameSync(root, archivePath(file));
		},
		finish() {
			const current = file && readPending(file);
			return Boolean(file && current && finishArchive(scope, file, current, !superseded));
		},
	});
	if (!complete) return false;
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
					const lease = new ChristinaLifecycleLock(scope.lease);
					const { activity } = lease.generation();
					const original = identity(scope.root);
					// Do not pair a replaced directory with another generation's intent.
					if (!original || lease.generation().activity !== activity) return true;
					request = { identity: original, activity };
					// Preflight can fail before either fence is held. Keep the first
					// consistent sample so another generation cannot become the target.
					retries.set(scope.queue, request);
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
			if (name.startsWith(".lease-retired-")) {
				// No roster marker binds these older lease directories to an
				// inode. Do not treat them as verified worker archives.
				complete = false;
				continue;
			}
			if (!name.startsWith(".retired-")) continue;
			try {
				const file = path.join(scope.queue, name);
				const present = identity(file);
				if (!present) continue;
				if (reserved.has(present)) {
					complete = false;
					continue;
				}
				verifyArchive(file);
				if (!removeArchive(file, present)) complete = false;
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

/** Make one recovery pass only over recorded jobs in this launch's christina cache. */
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
