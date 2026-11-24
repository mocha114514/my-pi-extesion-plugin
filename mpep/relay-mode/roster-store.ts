import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { legacyTrimmedPosixKey, legacyWorkerDir, mainSessionDir, rosterLockDir, sanitizeId, workerDir, workerOrdinal, workersDir } from "./paths.ts";
import { RelayLifecycleLock, WorkerDirectoryLock } from "./worker/locks.ts";
import type { LeaseGeneration } from "./worker/lease-lifecycle.ts";
import { hasWindowsCaseCollision, readSessionHeader } from "./worker/session-files.ts";
import { canonicalizeFsPath, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR, type WorkerMeta } from "./worker/types.ts";

const ACTIVE_ROSTERS = Symbol.for("mpep.relay-mode.active-roster-stores.v1");
const PENDING_RELEASES = Symbol.for("mpep.relay-mode.pending-roster-lock-releases.v3");
const LEGACY_PENDING_RELEASES = Symbol.for("mpep.relay-mode.pending-roster-lock-releases.v2");
const IMPORTS_DIR = ".legacy-imports";
const IMPORT_PAYLOAD = "payload";
const IMPORT_PIN = "source-pin.json";

type Lease = RelayLifecycleLock | WorkerDirectoryLock;

function activeRosters(): Map<string, RelayRosterStore> {
	// Pi can load a fresh module instance on /reload while retaining the fleet.
	const globals = globalThis as typeof globalThis & { [ACTIVE_ROSTERS]?: Map<string, RelayRosterStore> };
	return (globals[ACTIVE_ROSTERS] ??= new Map());
}

interface PendingRelease {
	safe: () => boolean;
	onReleased?: () => void;
	delay: number;
	timer?: ReturnType<typeof setTimeout>;
}

function pendingReleases(): Map<Lease, PendingRelease> {
	const globals = globalThis as typeof globalThis & { [PENDING_RELEASES]?: Map<Lease, PendingRelease> };
	return (globals[PENDING_RELEASES] ??= new Map());
}

function releaseLease(lock: Lease, safe = () => true, onReleased?: () => void): boolean {
	const pending = pendingReleases();
	const retry = pending.get(lock) ?? { safe, delay: 100 };
	if (onReleased) retry.onReleased = onReleased;
	try {
		if (retry.safe() && lock.releaseOwnership()) {
			clearTimeout(retry.timer);
			pending.delete(lock);
			retry.onReleased?.();
			return true;
		}
	} catch { /* Unverifiable ownership must remain queued. */ }
	pending.set(lock, retry);
	if (!retry.timer) {
		// Keep retrying sharing/permission violations without keeping Pi alive.
		retry.timer = setTimeout(() => {
			retry.timer = undefined;
			retry.delay = Math.min(retry.delay * 2, 5000);
			releaseLease(lock);
		}, retry.delay).unref();
	}
	return false;
}

function legacyPendingReleases(): Map<Lease, () => boolean> | undefined {
	const globals = globalThis as typeof globalThis & { [LEGACY_PENDING_RELEASES]?: Map<Lease, () => boolean> };
	return globals[LEGACY_PENDING_RELEASES];
}

function retryReleases(): void {
	const previous = legacyPendingReleases();
	const pending = pendingReleases();
	// Old reload timers only retry while their entry remains in the v2 map.
	// Keep each original safety predicate when transferring responsibility.
	if (previous) {
		for (const [lock, safe] of previous) {
			const queued = pending.get(lock);
			if (!queued) pending.set(lock, { safe, delay: 100 });
			else {
				const current = queued.safe;
				queued.safe = () => safe() && current();
			}
			previous.delete(lock);
		}
	}
	for (const lock of pending.keys()) releaseLease(lock);
}

interface RosterOptions {
	cwd: string;
	mainSessionFile?: string;
	legacyWindowsKey?: string;
}

interface LegacyEntry {
	name: string;
	file: string;
}

interface LegacySnapshot {
	entries: LegacyEntry[];
	oldStage?: string;
	restoreSource?: string;
	storageSlot?: string;
}

function directoryEntries(dir: string): fs.Dirent[] | undefined {
	try {
		if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Not a relay storage directory: ${dir}`);
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function diskIds(dir: string): string[] {
	return (directoryEntries(dir) ?? []).flatMap((entry) => {
		if (workerOrdinal(entry.name) === undefined) return [];
		if (!entry.isDirectory()) throw new Error(`Invalid relay worker slot: ${path.join(dir, entry.name)}`);
		return [entry.name];
	}).sort((a, b) => workerOrdinal(a)! - workerOrdinal(b)!);
}

function compatibilityLock(key: string, launchCwd: string): WorkerDirectoryLock {
	const root = mainSessionDir(key, launchCwd);
	const legacy = legacyWorkerDir(key, launchCwd);
	// Do not acquire or write locks through a symlink in either directory.
	directoryEntries(root);
	directoryEntries(legacy);
	return new WorkerDirectoryLock(root, legacy, () => relayWritersAreGone(workersDir(key, launchCwd)));
}

function requireLease(lock: Lease, resource: string, maintenance = false, existingOnly = false): void {
	const acquired = lock.acquireOwnership(maintenance, existingOnly);
	if (!acquired.ok) {
		const holder = acquired.holderPid === undefined ? "" : ` (PID ${acquired.holderPid})`;
		throw new Error(`Cannot claim ${resource}${holder}: it is active or its ownership cannot be verified.`);
	}
	if (!lock.verifyCurrentOwnership().ok) throw new Error(`Lost ownership of ${resource}.`);
}

export function verifyNoRelayWriters(dir: string): void {
	for (const id of diskIds(dir)) {
		const pid = new RelayLifecycleLock(path.join(dir, id, WORKER_LEASE_DIR)).activePid();
		if (pid !== undefined) throw new Error(`Relay worker ${id} still has an active writer (PID ${pid}).`);
	}
}

function relayWritersAreGone(dir: string): boolean {
	try {
		verifyNoRelayWriters(dir);
		return true;
	} catch {
		return false;
	}
}

function childEntries(dir: string): LegacyEntry[] {
	return (directoryEntries(dir) ?? []).map(({ name }) => ({ name, file: path.join(dir, name) }));
}

function legacyPayload(dir: string): LegacyEntry[] {
	return childEntries(dir).filter(({ name }) => name !== LOCK_FILE && name !== LEGACY_LOCK_FILE &&
		!name.startsWith(`${LOCK_FILE}.`) && !name.startsWith(`${LEGACY_LOCK_FILE}.`));
}

function legacyMeta(entries: LegacyEntry[]): Partial<WorkerMeta> | undefined {
	const metaFile = entries.find(({ name }) => name === META_FILE)?.file;
	if (!metaFile) return undefined;
	const info = fs.lstatSync(metaFile);
	if (!info.isFile() || info.nlink !== 1) return undefined;
	const raw = fs.readFileSync(metaFile, "utf8");
	try {
		return JSON.parse(raw) ?? undefined;
	} catch {
		// Malformed legacy metadata can still be backed by a valid transcript.
		return undefined;
	}
}

function matchesLegacyIdentity(entries: LegacyEntry[], { cwd, mainSessionFile }: RosterOptions, requireMain = false, requireArchive = false): boolean {
	const meta = legacyMeta(entries);
	const savedMain = typeof meta?.mainSessionFile === "string" ? meta.mainSessionFile : "";
	if (savedMain) {
		if (!path.isAbsolute(savedMain) || !mainSessionFile || canonicalizeFsPath(savedMain) !== canonicalizeFsPath(mainSessionFile)) return false;
	} else if (requireMain || hasWindowsCaseCollision(mainSessionFile) || hasWindowsCaseCollision(cwd)) {
		// Even the local key may be the old lowercased key for a different session.
		return false;
	}

	const knownCwds = typeof meta?.cwd === "string" && meta.cwd ? [meta.cwd] : [];
	const knownIds = new Set<string>();
	if (typeof meta?.sessionId === "string" && meta.sessionId) knownIds.add(meta.sessionId);
	let archiveEvidence = false;
	const addHeaderCwd = ({ file }: LegacyEntry) => {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) return false;
		const header = readSessionHeader(file, true);
		if (!header?.id || !header.cwd) return false;
		archiveEvidence = true;
		knownIds.add(header.id);
		knownCwds.push(header.cwd);
		return true;
	};
	let liveEvidence = false;
	for (const entry of entries) {
		if (!entry.name.endsWith(".jsonl")) continue;
		if (!addHeaderCwd(entry)) return false;
		liveEvidence = true;
	}
	if (!liveEvidence) {
		// An orphaned rebase may have left only a backup or staged transcript.
		for (const entry of entries) {
			if (/\.jsonl\.rebased-\d+(?:-[a-f0-9-]+)?\.bak$/.test(entry.name)) addHeaderCwd(entry);
			if (entry.name.startsWith(".rebase-") && fs.lstatSync(entry.file).isDirectory()) {
				for (const child of childEntries(entry.file)) {
					if (child.name.endsWith(".jsonl")) addHeaderCwd(child);
				}
			}
		}
	}
	if (knownIds.size > 1 || (requireArchive && !archiveEvidence)) return false;
	const oldCwd = knownCwds[0];
	if (!oldCwd || !path.isAbsolute(oldCwd)) return false;
	const canonicalOld = canonicalizeFsPath(oldCwd);
	if (!knownCwds.every((saved) => path.isAbsolute(saved) && canonicalizeFsPath(saved) === canonicalOld)) return false;
	if (canonicalOld === canonicalizeFsPath(cwd)) return true;
	if (!savedMain) return false;
	// Only an exact foreground file match can authorize migration from an
	// old, consistently recorded cwd, and only after that cwd has vanished.
	try {
		fs.statSync(oldCwd);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
		throw error;
	}
}

function inspectLegacy(source: string, oldStage: string, options: RosterOptions, requireMain = false): {
	empty: boolean;
	sourceCompatible: boolean;
	snapshots: LegacySnapshot[];
} {
	const legacy = legacyPayload(source);
	const staged = legacyPayload(oldStage);
	const snapshots: LegacySnapshot[] = [];
	// Earlier builds moved pieces into .adopting-w1. Reunite disjoint pieces
	// only after checking their combined identity; never overwrite an overlap.
	const sourceAmbiguous = staged.length > 0 && legacy.length > 0 &&
		(hasWindowsCaseCollision(options.mainSessionFile) || hasWindowsCaseCollision(options.cwd)) && !legacyMeta(legacy)?.mainSessionFile;
	const split = legacy.length > 0 && staged.length > 0;
	const bothHaveLiveHistory = legacy.some(({ name }) => name.endsWith(".jsonl")) && staged.some(({ name }) => name.endsWith(".jsonl"));
	if (split && !sourceAmbiguous && !bothHaveLiveHistory && !staged.some(({ name }) => legacy.some((entry) => entry.name === name))) {
		const combined = [...legacy, ...staged];
		// A split must carry actual transcript evidence and a metadata ID. Cwd
		// alone is shared by independent sessions and cannot bridge fragments.
		if (legacyMeta(combined)?.sessionId && matchesLegacyIdentity(combined, options, requireMain, true)) {
			return { empty: false, sourceCompatible: true, snapshots: [{ entries: combined, oldStage, restoreSource: source }] };
		}
	}
	const matchingSource = legacy.length > 0 && matchesLegacyIdentity(legacy, options, requireMain);
	const standalone = (entries: LegacyEntry[]) => !split || Boolean(legacyMeta(entries)?.sessionId) &&
		matchesLegacyIdentity(entries, options, requireMain || Boolean(options.mainSessionFile), true);
	if (matchingSource && standalone(legacy)) snapshots.push({ entries: legacy });
	if (staged.length && standalone(staged) && matchesLegacyIdentity(staged, options, requireMain)) snapshots.push({ entries: staged, oldStage });
	return { empty: legacy.length === 0 && staged.length === 0, sourceCompatible: legacy.length === 0 || matchingSource, snapshots };
}

function snapshotDigest({ entries, storageSlot }: LegacySnapshot): string {
	const digest = createHash("sha256");
	if (storageSlot) digest.update(JSON.stringify(["storage-slot", storageSlot]));
	const buffer = Buffer.allocUnsafe(64 * 1024);
	const visit = (items: LegacyEntry[], prefix: string) => {
		for (const { name, file } of [...items].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
			const relative = `${prefix}${name}`;
			const stat = fs.lstatSync(file);
			if (stat.isDirectory()) {
				digest.update(JSON.stringify(["directory", relative]));
				visit(childEntries(file), `${relative}/`);
			} else if (stat.isFile()) {
				const content = createHash("sha256");
				const fd = fs.openSync(file, "r");
				try {
					let count: number;
					while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) content.update(buffer.subarray(0, count));
				} finally {
					fs.closeSync(fd);
				}
				digest.update(JSON.stringify(["file", relative, content.digest("hex")]));
			} else {
				throw new Error(`Unsupported legacy archive entry: ${file}`);
			}
		}
	};
	visit(entries, "");
	return digest.digest("hex");
}

/**
 * Directory names are the roster, including allocated slots with no transcript
 * yet. A successful mkdir commits the reservation; a crash before the first
 * start cannot cause the ID to be reused. Reset must never remove the slot.
 */
export class RelayRosterStore {
	private readonly dir: string;
	private readonly leasePath: string;
	private readonly key: string;
	private readonly launchCwd: string;
	private readonly lease: RelayLifecycleLock;
	private legacyGuard?: WorkerDirectoryLock;
	private readonly deferredGuards = new Set<WorkerDirectoryLock>();
	private closed = false;

	private constructor(key: string, launchCwd: string) {
		this.key = key;
		this.launchCwd = launchCwd;
		this.dir = workersDir(key, launchCwd);
		this.leasePath = rosterLockDir(key, launchCwd);
		this.lease = new RelayLifecycleLock(this.leasePath);
	}

	static open(storageKey: string, launchCwd: string, options: RosterOptions): RelayRosterStore {
		retryReleases();
		const store = new RelayRosterStore(storageKey, launchCwd);
		try {
			requireLease(store.lease, "relay roster");
			directoryEntries(mainSessionDir(storageKey, launchCwd));
			verifyNoRelayWriters(store.dir);
			store.adoptLegacy(storageKey, options, false, () => store.resumeImports(options));
			const alias = options.legacyWindowsKey;
			if (alias && sanitizeId(alias) !== sanitizeId(storageKey)) store.adoptLegacy(alias, options, true);
			const trimmed = legacyTrimmedPosixKey(storageKey, options.mainSessionFile);
			if (trimmed && trimmed !== storageKey) store.adoptTrimmedPosix(trimmed, options);
			activeRosters().set(store.leasePath, store);
			return store;
		} catch (error) {
			store.close();
			throw error;
		}
	}

	/** Managers created by the pool borrow, rather than close, its lifecycle lease. */
	static current(storageKey: string, launchCwd: string): RelayRosterStore | undefined {
		return activeRosters().get(rosterLockDir(storageKey, launchCwd));
	}

	private adoptLegacy(key: string, options: RosterOptions, alias: boolean, afterFence?: () => void, requireMain = false): void {
		const source = legacyWorkerDir(key, this.launchCwd);
		const oldStage = path.join(this.dir, alias ? `.adopting-w1-${sanitizeId(key)}` : ".adopting-w1");
		let guard: WorkerDirectoryLock | undefined;
		try {
			directoryEntries(mainSessionDir(key, this.launchCwd));
			const before = inspectLegacy(source, oldStage, options, requireMain);
			// Old Windows builds can rename the whole lowercased session root,
			// including workers/. A related staging archive does not make a
			// foreign singleton in worker/ safe after we release the guard.
			if (!alias && process.platform === "win32" && !before.sourceCompatible) {
				throw new Error("Cannot use this relay roster: its Windows legacy singleton belongs to an unrelated or unverified session.");
			}
			// An alias is only a candidate, never a claim on its modern roster.
			// Do not create old lock paths for empty or unrelated aliases.
			if (alias && !before.snapshots.length) return;
			if (process.platform !== "win32" && !before.snapshots.length && !before.empty) {
				afterFence?.();
				return;
			}
			guard = compatibilityLock(key, this.launchCwd);
			requireLease(guard, alias && !requireMain ? "legacy Windows relay worker" : "legacy relay worker");
			const verified = inspectLegacy(source, oldStage, options, requireMain);
			if (!alias) {
				if (!verified.sourceCompatible && (process.platform === "win32" || !verified.snapshots.length)) {
					throw new Error("Legacy relay worker identity changed while claiming its directory.");
				}
				this.legacyGuard = guard;
				if (!guard.armDurableFence()) {
					throw new Error("Could not publish the legacy compatibility fence; relay workers were not started.");
				}
			}
			afterFence?.();
			for (const snapshot of verified.snapshots) this.importLegacy(snapshot, options);
		} catch (error) {
			// Only Windows legacy clients can move the entire session directory.
			// Do not overlook a failed primary fence there, even with existing slots.
			if ((!alias && process.platform === "win32") || (!(alias && !guard) && !diskIds(this.dir).length)) throw error;
		} finally {
			if (guard && this.legacyGuard !== guard) this.releaseDeferredGuard(guard);
		}
	}

	private releaseDeferredGuard(guard: WorkerDirectoryLock): void {
		if (!releaseLease(guard, undefined, () => this.deferredGuards.delete(guard))) this.deferredGuards.add(guard);
	}

	private adoptTrimmedPosix(key: string, options: RosterOptions): void {
		const source = workersDir(key, this.launchCwd);
		const matches = () => diskIds(source).flatMap((id): LegacySnapshot[] => {
			const entries = legacyPayload(path.join(source, id)).filter(({ name }) => name !== WORKER_LEASE_DIR);
			return matchesLegacyIdentity(entries, options, true) ? [{ entries, storageSlot: `${key}/${id}` }] : [];
		});
		// The old key can belong to the actual unspaced foreground. Leave all
		// slots lacking an exact untrimmed foreground owner at the old key.
		directoryEntries(mainSessionDir(key, this.launchCwd));
		if (matches().length) {
			const lease = new RelayLifecycleLock(rosterLockDir(key, this.launchCwd));
			try {
				requireLease(lease, "legacy POSIX relay roster", true);
				verifyNoRelayWriters(source);
				for (const snapshot of matches()) this.importLegacy(snapshot, options);
			} catch (error) {
				// A downgrade may be using the preserved alias. Its lock must
				// prevent copying, not strand slots already at the exact key.
				if (!diskIds(this.dir).length) throw error;
			} finally {
				releaseLease(lease);
			}
		}
		this.adoptLegacy(key, options, true, undefined, true);
	}

	private resumeImports(options: RosterOptions): void {
		const imports = path.join(this.dir, IMPORTS_DIR);
		for (const entry of directoryEntries(imports) ?? []) {
			if (!entry.isDirectory()) continue;
			const transaction = path.join(imports, entry.name);
			if (entry.name.startsWith(".copy-")) {
				// The original was not touched; an unpublished partial copy has no value.
				try { fs.rmSync(transaction, { recursive: true, force: true }); } catch { /* Retry on a later open. */ }
			} else if (/^[a-f0-9]{64}$/.test(entry.name)) {
				try {
					this.publishImport(transaction, options);
				} catch (error) {
					if (!diskIds(this.dir).length) throw error;
				}
			}
		}
	}

	private importLegacy(snapshot: LegacySnapshot, options: RosterOptions): void {
		const imports = path.join(this.dir, IMPORTS_DIR);
		const transaction = path.join(imports, snapshotDigest(snapshot));
		if (directoryEntries(transaction) === undefined) {
			fs.mkdirSync(imports, { recursive: true });
			const stage = fs.mkdtempSync(path.join(imports, ".copy-"));
			try {
				const payload = path.join(stage, IMPORT_PAYLOAD);
				fs.mkdirSync(payload);
				for (const { name, file } of snapshot.entries) {
					fs.cpSync(file, path.join(payload, name), { recursive: true, force: false, errorOnExist: true });
				}
				const pin = legacyMeta(snapshot.entries)?.sessionFile;
				if (typeof pin === "string" && path.isAbsolute(pin) && path.basename(pin).endsWith(".jsonl") &&
					snapshot.entries.some(({ file }) => canonicalizeFsPath(path.dirname(file)) === canonicalizeFsPath(path.dirname(pin)))) {
					fs.writeFileSync(path.join(stage, IMPORT_PIN), JSON.stringify(path.basename(pin)), { flush: true });
				}
				// Commit a complete, independently recoverable copy before publishing it.
				fs.renameSync(stage, transaction);
			} finally {
				try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* The original remains intact. */ }
			}
		}
		if (this.publishImport(transaction, options) && snapshot.oldStage) {
			this.retireOldStage(snapshot.oldStage, snapshot.restoreSource, transaction);
		}
	}

	private retireOldStage(stage: string, source: string | undefined, transaction: string): void {
		try {
			if (source) {
				// Restore disjoint pieces to the original archive, but only after
				// publication. If interrupted, the merged snapshot's digest is unchanged.
				const names = new Set(childEntries(source).map(({ name }) => name));
				for (const { name, file } of legacyPayload(stage)) {
					if (names.has(name)) return;
					fs.renameSync(file, path.join(source, name));
				}
			}
			// A divergent stage is still an archive; detach it into the receipt.
			fs.renameSync(stage, path.join(transaction, `old-stage-${randomUUID()}`));
		} catch {
			// The public slot and the remaining original pieces are both intact.
		}
	}

	private publishImport(transaction: string, options: RosterOptions): boolean {
		const payload = path.join(transaction, IMPORT_PAYLOAD);
		if (directoryEntries(payload) === undefined) return true;
		if (!matchesLegacyIdentity(legacyPayload(payload), options)) return false;
		const destination = workerDir(this.key, this.nextId(), this.launchCwd);
		const pinFile = path.join(transaction, IMPORT_PIN);
		if (fs.existsSync(pinFile)) {
			const pin: unknown = JSON.parse(fs.readFileSync(pinFile, "utf8"));
			if (typeof pin !== "string" || path.basename(pin) !== pin || !pin.endsWith(".jsonl")) throw new Error("Invalid legacy import pin.");
			const meta = legacyMeta(legacyPayload(payload));
			if (!meta) throw new Error("Missing legacy import metadata.");
			const temporary = path.join(transaction, `${META_FILE}.${randomUUID()}.tmp`);
			try {
				fs.writeFileSync(temporary, JSON.stringify({ ...meta, sessionFile: path.join(destination, pin) }), { flag: "wx", flush: true });
				fs.renameSync(temporary, path.join(payload, META_FILE));
			} finally {
				fs.rmSync(temporary, { force: true });
			}
		}
		// Moving the payload both publishes the slot and leaves a durable receipt
		// (an import directory without payload). Reset cannot erase this receipt.
		fs.renameSync(payload, destination);
		return true;
	}

	private nextId(): string {
		const last = diskIds(this.dir).at(-1);
		const next = (last ? workerOrdinal(last)! : 0) + 1;
		if (!Number.isSafeInteger(next)) throw new Error("Relay worker ID range exhausted.");
		return `w${next}`;
	}

	/** Also fences managers that have been kept past a roster close/reload. */
	assertOpen(): void {
		if (this.closed || !this.lease.verifyCurrentOwnership().ok) {
			throw new Error("Relay roster is closed or its ownership was lost.");
		}
	}

	ids(): string[] {
		this.assertOpen();
		return diskIds(this.dir);
	}

	/** An empty hot handoff restores w1 even in a legacy roster with sparse IDs. */
	reserveDefault(): string {
		this.assertOpen();
		const slot = workerDir(this.key, "w1", this.launchCwd);
		fs.mkdirSync(this.dir, { recursive: true });
		if (!diskIds(this.dir).includes("w1")) fs.mkdirSync(slot);
		return "w1";
	}

	allocate(): string {
		this.assertOpen();
		const id = this.nextId();
		fs.mkdirSync(this.dir, { recursive: true });
		fs.mkdirSync(workerDir(this.key, id, this.launchCwd));
		return id;
	}

	/** Close to new work; return true only once all leases held by this store are released. */
	close(): boolean {
		this.closed = true;
		const stores = activeRosters();
		if (stores.get(this.leasePath) === this) stores.delete(this.leasePath);
		const guard = this.legacyGuard;
		if (guard) releaseLease(guard, () => relayWritersAreGone(this.dir), () => {
			if (this.legacyGuard === guard) this.legacyGuard = undefined;
		});
		for (const deferred of this.deferredGuards) this.releaseDeferredGuard(deferred);
		const rosterReleased = releaseLease(this.lease);
		return rosterReleased && !this.legacyGuard && this.deferredGuards.size === 0;
	}
}

interface RosterCleanupFence {
	inspect: (root: string, generation: LeaseGeneration) => "ready" | "superseded";
	detach: (root: string, generation: LeaseGeneration) => void;
	finish: (generation: LeaseGeneration) => boolean;
	existingLeaseOnly: boolean;
}

/** Fence both generations of writers while detaching a closed ephemeral roster. */
export function withClosedRelayRoster(storageKey: string, launchCwd: string, cleanup: RosterCleanupFence): boolean {
	retryReleases();
	const lease = new RelayLifecycleLock(rosterLockDir(storageKey, launchCwd));
	let legacy: WorkerDirectoryLock | undefined;
	try {
		requireLease(lease, "relay roster cleanup", true, cleanup.existingLeaseOnly);
		const root = mainSessionDir(storageKey, launchCwd);
		const generation = lease.generation();
		if (cleanup.inspect(root, generation) === "superseded") return true;
		if (directoryEntries(root) !== undefined) {
			verifyNoRelayWriters(workersDir(storageKey, launchCwd));
			legacy = compatibilityLock(storageKey, launchCwd);
			requireLease(legacy, "legacy relay worker cleanup");
			// A preserved persistent singleton does not belong to ephemeral cleanup,
			// even if its directory was somehow named with an ephemeral storage key.
			const legacyMain = legacyMeta(legacyPayload(legacy.dir))?.mainSessionFile;
			if (typeof legacyMain === "string" && legacyMain.trim()) return false;
			cleanup.detach(root, generation);
		}
		if (directoryEntries(root) !== undefined || !cleanup.finish(generation)) return false;
		return directoryEntries(root) === undefined && lease.retire();
	} catch {
		return false;
	} finally {
		if (legacy) releaseLease(legacy);
		releaseLease(lease);
	}
}

// A hot handoff can retain its roster without opening a new one. Transfer old
// retry responsibility on module reload even if open() never runs again.
if (legacyPendingReleases()?.size) retryReleases();
