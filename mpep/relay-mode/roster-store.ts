import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { legacyWorkerSessionKeys, legacyWorkerDir, mainSessionDir, rosterLockDir, workerDir, workerOrdinal, workersDir } from "./paths.ts";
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

function legacySlotPayload(dir: string): LegacyEntry[] {
	return legacyPayload(dir).filter(({ name }) => name !== WORKER_LEASE_DIR);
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

function matchesLegacyIdentity(
	entries: LegacyEntry[],
	{ cwd, mainSessionFile }: RosterOptions,
	requireMain = false,
	requireArchive = false,
	allowMultiple = true,
): boolean {
	const meta = legacyMeta(entries);
	const savedMain = typeof meta?.mainSessionFile === "string" ? meta.mainSessionFile : "";
	if (savedMain) {
		if (!path.isAbsolute(savedMain) || !mainSessionFile || canonicalizeFsPath(savedMain) !== canonicalizeFsPath(mainSessionFile)) return false;
	} else if (requireMain || hasWindowsCaseCollision(mainSessionFile) || hasWindowsCaseCollision(cwd)) {
		// Even the local key may be the old lowercased key for a different session.
		return false;
	}

	const knownCwds = typeof meta?.cwd === "string" && meta.cwd ? [meta.cwd] : [];
	const activeId = typeof meta?.sessionId === "string" && meta.sessionId ? meta.sessionId : undefined;
	const knownIds = new Set<string>();
	if (activeId) knownIds.add(activeId);
	let archiveEvidence = false;
	let liveFiles = 0;
	let activeFiles = 0;
	const addHeaderCwd = ({ file }: LegacyEntry, live = false) => {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) return false;
		const header = readSessionHeader(file, true);
		if (!header?.id || !header.cwd) return false;
		archiveEvidence = true;
		knownIds.add(header.id);
		if (live && header.id === activeId) activeFiles++;
		knownCwds.push(header.cwd);
		return true;
	};
	for (const entry of entries) {
		if (!entry.name.endsWith(".jsonl")) continue;
		if (!addHeaderCwd(entry, true)) return false;
		liveFiles++;
	}
	if (!liveFiles) {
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
	if (requireArchive && !archiveEvidence) return false;
	const oldCwd = knownCwds[0];
	if (!oldCwd || !path.isAbsolute(oldCwd)) return false;
	const canonicalOld = canonicalizeFsPath(oldCwd);
	if (!knownCwds.every((saved) => path.isAbsolute(saved) && canonicalizeFsPath(saved) === canonicalOld)) return false;
	if (liveFiles > 1 || knownIds.size > 1) {
		// Earlier Pi sessions may share this archive. Only an exact foreground
		// pin and a unique live match for the metadata's active ID qualify.
		// Count files, not just IDs: duplicate active headers are ambiguous.
		if (!allowMultiple || !savedMain || liveFiles < 2 || activeFiles !== 1) return false;
	}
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
		if (legacyMeta(combined)?.sessionId && matchesLegacyIdentity(combined, options, requireMain, true, false)) {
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

// An optimistic alias read may prove a different owner, but missing or
// unreadable metadata is inconclusive: an old reset can temporarily hide it.
function isProvenForeign(entries: LegacyEntry[], mainSessionFile: string | undefined): boolean {
	try {
		const saved = legacyMeta(entries)?.mainSessionFile;
		return typeof saved === "string" && path.isAbsolute(saved) && (!mainSessionFile ||
			canonicalizeFsPath(saved) !== canonicalizeFsPath(mainSessionFile));
	} catch {
		return false;
	}
}

function snapshotPin(entries: LegacyEntry[]): string | undefined {
	const meta = legacyMeta(entries);
	const live = entries.filter(({ name }) => name.endsWith(".jsonl"));
	if (live.length > 1 && meta?.sessionId) {
		const active = live.filter(({ file }) => readSessionHeader(file, true)?.id === meta.sessionId);
		if (active.length === 1) return active[0]!.name;
	}
	const pin = meta?.sessionFile;
	if (typeof pin === "string" && path.isAbsolute(pin) && path.basename(pin).endsWith(".jsonl") &&
		entries.some(({ file }) => canonicalizeFsPath(path.dirname(file)) === canonicalizeFsPath(path.dirname(pin)))) {
		return path.basename(pin);
	}
	return undefined;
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
	private readonly deferredLeases = new Set<Lease>();
	private opened = false;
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
			const root = mainSessionDir(storageKey, launchCwd);
			directoryEntries(path.dirname(path.dirname(root)));
			directoryEntries(path.dirname(root));
			directoryEntries(path.dirname(store.leasePath));
			directoryEntries(root);
			verifyNoRelayWriters(store.dir);
			requireLease(store.lease, "relay roster");
			directoryEntries(root);
			verifyNoRelayWriters(store.dir);
			store.adoptLocalLegacy(options);
			for (const alias of legacyWorkerSessionKeys(storageKey, options.mainSessionFile, options.legacyWindowsKey)) {
				store.adoptAlias(alias, options, process.platform === "win32" || alias === options.legacyWindowsKey);
			}
			store.opened = true;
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

	private adoptLocalLegacy(options: RosterOptions): void {
		const source = legacyWorkerDir(this.key, this.launchCwd);
		const oldStage = path.join(this.dir, ".adopting-w1");
		const windows = process.platform === "win32";
		const verifyPrimarySource = () => {
			const entries = legacyPayload(source);
			// A healthy primary singleton does not depend on an optional stage.
			// Only a proved split may supply identity evidence to its fragments.
			if (!entries.length || matchesLegacyIdentity(entries, options) ||
				(!isProvenForeign(entries, options.mainSessionFile) && inspectLegacy(source, oldStage, options).sourceCompatible)) return true;
			// Old Windows binaries can rename the entire root, not just worker/.
			if (windows) {
				throw new Error("Cannot use this relay roster: its Windows legacy singleton belongs to an unrelated or unverified session.");
			}
			return false;
		};
		let guard: WorkerDirectoryLock | undefined;
		try {
			if (!verifyPrimarySource()) {
				// A foreign POSIX singleton cannot move the exact-key roster.
				this.optionalImport(() => this.resumeImports(options));
				return;
			}
			guard = compatibilityLock(this.key, this.launchCwd);
			requireLease(guard, "legacy relay worker");
			if (!verifyPrimarySource()) {
				throw new Error("Legacy relay worker identity changed while claiming its directory.");
			}
			this.legacyGuard = guard;
			if (!guard.armDurableFence()) {
				throw new Error("Could not publish the legacy compatibility fence; relay workers were not started.");
			}
			this.optionalImport(() => this.resumeImports(options));
			this.optionalImport(() => {
				for (const snapshot of inspectLegacy(source, oldStage, options).snapshots) {
					this.optionalImport(() => this.importLegacy(snapshot, options));
				}
			});
		} finally {
			if (guard && this.legacyGuard !== guard) this.releaseDeferredLease(guard);
		}
	}

	private optionalImport(action: () => void): void {
		try {
			action();
		} catch (error) {
			if (!diskIds(this.dir).length) throw error;
		}
	}

	private releaseDeferredLease(lease: Lease): void {
		if (!releaseLease(lease, undefined, () => this.deferredLeases.delete(lease))) this.deferredLeases.add(lease);
	}

	private adoptAlias(key: string, options: RosterOptions, windows: boolean): void {
		const root = mainSessionDir(key, this.launchCwd);
		const source = legacyWorkerDir(key, this.launchCwd);
		const slots = workersDir(key, this.launchCwd);
		const oldStage = path.join(this.dir, `.adopting-w1-${key}`);
		const leasePath = rosterLockDir(key, this.launchCwd);
		const lease = new RelayLifecycleLock(leasePath);
		let guard: WorkerDirectoryLock | undefined;
		try {
			const rootEntries = directoryEntries(root);
			const singleton = legacyPayload(source);
			const stage = legacyPayload(oldStage);
			const archives = [singleton, stage].filter((entries) => entries.length);
			for (const id of diskIds(slots)) archives.push(legacySlotPayload(path.join(slots, id)));
			// A Windows lowercased key can be another foreground's live roster.
			// Skip it only when every candidate archive proves a different owner;
			// an empty slot alongside other history may be a reset in progress.
			if (archives.length && archives.every((entries) => isProvenForeign(entries, options.mainSessionFile))) return;

			// A reservation or a closed slot lease is not archive payload. Check
			// live slot writers before skipping an empty alias or advancing its
			// roster epoch, then recheck under both fences before copying anything.
			verifyNoRelayWriters(slots);
			if (!archives.some((entries) => entries.length) &&
				!rootEntries?.some(({ name }) => name === LOCK_FILE) &&
				!directoryEntries(source)?.some(({ name }) => name === LEGACY_LOCK_FILE) &&
				lease.activePid() === undefined) return;

			requireLease(lease, windows ? "legacy Windows relay worker roster" : "legacy POSIX relay roster", true);
			if (directoryEntries(root) === undefined && directoryEntries(oldStage) === undefined) return;
			verifyNoRelayWriters(slots);
			guard = compatibilityLock(key, this.launchCwd);
			requireLease(guard, windows ? "legacy Windows relay worker" : "legacy POSIX relay worker");
			verifyNoRelayWriters(slots);
			this.optionalImport(() => {
				for (const snapshot of inspectLegacy(source, oldStage, options, true).snapshots) {
					this.optionalImport(() => this.importLegacy(snapshot, options));
				}
			});
			for (const id of diskIds(slots)) {
				this.optionalImport(() => {
					const entries = legacySlotPayload(path.join(slots, id));
					if (matchesLegacyIdentity(entries, options, true)) this.importLegacy({ entries, storageSlot: `${key}/${id}` }, options);
				});
			}
		} catch (error) {
			// A busy predecessor cannot be copied. Existing exact-key slots remain
			// usable; foreground handoff waits for any in-process retiring source.
			if (!diskIds(this.dir).length) throw error;
		} finally {
			if (guard) this.releaseDeferredLease(guard);
			this.releaseDeferredLease(lease);
		}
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
				this.optionalImport(() => this.publishImport(transaction, options));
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
				const pin = snapshotPin(snapshot.entries);
				if (pin) fs.writeFileSync(path.join(stage, IMPORT_PIN), JSON.stringify(pin), { flush: true });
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
		if (this.closed || !this.lease.verifyCurrentOwnership().ok ||
			(this.legacyGuard && !this.legacyGuard.verifyCurrentOwnership().ok)) {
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
		for (const deferred of this.deferredLeases) this.releaseDeferredLease(deferred);
		const rosterReleased = releaseLease(this.lease, () =>
			!this.opened || !this.lease.ownsDirectory || relayWritersAreGone(this.dir));
		return rosterReleased && !this.legacyGuard && this.deferredLeases.size === 0;
	}
}

/** An absent metadata file is normal for reserved and very old ephemeral slots. */
export function verifyEphemeralRosterMetadata(root: string): void {
	const slots = path.join(root, "workers");
	const locations = [path.join(root, "worker"), ...diskIds(slots).map((id) => path.join(slots, id))];
	for (const location of locations) {
		const file = path.join(location, META_FILE);
		if (!directoryEntries(location)?.some((entry) => entry.name === META_FILE)) continue;
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unverified relay worker metadata: ${file}`);
		const meta = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!meta || typeof meta !== "object" || Array.isArray(meta) ||
			(meta.mainSessionFile !== undefined && meta.mainSessionFile !== "")) {
			throw new Error(`Persistent or unverified relay worker metadata: ${file}`);
		}
	}
}

interface RosterCleanupFence {
	preflightArchive: () => void;
	inspect: (root: string, generation: LeaseGeneration) => "ready" | "superseded" | "finish-only";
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
		const root = mainSessionDir(storageKey, launchCwd);
		const slots = workersDir(storageKey, launchCwd);
		// Old cleaners only understand the numeric head. Do not advance it
		// while a known writer would still block the epoch-marked shutdown.
		if (directoryEntries(root) !== undefined) verifyNoRelayWriters(slots);
		cleanup.preflightArchive();
		requireLease(lease, "relay roster cleanup", true, cleanup.existingLeaseOnly);
		if (directoryEntries(root) !== undefined) verifyNoRelayWriters(slots);
		cleanup.preflightArchive();
		const generation = lease.generation();
		const action = cleanup.inspect(root, generation);
		if (action === "superseded") return true;
		if (action === "finish-only") return cleanup.finish(generation);
		if (directoryEntries(root) !== undefined) {
			legacy = compatibilityLock(storageKey, launchCwd);
			requireLease(legacy, "legacy relay worker cleanup");
			verifyNoRelayWriters(slots);
			verifyEphemeralRosterMetadata(root);
			if (!lease.verifyCurrentOwnership().ok || !legacy.verifyCurrentOwnership().ok) return false;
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
