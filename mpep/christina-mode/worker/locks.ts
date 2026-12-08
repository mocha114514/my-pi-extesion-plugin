/** Exclusive lifecycle leases, including coordination with older Christina writers. */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	LEGACY_LOCK_FILE,
	LOCK_FILE,
	type OwnerLock,
} from "./types.ts";
import { fsyncDirectoryBestEffort } from "../storage-fs.ts";
import { liveLockPid, lockProcessFields, validLockPid, type LockRecord } from "./lock-process.ts";

export { ChristinaLifecycleLock } from "./lease-lifecycle.ts";

const DURABLE_LEGACY_FENCE = "christina-writers-v1";
type LegacyOwnerLock = Partial<LockRecord> & { christinaFence?: string };

// Compatibility peers use files; a symlink, directory, or malformed record
// is never evidence that we may reclaim or release the named lock.
function readLockFile(file: string): string {
	if (!fs.lstatSync(file).isFile()) throw new Error(`Not a christina compatibility lock file: ${file}`);
	return fs.readFileSync(file, "utf8");
}

function parseLock(raw: string): LegacyOwnerLock {
	const record = JSON.parse(raw) as LegacyOwnerLock;
	if (!record || typeof record !== "object" || Array.isArray(record) ||
		(record.pid !== undefined && record.pid !== -1 && !validLockPid(record.pid)) ||
		(record.foregroundPid !== undefined && !validLockPid(record.foregroundPid)) ||
		(record.workerPid !== undefined && !validLockPid(record.workerPid)) ||
		(record.pid === undefined && (record.christinaFence !== DURABLE_LEGACY_FENCE || !validLockPid(record.foregroundPid)))) {
		throw new Error("Unverified christina compatibility lock.");
	}
	return record;
}

export class WorkerDirectoryLock {
	readonly ownerId = randomUUID();
	readonly dir: string;
	readonly lockPath: string;
	readonly legacyLockPath: string;

	ownsDirectory = false;
	private provisionalLockOwned = false;
	private readonly ownedFiles = new Set<string>();
	private readonly canReclaimFence?: () => boolean;

	constructor(sessionRootDir: string, dir: string, canReclaimFence?: () => boolean) {
		this.dir = dir;
		this.canReclaimFence = canReclaimFence;
		this.lockPath = path.join(sessionRootDir, LOCK_FILE);
		this.legacyLockPath = path.join(dir, LEGACY_LOCK_FILE);
	}

	private sleepSync(ms: number): void {
		try {
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
		} catch {
			const until = Date.now() + ms;
			while (Date.now() < until) {
				// Fallback busy-wait if SharedArrayBuffer is unavailable.
			}
		}
	}

	private canReclaimEntry(lock: LegacyOwnerLock): boolean {
		if (lock.pid === -1 || validLockPid(lock.pid)) return true;
		return lock.christinaFence === DURABLE_LEGACY_FENCE && validLockPid(lock.foregroundPid) && this.canReclaimFence?.() === true;
	}

	/**
	 * A live foreground PID alone cannot fence old Windows binaries after an
	 * abrupt exit: their migration can rename the whole session directory.
	 * A record without a numeric pid is non-reclaimable to PID-only readers.
	 * New readers recognize the marker and verify the modern writer leases.
	 */
	armDurableFence(): boolean {
		if (!this.verifyCurrentOwnership().ok) return false;
		const { foregroundBirth } = lockProcessFields(process.pid, process.pid);
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			foregroundPid: process.pid,
			foregroundBirth,
			createdAt: Date.now(),
			christinaFence: DURABLE_LEGACY_FENCE,
		} satisfies LegacyOwnerLock);
		for (const target of [this.lockPath, this.legacyLockPath]) {
			const tmp = `${target}.${randomUUID()}.fence.tmp`;
			try {
				fs.writeFileSync(tmp, payload, { flag: "wx", flush: true });
				fs.renameSync(tmp, target);
				if (!fsyncDirectoryBestEffort(path.dirname(target))) return false;
			} catch {
				return false;
			} finally {
				try { fs.rmSync(tmp, { force: true }); } catch { /* The published record is authoritative. */ }
			}
		}
		return true;
	}

	// A legacy reader requires a regular JSON file. Without an atomic
	// no-replace hard link, refuse rather than exposing an empty lock to it.
	private linkPrepopulatedFile(targetPath: string, payload: string): "ok" | "exists" | "error" {
		const tmp = `${targetPath}.${randomUUID()}.tmp`;
		let fd: number | undefined;
		try {
			fd = fs.openSync(tmp, "wx");
			fs.writeFileSync(fd, payload, "utf-8");
			fs.fsyncSync(fd);
			const toClose = fd;
			fd = undefined;
			fs.closeSync(toClose);
			try {
				fs.linkSync(tmp, targetPath);
				this.ownedFiles.add(targetPath);
				return "ok";
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code === "EEXIST") return "exists";
				return "error";
			}
		} catch {
			return "error";
		} finally {
			if (fd !== undefined) {
				const toClose = fd;
				fd = undefined;
				try {
					fs.closeSync(toClose);
				} catch {
					// Ignore.
				}
			}
			try { fs.rmSync(tmp, { force: true }); } catch { /* Unpublished staging is inert. */ }
		}
	}

	private releaseOwnedFile(targetPath: string): boolean {
		try {
			const parsed = parseLock(readLockFile(targetPath));
			if (typeof parsed?.ownerId !== "string" || !parsed.ownerId) return !this.ownedFiles.has(targetPath);
			if (parsed.ownerId === this.ownerId) fs.unlinkSync(targetPath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
				// Retain the owned path for a retry after transient read or unlink failures.
				return !this.ownedFiles.has(targetPath);
			}
		}
		this.ownedFiles.delete(targetPath);
		return true;
	}

	/**
	 * Acquire a reclaim marker atomically via pre-populated `linkSync`, waiting
	 * on live contenders and directory mutexes (`0bd7085`), and reclaiming ONLY
	 * markers whose JSON explicitly proves a dead PID.
	 */
	private acquireMarkerExclusive(markerPath: string, payload: string, depth = 0): boolean {
		for (let attempt = 0; attempt < (depth ? 1 : 8); attempt++) {
			const status = this.linkPrepopulatedFile(markerPath, payload);
			if (status === "ok") return true;
			if (status === "error") return false;

			try {
				const stat = fs.lstatSync(markerPath);
				if (stat.isDirectory()) {
					// Revision 0bd7085 holds `owner.lock.reclaim` via mkdirSync; never delete it.
					this.sleepSync(25);
					continue;
				}
				const raw = readLockFile(markerPath);
				if (!raw.trim()) {
					// Empty file may be a live legacy writer mid-write; wait and never delete unverified.
					this.sleepSync(25);
					continue;
				}
				let holder: Partial<OwnerLock>;
				try {
					holder = parseLock(raw);
				} catch {
					this.sleepSync(25);
					continue;
				}
				if (holder.ownerId === this.ownerId) return true;
				if (!(holder.pid === -1 || validLockPid(holder.pid)) || liveLockPid(holder) !== undefined) {
					this.sleepSync(25);
					continue;
				}
				// A process can also die while holding the GC guard. Reclaim it by
				// the same owner-checked protocol, never by unguarded unlink.
				if (depth >= 3) return false;
				const holderTag = String(holder.ownerId ?? "dead").replace(/[^a-zA-Z0-9_-]/g, "_");
				const guardPath = `${markerPath}.gc.${holderTag}`;
				if (this.acquireMarkerExclusive(guardPath, payload, depth + 1)) {
					try {
						if (readLockFile(markerPath) === raw) {
							fs.unlinkSync(markerPath);
						}
					} catch {
						// Ignore if already gone.
					} finally {
						this.releaseOwnedFile(guardPath);
					}
					if (this.linkPrepopulatedFile(markerPath, payload) === "ok") return true;
					continue;
				}
			} catch {
				// Marker vanished; retry.
			}
			this.sleepSync(25);
		}
		return false;
	}

	private readDeadLegacyOwnerId(legacyLockPath = this.legacyLockPath): string | undefined {
		try {
			const raw = readLockFile(legacyLockPath);
			if (!raw.trim()) return undefined;
			const parsed = parseLock(raw);
			if (liveLockPid(parsed) !== undefined || !this.canReclaimEntry(parsed)) return undefined;
			return typeof parsed.ownerId === "string" && parsed.ownerId.trim() ? parsed.ownerId : undefined;
		} catch {
			return undefined;
		}
	}

	private acquireLegacyLockExclusive(
		allowedOwnerIds?: ReadonlySet<string>,
		legacyLockPath = this.legacyLockPath,
		workerDirPath = this.dir,
	): { ok: true } | { ok: false; holderPid?: number } {
		fs.mkdirSync(workerDirPath, { recursive: true });
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			...lockProcessFields(process.pid, process.pid),
			createdAt: Date.now(),
		} satisfies OwnerLock);

		for (let attempt = 0; attempt < 5; attempt++) {
			const status = this.linkPrepopulatedFile(legacyLockPath, payload);
			if (status === "ok") return { ok: true };
			if (status === "error") return { ok: false };

			let existingOwnerId: string | undefined;
			let existingRaw: string;
			let deadTag: string | undefined;
			try {
				const raw = existingRaw = readLockFile(legacyLockPath);
				if (!raw.trim()) {
					this.sleepSync(40);
					continue;
				}
				const existing = parseLock(raw);
				if (existing.ownerId === this.ownerId) return { ok: true };
				const livePid = liveLockPid(existing);
				if (livePid !== undefined) return { ok: false, holderPid: livePid };
				if (!this.canReclaimEntry(existing)) return { ok: false };
				existingOwnerId = typeof existing.ownerId === "string" && existing.ownerId.trim()
					? existing.ownerId
					: undefined;
				if (!existingOwnerId || !allowedOwnerIds?.has(existingOwnerId)) {
					return { ok: false };
				}
				deadTag = existingOwnerId.replace(/[^a-zA-Z0-9_-]/g, "_");
			} catch {
				this.sleepSync(40);
				continue;
			}

			const reclaimLegacy = `${legacyLockPath}.reclaim.${deadTag}`;
			if (!this.acquireMarkerExclusive(reclaimLegacy, payload)) {
				this.sleepSync(25);
				continue;
			}
			try {
				const currentRaw = readLockFile(legacyLockPath);
				if (currentRaw !== existingRaw) continue;
				const recheck = parseLock(currentRaw);
				const livePid = liveLockPid(recheck);
				if (livePid !== undefined) return { ok: false, holderPid: livePid };
				if (!this.canReclaimEntry(recheck)) return { ok: false };
				if (recheck.ownerId === existingOwnerId) {
					fs.unlinkSync(legacyLockPath);
				}
			} catch {
				// Leave unverified lock untouched; fail closed on retry/exhaustion.
			} finally {
				this.releaseOwnedFile(reclaimLegacy);
			}
		}
		return { ok: false };
	}

	/**
	 * Enforce a single live owner per persistent worker directory using atomic
	 * pre-populated hard-link creation, shared `owner.lock.reclaim` mutex across
	 * stale takeovers, per-dead-owner reclaim
	 * markers released in `finally`, and exclusive `worker/owner.lock.json`.
	 */
	verifyCurrentOwnership(): { ok: true } | { ok: false; holderPid?: number } {
		try {
			const mainLock = parseLock(readLockFile(this.lockPath));
			const legacyLock = parseLock(readLockFile(this.legacyLockPath));
			if (mainLock.ownerId === this.ownerId && legacyLock.ownerId === this.ownerId) {
				return { ok: true };
			}
			const holderPid = liveLockPid(mainLock) ?? liveLockPid(legacyLock);
			this.ownsDirectory = false;
			if (mainLock.ownerId !== this.ownerId) {
				this.provisionalLockOwned = false;
			}
			return { ok: false, holderPid };
		} catch {
			// An unreadable file is not evidence that this instance lost ownership.
			return { ok: false };
		}
	}

	acquireOwnership(): { ok: true; continuousOwnership: boolean } | { ok: false; holderPid?: number } {
		if (this.ownsDirectory) {
			const current = this.verifyCurrentOwnership();
			if (current.ok) return { ok: true, continuousOwnership: true };
			if (this.ownsDirectory || current.holderPid !== undefined) return current;
			// Ownership was stolen/lost while cached; continue into full re-acquisition.
		}
		fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			...lockProcessFields(process.pid, process.pid),
			createdAt: Date.now(),
		} satisfies OwnerLock);
		// Even a fresh hard-link claim must not land in the gap between an old
		// reclaimer's read of a dead lock and its replacement of the primary file.
		const sharedReclaim = `${this.lockPath}.reclaim`;
		if (!this.acquireMarkerExclusive(sharedReclaim, payload)) return { ok: false };
		try {
			const res = this.acquireLockPair(payload);
			if (!res.ok) return res;
			this.ownsDirectory = true;
			return { ok: true, continuousOwnership: false };
		} finally {
			this.releaseOwnedFile(sharedReclaim);
		}
	}

	private acquireLockPair(payload: string): { ok: true } | { ok: false; holderPid?: number } {
		const { lockPath, legacyLockPath, dir: workerDirPath } = this;
		for (let attempt = 0; attempt < 5; attempt++) {
			const strictLink = this.linkPrepopulatedFile(lockPath, payload);
			if (strictLink === "error") return { ok: false };

			if (strictLink === "ok") {
				let legacyRes = this.acquireLegacyLockExclusive(undefined, legacyLockPath, workerDirPath);
				if (!legacyRes.ok && legacyRes.holderPid === undefined) {
					// Recover a verified dead orphan `worker/owner.lock.json` left after a
					// crash between primary and legacy lock unlinks.
					const orphanLegacyId = this.readDeadLegacyOwnerId(legacyLockPath);
					if (orphanLegacyId) {
						legacyRes = this.acquireLegacyLockExclusive(new Set([orphanLegacyId]), legacyLockPath, workerDirPath);
					}
				}
				if (!legacyRes.ok) {
					this.releaseOwnedFile(lockPath);
					return legacyRes;
				}
				return { ok: true };
			}

			let existingRaw: string;
			try {
				existingRaw = readLockFile(lockPath);
			} catch {
				this.sleepSync(15);
				continue;
			}

			let deadTag: string | undefined;
			let deadOwnerId: string | undefined;
			let priorMigratedOwnerId: string | undefined;
			try {
				if (!existingRaw.trim()) {
					this.sleepSync(40);
					continue;
				}
				const existing = parseLock(existingRaw);
				if (existing.ownerId === this.ownerId) {
					const retryAllowed = new Set<string>();
					if (typeof existing.migratedFromOwnerId === "string" && existing.migratedFromOwnerId.trim()) {
						retryAllowed.add(existing.migratedFromOwnerId);
					}
					const orphanLegacyId = this.readDeadLegacyOwnerId(legacyLockPath);
					if (orphanLegacyId) retryAllowed.add(orphanLegacyId);
					const legacyRes = this.acquireLegacyLockExclusive(
						retryAllowed.size > 0 ? retryAllowed : undefined,
						legacyLockPath,
						workerDirPath,
					);
					if (!legacyRes.ok) return legacyRes;
					this.updateLockWorkerPid(undefined, true);
					this.provisionalLockOwned = false;
					return { ok: true };
				}
				const livePid = liveLockPid(existing);
				if (livePid !== undefined) return { ok: false, holderPid: livePid };
				if (!this.canReclaimEntry(existing)) return { ok: false };
				if (typeof existing.ownerId === "string" && existing.ownerId.trim()) {
					deadOwnerId = existing.ownerId;
				}
				if (typeof existing.migratedFromOwnerId === "string" && existing.migratedFromOwnerId.trim()) {
					priorMigratedOwnerId = existing.migratedFromOwnerId;
				}
				deadTag = (deadOwnerId ?? `pid-${existing.pid}`).replace(/[^a-zA-Z0-9_-]/g, "_");
			} catch {
				this.sleepSync(40);
				continue;
			}

			// Also use the per-dead-owner mutex honored by mixed revisions.
			const reclaimMutex = `${lockPath}.reclaim.${deadTag}`;
			if (!this.acquireMarkerExclusive(reclaimMutex, payload)) {
				this.sleepSync(25);
				continue;
			}
			try {
				let recheckOwnerId: string | undefined;
				let recheckMigrated: string | undefined;
				try {
					const recheckRaw = readLockFile(lockPath);
					if (recheckRaw !== existingRaw) continue;
					const recheck = parseLock(recheckRaw);
					recheckOwnerId = typeof recheck.ownerId === "string" ? recheck.ownerId : undefined;
					recheckMigrated = typeof recheck.migratedFromOwnerId === "string" ? recheck.migratedFromOwnerId : undefined;
					const livePid = liveLockPid(recheck);
					if (livePid !== undefined) return { ok: false, holderPid: livePid };
					if (!this.canReclaimEntry(recheck)) return { ok: false };
				} catch {
					return { ok: false };
				}
				if (deadOwnerId !== undefined && recheckOwnerId !== deadOwnerId) {
					continue;
				}
				// Record migratedFromOwnerId while replacing owner.lock so if this process
				// crashes before updating worker/owner.lock.json, the next reclaimer can
				// cleanly finish migrating the two-lock pair.
				const rootLegacyId = recheckMigrated ?? priorMigratedOwnerId ?? recheckOwnerId ?? deadOwnerId;
				const takeoverPayload = JSON.stringify({
					ownerId: this.ownerId,
					...lockProcessFields(process.pid, process.pid),
					...(rootLegacyId ? { migratedFromOwnerId: rootLegacyId } : {}),
					createdAt: Date.now(),
				} satisfies OwnerLock);
				try {
					fs.unlinkSync(lockPath);
				} catch (unlinkErr) {
					if ((unlinkErr as NodeJS.ErrnoException).code !== "ENOENT") {
						this.sleepSync(15);
						continue;
					}
				}
				if (this.linkPrepopulatedFile(lockPath, takeoverPayload) !== "ok") {
					continue;
				}
				const verified = parseLock(readLockFile(lockPath));
				if (verified.ownerId !== this.ownerId) {
					return { ok: false };
				}
				this.provisionalLockOwned = true;
				const allowedLegacyIds = new Set<string>();
				if (recheckOwnerId) allowedLegacyIds.add(recheckOwnerId);
				if (deadOwnerId) allowedLegacyIds.add(deadOwnerId);
				if (rootLegacyId) allowedLegacyIds.add(rootLegacyId);
				// Also include any verified dead legacy lock left behind when a previous
				// acquirer crashed between creating primary `owner.lock` and claiming
				// `worker/owner.lock.json`.
				const orphanLegacyId = this.readDeadLegacyOwnerId(legacyLockPath);
				if (orphanLegacyId) allowedLegacyIds.add(orphanLegacyId);
				const legacyRes = this.acquireLegacyLockExclusive(allowedLegacyIds, legacyLockPath, workerDirPath);
				if (!legacyRes.ok) {
					if (legacyRes.holderPid !== undefined) {
						this.releaseOwnedFile(lockPath);
						this.provisionalLockOwned = false;
					}
					return legacyRes;
				}
				this.updateLockWorkerPid(undefined, true);
				this.provisionalLockOwned = false;
				return { ok: true };
			} finally {
				this.releaseOwnedFile(reclaimMutex);
			}
		}
		return { ok: false };
	}

	updateLockWorkerPid(workerPid: number | undefined, allowBeforeOwned = false): boolean {
		if (!this.ownsDirectory && !allowBeforeOwned) return true;
		// Publish `pid` as the live workerPid while running so older lock readers
		// (`b1865d2`, `98838f7`) that only inspect `existing.pid` also refuse takeover
		// if the foreground process dies before the worker finishes shutting down.
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			...lockProcessFields(workerPid ?? process.pid, process.pid, workerPid),
			createdAt: Date.now(),
		} satisfies OwnerLock);
		let allOk = true;
		for (const target of [this.lockPath, this.legacyLockPath]) {
			let fd: number | undefined;
			const tmp = `${target}.${process.pid}.${this.ownerId}.upd.tmp`;
			try {
				const existing = parseLock(readLockFile(target));
				if (existing.ownerId !== this.ownerId) {
					allOk = false;
					continue;
				}
				fd = fs.openSync(tmp, "wx");
				fs.writeFileSync(fd, payload, "utf-8");
				const toClose = fd;
				fd = undefined;
				fs.closeSync(toClose);
				fs.renameSync(tmp, target);
			} catch {
				allOk = false;
				if (fd !== undefined) {
					const toClose = fd;
					fd = undefined;
					try {
						fs.closeSync(toClose);
					} catch {
						// Ignore.
					}
				}
				fs.rmSync(tmp, { force: true });
			}
		}
		return allOk;
	}

	private rollbackProvisionalLockPreservingProvenance(): boolean {
		const tmp = `${this.lockPath}.${randomUUID()}.rollback.tmp`;
		try {
			const existing = parseLock(readLockFile(this.lockPath));
			if (existing.ownerId !== this.ownerId || !existing.migratedFromOwnerId?.trim()) {
				return this.releaseOwnedFile(this.lockPath);
			}
			// Retain the dead predecessor's provenance for legacy lock reclaimers.
			fs.writeFileSync(tmp, JSON.stringify({
				ownerId: existing.migratedFromOwnerId,
				pid: -1,
				createdAt: existing.createdAt ?? Date.now(),
			} satisfies OwnerLock), { flag: "wx" });
			fs.renameSync(tmp, this.lockPath);
			this.ownedFiles.delete(this.lockPath);
			return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code === "ENOENT" && this.releaseOwnedFile(this.lockPath);
		} finally {
			try { fs.rmSync(tmp, { force: true }); } catch { /* Keep the current lock intact. */ }
		}
	}

	releaseOwnership(): boolean {
		this.ownsDirectory = false;
		if (this.provisionalLockOwned && this.rollbackProvisionalLockPreservingProvenance()) {
			this.provisionalLockOwned = false;
		}
		// Keep the root fence until the nested old-client lock is gone.
		const legacyReleased = this.releaseOwnedFile(this.legacyLockPath);
		for (const owned of this.ownedFiles) {
			if (owned === this.legacyLockPath) continue;
			if (owned === this.lockPath && (this.provisionalLockOwned || !legacyReleased)) continue;
			this.releaseOwnedFile(owned);
		}
		return !this.provisionalLockOwned && this.ownedFiles.size === 0;
	}
}
