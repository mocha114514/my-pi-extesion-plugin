/** Exclusive lifecycle leases and the compatibility protocol for old Pi clients. */

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	isPidAlive,
	LEGACY_LOCK_FILE,
	LOCK_FILE,
	type OwnerLock,
} from "./types.ts";

const DURABLE_LEGACY_FENCE = "relay-writers-v1";
type LegacyOwnerLock = Partial<OwnerLock> & { relayFence?: string };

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

	private isLockEntryAlive(lock: Partial<OwnerLock>): number | undefined {
		for (const candidate of [lock.pid, lock.foregroundPid, lock.workerPid]) {
			if (typeof candidate === "number" && isPidAlive(candidate)) {
				return candidate;
			}
		}
		return undefined;
	}

	private canReclaimEntry(lock: LegacyOwnerLock): boolean {
		if (Number.isInteger(lock.pid)) return true;
		return lock.relayFence === DURABLE_LEGACY_FENCE && Number.isInteger(lock.foregroundPid) &&
			lock.foregroundPid! > 0 && this.canReclaimFence?.() === true;
	}

	/**
	 * A live foreground PID alone cannot fence old Windows binaries after an
	 * abrupt exit: their migration can rename the whole session directory.
	 * A record without a numeric pid is non-reclaimable to PID-only readers.
	 * New readers recognize the marker and verify the modern writer leases.
	 */
	armDurableFence(): boolean {
		if (!this.verifyCurrentOwnership().ok) return false;
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			foregroundPid: process.pid,
			createdAt: Date.now(),
			relayFence: DURABLE_LEGACY_FENCE,
		} satisfies LegacyOwnerLock);
		for (const target of [this.lockPath, this.legacyLockPath]) {
			const tmp = `${target}.${randomUUID()}.fence.tmp`;
			try {
				fs.writeFileSync(tmp, payload, { flag: "wx" });
				fs.renameSync(tmp, target);
			} catch {
				return false;
			} finally {
				try { fs.rmSync(tmp, { force: true }); } catch { /* The published record is authoritative. */ }
			}
		}
		return true;
	}

	private linkStrictPrepopulatedFile(targetPath: string, payload: string): "ok" | "exists" | "no_hardlink" | "error" {
		const tmp = `${targetPath}.${process.pid}.${this.ownerId}.tmp`;
		let fd: number | undefined;
		try {
			fd = fs.openSync(tmp, "wx");
			fs.writeFileSync(fd, payload, "utf-8");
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
				if (code === "EPERM" || code === "ENOTSUP" || code === "EXDEV") return "no_hardlink";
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
			fs.rmSync(tmp, { force: true });
		}
	}

	private exclusiveCreatePrepopulatedFile(targetPath: string, payload: string): "ok" | "exists" | "error" {
		let fd: number | undefined;
		try {
			fd = fs.openSync(targetPath, "wx");
		} catch (wxErr) {
			return (wxErr as NodeJS.ErrnoException).code === "EEXIST" ? "exists" : "error";
		}
		try {
			fs.writeFileSync(fd, payload, "utf-8");
			// Clear tracked fd BEFORE closeSync so an EIO/EDQUOT close failure
			// never closes the already-released descriptor number a second time.
			const toClose = fd;
			fd = undefined;
			fs.closeSync(toClose);
			this.ownedFiles.add(targetPath);
			return "ok";
		} catch {
			if (fd !== undefined) {
				const toClose = fd;
				fd = undefined;
				try {
					fs.closeSync(toClose);
				} catch {
					// Ignore.
				}
			}
			try {
				fs.unlinkSync(targetPath);
			} catch {
				// Ignore.
			}
			return "error";
		}
	}

	private linkPrepopulatedFile(targetPath: string, payload: string): "ok" | "exists" | "error" {
		const strict = this.linkStrictPrepopulatedFile(targetPath, payload);
		if (strict !== "no_hardlink") return strict;
		return this.exclusiveCreatePrepopulatedFile(targetPath, payload);
	}

	private releaseOwnedFile(targetPath: string): boolean {
		try {
			const parsed = JSON.parse(fs.readFileSync(targetPath, "utf-8")) as Partial<OwnerLock> | null;
			if (parsed?.ownerId === this.ownerId) fs.unlinkSync(targetPath);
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
				const stat = fs.statSync(markerPath);
				if (stat.isDirectory()) {
					// Revision 0bd7085 holds `owner.lock.reclaim` via mkdirSync; never delete it.
					this.sleepSync(25);
					continue;
				}
				const raw = fs.readFileSync(markerPath, "utf-8");
				if (!raw.trim()) {
					// Empty file may be a live legacy writer mid-write; wait and never delete unverified.
					this.sleepSync(25);
					continue;
				}
				let holder: Partial<OwnerLock>;
				try {
					holder = JSON.parse(raw) as Partial<OwnerLock>;
				} catch {
					this.sleepSync(25);
					continue;
				}
				if (holder.ownerId === this.ownerId) return true;
				if (!Number.isInteger(holder.pid) || this.isLockEntryAlive(holder) !== undefined) {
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
						if (fs.readFileSync(markerPath, "utf-8") === raw) {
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
			const raw = fs.readFileSync(legacyLockPath, "utf-8");
			if (!raw.trim()) return undefined;
			const parsed = JSON.parse(raw) as LegacyOwnerLock;
			if (this.isLockEntryAlive(parsed) !== undefined || !this.canReclaimEntry(parsed)) return undefined;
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
			pid: process.pid,
			foregroundPid: process.pid,
			createdAt: Date.now(),
		} satisfies OwnerLock);

		for (let attempt = 0; attempt < 5; attempt++) {
			const status = this.linkPrepopulatedFile(legacyLockPath, payload);
			if (status === "ok") return { ok: true };
			if (status === "error") return { ok: false };

			let existingOwnerId: string | undefined;
			let deadTag: string | undefined;
			try {
				const raw = fs.readFileSync(legacyLockPath, "utf-8");
				if (!raw.trim()) {
					this.sleepSync(40);
					continue;
				}
				const existing = JSON.parse(raw) as LegacyOwnerLock;
				if (existing.ownerId === this.ownerId) return { ok: true };
				const livePid = this.isLockEntryAlive(existing);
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
				const recheck = JSON.parse(fs.readFileSync(legacyLockPath, "utf-8")) as LegacyOwnerLock;
				const livePid = this.isLockEntryAlive(recheck);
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
	 * both stale takeovers and no-hard-link fallbacks, per-dead-owner reclaim
	 * markers released in `finally`, and exclusive `worker/owner.lock.json`.
	 */
	verifyCurrentOwnership(): { ok: true } | { ok: false; holderPid?: number } {
		try {
			const mainLock = JSON.parse(fs.readFileSync(this.lockPath, "utf-8")) as Partial<OwnerLock>;
			const legacyLock = JSON.parse(fs.readFileSync(this.legacyLockPath, "utf-8")) as Partial<OwnerLock>;
			if (mainLock.ownerId === this.ownerId && legacyLock.ownerId === this.ownerId) {
				return { ok: true };
			}
			const holderPid = this.isLockEntryAlive(mainLock) ?? this.isLockEntryAlive(legacyLock);
			this.ownsDirectory = false;
			if (mainLock.ownerId !== this.ownerId) {
				this.provisionalLockOwned = false;
			}
			return { ok: false, holderPid };
		} catch {
			this.ownsDirectory = false;
			return { ok: false };
		}
	}

	acquireOwnership(): { ok: true; continuousOwnership: boolean } | { ok: false; holderPid?: number } {
		if (this.ownsDirectory) {
			const current = this.verifyCurrentOwnership();
			if (current.ok) return { ok: true, continuousOwnership: true };
			if (current.holderPid !== undefined) return current;
			// Ownership was stolen/lost while cached; continue into full re-acquisition.
		}
		fs.mkdirSync(path.dirname(this.lockPath), { recursive: true });
		const payload = JSON.stringify({
			ownerId: this.ownerId,
			pid: process.pid,
			foregroundPid: process.pid,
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
			const strictLink = this.linkStrictPrepopulatedFile(lockPath, payload);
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

			if (strictLink === "no_hardlink") {
				const fallbackCreate = this.exclusiveCreatePrepopulatedFile(lockPath, payload);
				if (fallbackCreate === "error") return { ok: false };
				if (fallbackCreate === "ok") {
					let legacyRes = this.acquireLegacyLockExclusive(undefined, legacyLockPath, workerDirPath);
					if (!legacyRes.ok && legacyRes.holderPid === undefined) {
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
			}

			let existingRaw: string;
			try {
				existingRaw = fs.readFileSync(lockPath, "utf-8");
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
				const existing = JSON.parse(existingRaw) as LegacyOwnerLock;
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
				const livePid = this.isLockEntryAlive(existing);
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
					const recheckRaw = fs.readFileSync(lockPath, "utf-8");
					const recheck = JSON.parse(recheckRaw) as LegacyOwnerLock;
					recheckOwnerId = typeof recheck.ownerId === "string" ? recheck.ownerId : undefined;
					recheckMigrated = typeof recheck.migratedFromOwnerId === "string" ? recheck.migratedFromOwnerId : undefined;
					const livePid = this.isLockEntryAlive(recheck);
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
					pid: process.pid,
					foregroundPid: process.pid,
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
				const verified = JSON.parse(fs.readFileSync(lockPath, "utf-8")) as Partial<OwnerLock>;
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
			pid: workerPid ?? process.pid,
			foregroundPid: process.pid,
			...(workerPid !== undefined ? { workerPid } : {}),
			createdAt: Date.now(),
		} satisfies OwnerLock);
		let allOk = true;
		for (const target of [this.lockPath, this.legacyLockPath]) {
			let fd: number | undefined;
			const tmp = `${target}.${process.pid}.${this.ownerId}.upd.tmp`;
			try {
				const existing = JSON.parse(fs.readFileSync(target, "utf-8")) as Partial<OwnerLock>;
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
			const existing = JSON.parse(fs.readFileSync(this.lockPath, "utf-8")) as Partial<OwnerLock>;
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
		for (const owned of this.ownedFiles) {
			if (this.provisionalLockOwned && owned === this.lockPath) continue;
			this.releaseOwnedFile(owned);
		}
		return !this.provisionalLockOwned && this.ownedFiles.size === 0;
	}
}

interface LeaseHead {
	epoch: number;
	record?: OwnerLock;
}

/**
 * The next numbered directory is an uncontended atomic claim, not a stale
 * file to check and unlink. Its staged replacement is non-empty, so rename
 * cannot overwrite another published claim. A closed claim is a tombstone;
 * neither close nor stale recovery ever removes the highest epoch.
 */
export class RelayLifecycleLock {
	readonly ownerId = randomUUID();
	private epoch: number | undefined;
	private readonly dir: string;

	constructor(dir: string) {
		this.dir = dir;
	}

	private recordPath(epoch: number): string {
		return path.join(this.dir, String(epoch), "owner.json");
	}

	private head(): LeaseHead {
		let entries: string[];
		try {
			if (!fs.lstatSync(this.dir).isDirectory()) throw new Error(`Not a lease directory: ${this.dir}`);
			entries = fs.readdirSync(this.dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return { epoch: 0 };
			throw error;
		}
		let epoch = 0;
		for (const entry of entries) {
			if (!/^[1-9]\d*$/.test(entry)) continue;
			const number = Number(entry);
			if (!Number.isSafeInteger(number)) throw new Error(`Invalid relay lease epoch: ${entry}`);
			epoch = Math.max(epoch, number);
		}
		if (!epoch) return { epoch };
		const record: OwnerLock = JSON.parse(fs.readFileSync(this.recordPath(epoch), "utf8"));
		const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0;
		if (!record || typeof record.ownerId !== "string" || !record.ownerId ||
			(!validPid(record.pid) && record.pid !== -1) ||
			(record.foregroundPid !== undefined && !validPid(record.foregroundPid)) ||
			(record.workerPid !== undefined && !validPid(record.workerPid))) {
			throw new Error(`Unverified relay lease: ${this.dir}`);
		}
		return { epoch, record };
	}

	private livePid(record?: OwnerLock): number | undefined {
		return [record?.pid, record?.foregroundPid, record?.workerPid]
			.find((pid) => pid !== undefined && isPidAlive(pid));
	}

	/** Unknown or unreadable ownership throws rather than reporting the directory is idle. */
	activePid(): number | undefined {
		return this.livePid(this.head().record);
	}

	get ownsDirectory(): boolean {
		return this.epoch !== undefined;
	}

	verifyCurrentOwnership(): { ok: true } | { ok: false; holderPid?: number } {
		try {
			const head = this.head();
			return this.epoch === head.epoch && head.record?.ownerId === this.ownerId && head.record.pid !== -1
				? { ok: true }
				: { ok: false, holderPid: this.livePid(head.record) };
		} catch {
			return { ok: false };
		}
	}

	acquireOwnership(): { ok: true; continuousOwnership: boolean } | { ok: false; holderPid?: number } {
		if (this.ownsDirectory && this.verifyCurrentOwnership().ok) return { ok: true, continuousOwnership: true };
		this.epoch = undefined;
		try {
			fs.mkdirSync(this.dir, { recursive: true });
			const head = this.head();
			const holderPid = this.livePid(head.record);
			if (holderPid !== undefined) return { ok: false, holderPid };
			const epoch = head.epoch + 1;
			if (!Number.isSafeInteger(epoch)) return { ok: false };
			const staged = fs.mkdtempSync(path.join(this.dir, ".claim-"));
			try {
				fs.writeFileSync(path.join(staged, "owner.json"), this.payload(process.pid), { flag: "wx" });
				fs.renameSync(staged, path.join(this.dir, String(epoch)));
			} finally {
				try { fs.rmSync(staged, { recursive: true, force: true }); } catch { /* Unpublished staging is inert. */ }
			}
			this.epoch = epoch;
			const verified = this.verifyCurrentOwnership();
			if (!verified.ok) {
				this.epoch = undefined;
				return verified;
			}
			return { ok: true, continuousOwnership: false };
		} catch {
			return { ok: false };
		}
	}

	private payload(pid: number, workerPid?: number): string {
		return JSON.stringify({
			ownerId: this.ownerId,
			pid,
			...(workerPid !== undefined ? { foregroundPid: process.pid, workerPid } : {}),
			createdAt: Date.now(),
		} satisfies OwnerLock);
	}

	private publish(pid: number, workerPid?: number): boolean {
		if (this.epoch === undefined || !this.verifyCurrentOwnership().ok) return false;
		const recordPath = this.recordPath(this.epoch);
		const tmp = `${recordPath}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(tmp, this.payload(pid, workerPid), { flag: "wx" });
			fs.renameSync(tmp, recordPath);
			return true;
		} catch {
			return false;
		} finally {
			try { fs.rmSync(tmp, { force: true }); } catch { /* Leave the last published record intact. */ }
		}
	}

	updateLockWorkerPid(workerPid: number | undefined): boolean {
		return this.publish(workerPid ?? process.pid, workerPid);
	}

	releaseOwnership(): boolean {
		if (this.epoch === undefined) return true;
		if (!this.publish(-1)) {
			try {
				const current = this.head();
				if (current.epoch === this.epoch && current.record?.ownerId === this.ownerId && current.record.pid !== -1) {
					return false; // Keep the epoch so a later release can retry the tombstone.
				}
			} catch {
				return false;
			}
		}
		this.epoch = undefined;
		return true;
	}

	/** The worker cannot enter Pi until its own PID is durably visible to a future owner. */
	workerStartupEnv(): Record<string, string> {
		if (this.epoch === undefined || !this.verifyCurrentOwnership().ok) throw new Error("Relay worker lease was lost before spawn.");
		const nodeOptions = process.env.NODE_OPTIONS;
		const gate = JSON.stringify({ file: this.recordPath(this.epoch), owner: this.ownerId, parent: process.pid, nodeOptions });
		return {
			MPEP_RELAY_START_GATE: gate,
			NODE_OPTIONS: `${nodeOptions ? `${nodeOptions} ` : ""}--import=data:text/javascript,${encodeURIComponent(WORKER_START_GATE)}`,
		};
	}
}

// A foreground crash between spawn() and PID publication must not leave an
// unrecorded writer running Pi. Restore NODE_OPTIONS before loading Pi so its
// own subprocesses never inherit this process-specific startup gate.
const WORKER_START_GATE = `
import { readFileSync } from "node:fs";
if (process.env.MPEP_RELAY_START_GATE) {
	const gate = JSON.parse(process.env.MPEP_RELAY_START_GATE);
	delete process.env.MPEP_RELAY_START_GATE;
	if (gate.nodeOptions === undefined) delete process.env.NODE_OPTIONS;
	else process.env.NODE_OPTIONS = gate.nodeOptions;
	const wait = new Int32Array(new SharedArrayBuffer(4));
	const deadline = Date.now() + 5000;
	for (;;) {
		let record;
		try { record = JSON.parse(readFileSync(gate.file, "utf8")); } catch { process.exit(1); }
		if (record.ownerId !== gate.owner || record.pid === -1) process.exit(1);
		if (record.workerPid === process.pid && record.foregroundPid === gate.parent) break;
		try { process.kill(gate.parent, 0); } catch (error) { if (error.code !== "EPERM") process.exit(1); }
		if (Date.now() >= deadline) process.exit(1);
		Atomics.wait(wait, 0, 0, 20);
	}
}
`;
