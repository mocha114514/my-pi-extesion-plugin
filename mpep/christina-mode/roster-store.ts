import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildLegacyWindowsWorkerSessionKey, buildWorkerSessionKey, legacyWorkerSessionKeys, legacyWorkerDir, mainSessionDir, rosterLockDir, sanitizeId, workerDir, workerOrdinal, workersDir } from "./paths.ts";
import { fsyncDirectoryBestEffort } from "./storage-fs.ts";
import { normalizeWorkerName, workerNameMatcher, WORKER_SLOT_FILE } from "./worker-name.ts";
import { legacyPinCwdFromMetadata } from "./worker/manager-meta.ts";
import { ChristinaLifecycleLock, WorkerDirectoryLock } from "./worker/locks.ts";
import type { LeaseGeneration } from "./worker/lease-lifecycle.ts";
import { hasWindowsCaseCollision, inspectLegacyForkRecovery, readSessionHeader } from "./worker/session-files.ts";
import { canonicalizeFsPath, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR, type WorkerMeta } from "./worker/types.ts";

const ACTIVE_ROSTERS = Symbol.for("mpep.christina-mode.active-roster-stores.v1");
const PENDING_RELEASES = Symbol.for("mpep.christina-mode.pending-roster-lock-releases.v3");
const LEGACY_PENDING_RELEASES = Symbol.for("mpep.christina-mode.pending-roster-lock-releases.v2");
const IMPORTS_DIR = ".legacy-imports";
const IMPORT_PAYLOAD = "payload";
const LEGACY_IMPORT_PIN = "source-pin.json";
const IMPORT_PIN = "source-pin-v2.json";
const IMPORT_ROUTE = "source-slot.json";
const IMPORT_NAME_CONFLICT = "name-conflict.json";

class LegacyWindowsIdentityConflict extends Error {}

type Lease = ChristinaLifecycleLock | WorkerDirectoryLock;

function activeRosters(): Map<string, ChristinaRosterStore> {
	// Pi can load a fresh module instance on /reload while retaining the fleet.
	const globals = globalThis as typeof globalThis & { [ACTIVE_ROSTERS]?: Map<string, ChristinaRosterStore> };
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
	onNameConflict?(name: string, workerId: string): void;
}

interface LegacyEntry {
	name: string;
	file: string;
}

interface ImportOrigin {
	sourceKey: string;
	sourceWorkerId: string;
}

interface ImportRoute extends ImportOrigin {
	destinationId?: string;
}

interface SnapshotPin {
	name: string;
	forkCwd?: string;
	stagedFile?: string;
}

interface LegacySnapshot {
	entries: LegacyEntry[];
	oldStage?: string;
	restoreSource?: string;
	originalDir?: string;
	origin?: ImportOrigin;
	pin?: SnapshotPin;
}

interface ImportJob {
	transaction: string;
	snapshot?: LegacySnapshot;
	route?: ImportRoute;
}

function directoryEntries(dir: string): fs.Dirent[] | undefined {
	try {
		if (!fs.lstatSync(dir).isDirectory()) throw new Error(`Not a christina storage directory: ${dir}`);
		return fs.readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function diskIds(dir: string): string[] {
	return (directoryEntries(dir) ?? []).flatMap((entry) => {
		if (workerOrdinal(entry.name) === undefined) return [];
		if (!entry.isDirectory()) throw new Error(`Invalid christina worker slot: ${path.join(dir, entry.name)}`);
		return [entry.name];
	}).sort((a, b) => workerOrdinal(a)! - workerOrdinal(b)!);
}

function readSlotName(dir: string): string | undefined {
	const file = path.join(dir, WORKER_SLOT_FILE);
	const info = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!info?.isFile() || info.nlink !== 1) return undefined;
	const text = fs.readFileSync(file, "utf8");
	try {
		return normalizeWorkerName(JSON.parse(text)?.name);
	} catch {
		return undefined;
	}
}

function findNamedSlot(dir: string, name: string): string | undefined {
	const matches = workerNameMatcher(name);
	return diskIds(dir).find(id => {
		const existing = readSlotName(path.join(dir, id));
		return existing !== undefined && matches(existing);
	});
}

function compatibilityLock(key: string, launchCwd: string): WorkerDirectoryLock {
	const root = mainSessionDir(key, launchCwd);
	const legacy = legacyWorkerDir(key, launchCwd);
	// Do not acquire or write locks through a symlink in either directory.
	directoryEntries(root);
	directoryEntries(legacy);
	return new WorkerDirectoryLock(root, legacy, () => christinaWritersAreGone(workersDir(key, launchCwd)));
}

function requireLease(lock: Lease, resource: string, maintenance = false, existingOnly = false): void {
	const acquired = lock.acquireOwnership(maintenance, existingOnly);
	if (!acquired.ok) {
		const holder = acquired.holderPid === undefined ? "" : ` (PID ${acquired.holderPid})`;
		throw new Error(`Cannot claim ${resource}${holder}: it is active or its ownership cannot be verified.`);
	}
	if (!lock.verifyCurrentOwnership().ok) throw new Error(`Lost ownership of ${resource}.`);
}

export function verifyNoChristinaWriters(dir: string): void {
	for (const id of diskIds(dir)) {
		const pid = new ChristinaLifecycleLock(path.join(dir, id, WORKER_LEASE_DIR)).activePid();
		if (pid !== undefined) throw new Error(`Christina worker ${id} still has an active writer (PID ${pid}).`);
	}
}

function christinaWritersAreGone(dir: string): boolean {
	try {
		verifyNoChristinaWriters(dir);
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

function savedPinBase(entries: LegacyEntry[], meta: Partial<WorkerMeta> | undefined, originalDir?: string): string | undefined {
	const pin = meta?.sessionFile;
	if (typeof pin !== "string" || !path.isAbsolute(pin) || !path.basename(pin).endsWith(".jsonl")) return undefined;
	const parent = canonicalizeFsPath(path.dirname(pin));
	if ((originalDir && canonicalizeFsPath(originalDir) === parent) ||
		entries.some(({ file }) => canonicalizeFsPath(path.dirname(file)) === parent)) return path.basename(pin);
	return undefined;
}

function matchesLegacyIdentity(
	entries: LegacyEntry[],
	{ cwd, mainSessionFile }: RosterOptions,
	requireMain = false,
	requireArchive = false,
	allowMultiple = true,
	originalDir?: string,
	pin?: SnapshotPin,
): boolean {
	const meta = legacyMeta(entries);
	const savedMain = typeof meta?.mainSessionFile === "string" ? meta.mainSessionFile : "";
	if (savedMain) {
		if (!path.isAbsolute(savedMain) || !mainSessionFile || canonicalizeFsPath(savedMain) !== canonicalizeFsPath(mainSessionFile)) return false;
	} else if (requireMain || hasWindowsCaseCollision(mainSessionFile) || hasWindowsCaseCollision(cwd)) {
		// Even the local key may be the old lowercased key for a different session.
		return false;
	}

	const savedCwd = pin?.forkCwd ?? meta?.cwd;
	const knownCwds = typeof savedCwd === "string" && savedCwd ? [savedCwd] : [];
	const activeId = typeof meta?.sessionId === "string" && meta.sessionId ? meta.sessionId : undefined;
	const knownIds = new Set<string>();
	if (activeId) knownIds.add(activeId);
	let archiveEvidence = false;
	let liveFiles = 0;
	let activeFiles = 0;
	let explicitPinVerified = false;
	const pinnedBase = pin?.name ?? savedPinBase(entries, meta, originalDir);
	const addHeaderCwd = ({ file, name }: LegacyEntry, live = false) => {
		const stat = fs.lstatSync(file);
		if (!stat.isFile() || stat.nlink !== 1) return false;
		const header = readSessionHeader(file, true);
		if (!header?.id || !header.cwd) return false;
		archiveEvidence = true;
		knownIds.add(header.id);
		if (live && header.id === activeId) {
			activeFiles++;
			explicitPinVerified ||= meta?.sessionFile !== undefined && name === pinnedBase;
		}
		knownCwds.push(header.cwd);
		return true;
	};
	for (const entry of entries) {
		if (!entry.name.endsWith(".jsonl")) continue;
		if (!addHeaderCwd(entry, true)) return false;
		liveFiles++;
	}
	if (pin?.stagedFile) {
		if (!addHeaderCwd({ name: pin.name, file: pin.stagedFile }, true)) return false;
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
		// An explicit path is authoritative even when its file is missing: the
		// migrated slot stays blocked instead of adopting an unrelated same-ID B.
		// With no explicit path only a unique metadata-active file may be pinned.
		const identified = (pinnedBase && activeId) || (meta?.sessionFile === undefined && liveFiles >= 2 && activeFiles === 1);
		if (!allowMultiple || (!savedMain && !explicitPinVerified) || !identified) return false;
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
		if (legacyMeta(combined)?.sessionId && matchesLegacyIdentity(combined, options, requireMain, true, false, source)) {
			return { sourceCompatible: true, snapshots: [{ entries: combined, oldStage, restoreSource: source }] };
		}
	}
	const matchingSource = legacy.length > 0 && matchesLegacyIdentity(legacy, options, requireMain);
	const standalone = (entries: LegacyEntry[]) => !split || Boolean(legacyMeta(entries)?.sessionId) &&
		matchesLegacyIdentity(entries, options, requireMain || Boolean(options.mainSessionFile), true, true, source);
	if (matchingSource && standalone(legacy)) snapshots.push({ entries: legacy });
	if (staged.length && standalone(staged) && matchesLegacyIdentity(staged, options, requireMain, false, true, source)) {
		snapshots.push({ entries: staged, oldStage });
	}
	return { sourceCompatible: legacy.length === 0 || matchingSource, snapshots };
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

function snapshotPin({ entries, restoreSource, originalDir }: LegacySnapshot): SnapshotPin | undefined {
	const meta = legacyMeta(entries);
	if (meta?.sessionFile !== undefined) {
		const name = savedPinBase(entries, meta, restoreSource ?? originalDir);
		if (!name) return undefined;
		const dir = path.dirname(entries[0]!.file);
		const forkCwd = legacyPinCwdFromMetadata(meta);
		if (forkCwd && entries.every(({ file }) => path.dirname(file) === dir)) {
			// Check the source path, not the relocated copy: parentSession names
			// the original A. This is the same read-only proof used before wake.
			const fork = inspectLegacyForkRecovery(dir, meta.sessionFile, meta.sessionId!, forkCwd);
			if (fork && "file" in fork && (!fork.stagedFile || !fs.lstatSync(fork.file, { throwIfNoEntry: false }))) {
				const cwd = readSessionHeader(fork.stagedFile ?? fork.file, true)?.cwd;
				if (cwd) return { name: path.basename(fork.file), forkCwd: cwd, stagedFile: fork.stagedFile };
			}
		}
		return { name }; // Missing A stays pinned to A, not an unproved same-ID B.
	}
	const live = entries.filter(({ name }) => name.endsWith(".jsonl"));
	if (live.length > 1 && meta?.sessionId) {
		const active = live.filter(({ file }) => readSessionHeader(file, true)?.id === meta.sessionId);
		if (active.length === 1) return { name: active[0]!.name };
	}
	return undefined;
}

function readReceipt(file: string): unknown {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid christina import receipt: ${file}`);
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function readImportRoute(transaction: string): ImportRoute | undefined {
	const raw = readReceipt(path.join(transaction, IMPORT_ROUTE));
	if (raw === undefined) return undefined;
	const route = raw as Partial<ImportRoute> | null;
	if (!route || typeof route.sourceKey !== "string" || !route.sourceKey || sanitizeId(route.sourceKey) !== route.sourceKey ||
		typeof route.sourceWorkerId !== "string" || workerOrdinal(route.sourceWorkerId) === undefined ||
		(route.destinationId !== undefined && (typeof route.destinationId !== "string" || workerOrdinal(route.destinationId) === undefined))) {
		throw new Error(`Invalid christina import route: ${transaction}`);
	}
	return { sourceKey: route.sourceKey, sourceWorkerId: route.sourceWorkerId, destinationId: route.destinationId };
}

function readImportPin(transaction: string, meta: Partial<WorkerMeta> | undefined): SnapshotPin | undefined {
	const raw = readReceipt(path.join(transaction, IMPORT_PIN));
	const old = raw === undefined ? readReceipt(path.join(transaction, LEGACY_IMPORT_PIN)) : undefined;
	if (raw === undefined && old === undefined) return undefined;
	const pin = (raw === undefined ? { name: old } : raw) as Partial<SnapshotPin> | null;
	if (!pin || typeof pin.name !== "string" || path.basename(pin.name) !== pin.name || !pin.name.endsWith(".jsonl") ||
		(pin.forkCwd !== undefined && (typeof pin.forkCwd !== "string" || !path.isAbsolute(pin.forkCwd)))) {
		throw new Error(`Invalid christina import pin: ${transaction}`);
	}
	// Old receipts could pick a different basename before consulting A. Without
	// a freshly verified source, keep the explicit metadata untouched.
	if (old !== undefined && meta?.sessionFile !== undefined) return undefined;
	return { name: pin.name, forkCwd: pin.forkCwd };
}

function writeImportRecord(transaction: string, name: string, record: unknown): void {
	const temporary = path.join(transaction, `${name}.${randomUUID()}.tmp`);
	try {
		fs.writeFileSync(temporary, JSON.stringify(record), { flag: "wx", flush: true });
		fs.renameSync(temporary, path.join(transaction, name));
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

function snapshotDigest({ entries, origin }: LegacySnapshot): string {
	const digest = createHash("sha256");
	if (origin) digest.update(JSON.stringify(["storage-slot", `${origin.sourceKey}/${origin.sourceWorkerId}`]));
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
export class ChristinaRosterStore {
	private readonly dir: string;
	private readonly leasePath: string;
	private readonly key: string;
	private readonly launchCwd: string;
	private readonly lease: ChristinaLifecycleLock;
	private legacyGuard?: WorkerDirectoryLock;
	private readonly deferredLeases = new Set<Lease>();
	private readonly importRoutes = new Map<string, string | undefined>();
	private opened = false;
	private closed = false;

	private constructor(key: string, launchCwd: string) {
		this.key = key;
		this.launchCwd = launchCwd;
		this.dir = workersDir(key, launchCwd);
		this.leasePath = rosterLockDir(key, launchCwd);
		this.lease = new ChristinaLifecycleLock(this.leasePath);
	}

	static open(storageKey: string, launchCwd: string, options: RosterOptions): ChristinaRosterStore {
		retryReleases();
		const store = new ChristinaRosterStore(storageKey, launchCwd);
		const sources: Lease[] = [];
		try {
			const root = mainSessionDir(storageKey, launchCwd);
			directoryEntries(path.dirname(path.dirname(root)));
			directoryEntries(path.dirname(root));
			directoryEntries(path.dirname(store.leasePath));
			directoryEntries(root);
			verifyNoChristinaWriters(store.dir);
			requireLease(store.lease, "christina roster");
			directoryEntries(root);
			verifyNoChristinaWriters(store.dir);
			const snapshots = store.inspectLocal(options);
			for (const alias of legacyWorkerSessionKeys(storageKey, options.mainSessionFile, options.legacyWindowsKey)) {
				snapshots.push(...store.inspectAlias(alias, options, sources));
			}
			store.adoptSnapshots(snapshots, options);
			store.opened = true;
			activeRosters().set(store.leasePath, store);
			return store;
		} catch (error) {
			store.close();
			throw error;
		} finally {
			for (const source of sources.reverse()) store.releaseDeferredLease(source);
		}
	}

	/** Managers created by the pool borrow, rather than close, its lifecycle lease. */
	static current(storageKey: string, launchCwd: string): ChristinaRosterStore | undefined {
		return activeRosters().get(rosterLockDir(storageKey, launchCwd));
	}

	private standaloneStage(stage: string, options: RosterOptions, originalDir: string): LegacySnapshot[] {
		return this.optionalImport(() => {
			const entries = legacyPayload(stage);
			return matchesLegacyIdentity(entries, options, Boolean(options.mainSessionFile), true, true, originalDir)
				? [{ entries, oldStage: stage, originalDir }] : [];
		}) ?? [];
	}

	private inspectLocal(options: RosterOptions): LegacySnapshot[] {
		const source = legacyWorkerDir(this.key, this.launchCwd);
		const oldStage = path.join(this.dir, ".adopting-w1");
		const windows = process.platform === "win32";
		const verifyPrimarySource = () => {
			const entries = legacyPayload(source);
			// A healthy primary singleton does not depend on an optional stage.
			// Only a proved split may supply identity evidence to its fragments.
			if (!entries.length || matchesLegacyIdentity(entries, options) ||
				(!isProvenForeign(entries, options.mainSessionFile) && inspectLegacy(source, oldStage, options).sourceCompatible)) return true;
			if (windows) {
				// Old Windows writers can rename the whole root, not just worker/.
				throw new LegacyWindowsIdentityConflict("Cannot use this christina roster: its Windows legacy singleton belongs to an unrelated or unverified session.");
			}
			return false;
		};
		let guard: WorkerDirectoryLock | undefined;
		try {
			if (windows) verifyPrimarySource();
			else if (this.optionalImport(() => isProvenForeign(legacyPayload(source), options.mainSessionFile))) {
				return this.standaloneStage(oldStage, options, source);
			}
			try {
				guard = compatibilityLock(this.key, this.launchCwd);
				requireLease(guard, "legacy christina worker");
			} catch (error) {
				if (windows || !diskIds(this.dir).length) throw error;
				// POSIX's old writer is confined to worker/. Destination-owned staging
				// can still be recovered, but cannot be merged back into that source.
				return this.standaloneStage(oldStage, options, source);
			}
			if (!verifyPrimarySource()) return this.standaloneStage(oldStage, options, source);
			this.legacyGuard = guard;
			if (!guard.armDurableFence()) {
				throw new Error("Could not publish the legacy compatibility fence; christina workers were not started.");
			}
			return this.optionalImport(() => inspectLegacy(source, oldStage, options).snapshots
				.map(snapshot => ({ ...snapshot, originalDir: source }))) ?? [];
		} finally {
			if (guard && this.legacyGuard !== guard) this.releaseDeferredLease(guard);
		}
	}

	private optionalImport<T>(action: () => T): T | undefined {
		try {
			return action();
		} catch (error) {
			if (error instanceof LegacyWindowsIdentityConflict || !diskIds(this.dir).length) throw error;
		}
	}

	private releaseDeferredLease(lease: Lease): void {
		if (!releaseLease(lease, undefined, () => this.deferredLeases.delete(lease))) this.deferredLeases.add(lease);
	}

	private inspectAlias(key: string, options: RosterOptions, sources: Lease[]): LegacySnapshot[] {
		if (!options.mainSessionFile) return [];
		const root = mainSessionDir(key, this.launchCwd);
		const source = legacyWorkerDir(key, this.launchCwd);
		const slots = workersDir(key, this.launchCwd);
		const oldStage = path.join(this.dir, `.adopting-w1-${key}`);
		const windows = process.platform === "win32";
		const label = windows || key === options.legacyWindowsKey ? "legacy Windows christina worker" : "legacy POSIX christina worker";
		const lease = new ChristinaLifecycleLock(rosterLockDir(key, this.launchCwd));
		let guard: WorkerDirectoryLock | undefined;
		try {
			const listArchives = () => [legacyPayload(source), legacyPayload(oldStage),
				...diskIds(slots).map(id => legacySlotPayload(path.join(slots, id)))].filter(entries => entries.length);
			const rootEntries = directoryEntries(root);
			const archives = listArchives();
			// An exact foreign owner is enough to leave an unrelated key alone.
			if (archives.length && archives.every(entries => isProvenForeign(entries, options.mainSessionFile))) return [];

			// An empty reservation is not archive payload, but a live writer may
			// be resetting it. Check ownership before skipping an otherwise empty key.
			verifyNoChristinaWriters(slots);
			if (!archives.length && !rootEntries?.some(({ name }) => name === LOCK_FILE) &&
				!directoryEntries(source)?.some(({ name }) => name === LEGACY_LOCK_FILE) && lease.activePid() === undefined) return [];

			// Only the historical case-fold of this exact (untrimmed) foreground
			// path can supply missing owner metadata. An arbitrary alias cannot.
			const requireMain = !this.isCaseOnlyWindowsAlias(key, options);
			const ownershipConflict = () => new LegacyWindowsIdentityConflict(
				`Cannot verify ownership of the Windows legacy christina archive at ${root}; its history was not imported.`,
			);
			if (windows && requireMain && archives.length && !archives.some(entries => {
				const saved = legacyMeta(entries)?.mainSessionFile;
				return typeof saved === "string" && path.isAbsolute(saved) && !isProvenForeign(entries, options.mainSessionFile);
			})) throw ownershipConflict();
			const collect = () => {
				const singleton = inspectLegacy(source, oldStage, options, requireMain).snapshots
					.map(snapshot => ({ ...snapshot, originalDir: source }));
				const modern = diskIds(slots).flatMap(sourceWorkerId => {
					const entries = legacySlotPayload(path.join(slots, sourceWorkerId));
					const snapshot: LegacySnapshot = { entries, origin: { sourceKey: key, sourceWorkerId } };
					if (isProvenForeign(entries, options.mainSessionFile)) return [];
					const pin = snapshotPin(snapshot);
					return matchesLegacyIdentity(entries, options, requireMain, false, true, undefined, pin)
						? [{ ...snapshot, pin }] : [];
				});
				if (windows) {
					const adopted = new Set([...singleton, ...modern].flatMap(snapshot => snapshot.entries.map(entry => entry.file)));
					if (listArchives().some(entries => {
						const saved = legacyMeta(entries)?.mainSessionFile;
						return !(typeof saved === "string" && path.isAbsolute(saved)) && !entries.every(entry => adopted.has(entry.file));
					})) {
						throw ownershipConflict();
					}
				}
				return [...modern, ...singleton];
			};
			requireLease(lease, `${label} roster`, true);
			if (directoryEntries(root) === undefined && directoryEntries(oldStage) === undefined) return [];
			verifyNoChristinaWriters(slots);
			guard = compatibilityLock(key, this.launchCwd);
			requireLease(guard, label);
			verifyNoChristinaWriters(slots);
			const snapshots = collect();
			sources.push(lease, guard);
			return snapshots;
		} catch (error) {
			if (error instanceof LegacyWindowsIdentityConflict || !diskIds(this.dir).length) throw error;
			return windows ? [] : this.standaloneStage(oldStage, options, source);
		} finally {
			if (guard && !sources.includes(guard)) this.releaseDeferredLease(guard);
			if (!sources.includes(lease)) this.releaseDeferredLease(lease);
		}
	}

	private isCaseOnlyWindowsAlias(key: string, { cwd, mainSessionFile }: RosterOptions): boolean {
		if (process.platform !== "win32" || !mainSessionFile || !path.isAbsolute(mainSessionFile)) return false;
		const base = /^([a-zA-Z0-9_-]+)-[a-f0-9]{8}$/.exec(sanitizeId(this.key))?.[1];
		try {
			return Boolean(base && buildWorkerSessionKey(base, mainSessionFile) === this.key &&
				buildLegacyWindowsWorkerSessionKey(base, mainSessionFile) === key &&
				fs.statSync(mainSessionFile, { throwIfNoEntry: false })?.isFile() &&
				!hasWindowsCaseCollision(mainSessionFile) && !hasWindowsCaseCollision(canonicalizeFsPath(mainSessionFile)) &&
				!hasWindowsCaseCollision(cwd));
		} catch {
			return false; // An unreadable case listing is not ownership evidence.
		}
	}

	private inspectTransactions(): ImportJob[] {
		const imports = path.join(this.dir, IMPORTS_DIR);
		const pending: ImportJob[] = [];
		for (const entry of directoryEntries(imports) ?? []) {
			if (!entry.isDirectory()) continue;
			const transaction = path.join(imports, entry.name);
			if (entry.name.startsWith(".copy-")) {
				// The original was not touched; an unpublished partial copy has no value.
				try { fs.rmSync(transaction, { recursive: true, force: true }); } catch { /* Retry on a later open. */ }
			} else if (/^[a-f0-9]{64}$/.test(entry.name)) {
				this.optionalImport(() => {
					const route = readImportRoute(transaction);
					if (directoryEntries(path.join(transaction, IMPORT_PAYLOAD)) !== undefined) pending.push({ transaction, route });
					else this.recordRoute(route);
				});
			}
		}
		return pending;
	}

	private adoptSnapshots(snapshots: LegacySnapshot[], options: RosterOptions): void {
		const jobs = this.optionalImport(() => this.inspectTransactions()) ?? [];
		// Check the control directory itself before computing or accessing a child.
		const imports = path.join(this.dir, IMPORTS_DIR);
		if (this.optionalImport(() => { directoryEntries(imports); return true; }) !== true) return;
		const byTransaction = new Map(jobs.map(job => [job.transaction, job]));
		for (const snapshot of snapshots) {
			this.optionalImport(() => {
				const transaction = path.join(imports, snapshotDigest(snapshot));
				const existing = byTransaction.get(transaction);
				if (existing) existing.snapshot = snapshot;
				else {
					const job = { transaction, snapshot, route: snapshot.origin };
					jobs.push(job);
					byTransaction.set(transaction, job);
				}
			});
		}

		const modern = jobs.filter(job => job.route || job.snapshot?.origin);
		const singleton = jobs.filter(job => !job.route && !job.snapshot?.origin);
		// A collision gets a new number above every modern source candidate. Do
		// not let a singleton (or a colliding source) consume a later preferred ID.
		const modernHighWater = Math.max(0, ...modern.map(job => workerOrdinal((job.route ?? job.snapshot!.origin!).sourceWorkerId)!));
		for (const job of [...modern, ...singleton]) this.optionalImport(() => this.runImport(job, options, modernHighWater));
	}

	private saveImportPin(transaction: string, payload: string, pin: SnapshotPin): void {
		if (pin.stagedFile) {
			const stageName = path.basename(path.dirname(pin.stagedFile));
			directoryEntries(path.join(payload, stageName));
			const target = path.join(payload, pin.name);
			if (!fs.lstatSync(target, { throwIfNoEntry: false })) fs.renameSync(path.join(payload, stageName, pin.name), target);
		}
		// Only the basename and the verified target cwd survive relocation.
		const { name, forkCwd } = pin;
		writeImportRecord(transaction, IMPORT_PIN, { name, forkCwd });
	}

	private runImport({ transaction, snapshot, route }: ImportJob, options: RosterOptions, modernHighWater: number): void {
		const imports = path.dirname(transaction);
		directoryEntries(imports);
		if (directoryEntries(transaction) === undefined) {
			if (!snapshot) return;
			fs.mkdirSync(imports, { recursive: true });
			const pin = snapshot.pin ?? snapshotPin(snapshot);
			const stage = fs.mkdtempSync(path.join(imports, ".copy-"));
			try {
				const payload = path.join(stage, IMPORT_PAYLOAD);
				fs.mkdirSync(payload);
				for (const { name, file } of snapshot.entries) {
					fs.cpSync(file, path.join(payload, name), { recursive: true, force: false, errorOnExist: true });
				}
				if (pin) this.saveImportPin(stage, payload, pin);
				if (route) fs.writeFileSync(path.join(stage, IMPORT_ROUTE), JSON.stringify(route), { flag: "wx", flush: true });
				// Commit a complete, independently recoverable copy before publishing it.
				fs.renameSync(stage, transaction);
			} finally {
				try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* The original remains intact. */ }
			}
		} else if (snapshot) {
			const payload = path.join(transaction, IMPORT_PAYLOAD);
			if (directoryEntries(payload) !== undefined) {
				// Only a digest match re-verified under the source lease can upgrade
				// a pending receipt from the older format. Completed receipts cannot
				// acquire a guessed destination retrospectively.
				if (snapshot.origin && !readImportRoute(transaction)) writeImportRecord(transaction, IMPORT_ROUTE, snapshot.origin);
				if (readReceipt(path.join(transaction, IMPORT_PIN)) === undefined) {
					const pin = snapshot.pin ?? snapshotPin(snapshot);
					if (pin) this.saveImportPin(transaction, payload, pin);
				}
			}
		}
		if (this.publishImport(transaction, options, modernHighWater) && snapshot?.oldStage) {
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

	private publishImport(transaction: string, options: RosterOptions, modernHighWater: number): boolean {
		const route = readImportRoute(transaction);
		const payload = path.join(transaction, IMPORT_PAYLOAD);
		if (directoryEntries(payload) === undefined) {
			this.recordRoute(route);
			return true;
		}
		const entries = legacyPayload(payload);
		const meta = legacyMeta(entries);
		const pin = readImportPin(transaction, meta);
		if (!matchesLegacyIdentity(entries, options, false, false, true, undefined, pin)) return false;
		const preferred = route && workerDir(this.key, route.sourceWorkerId, this.launchCwd);
		const destinationId = preferred && directoryEntries(preferred) === undefined ? route.sourceWorkerId : this.nextId(modernHighWater);
		const destination = workerDir(this.key, destinationId, this.launchCwd);
		if (pin) {
			if (!meta) throw new Error("Missing legacy import metadata.");
			writeImportRecord(payload, META_FILE, {
				...meta,
				...(pin.forkCwd ? { cwd: pin.forkCwd } : {}),
				sessionFile: path.join(destination, pin.name),
				pinFormat: "exact-v1",
			});
		}
		const importedName = readSlotName(payload);
		if (importedName !== undefined && findNamedSlot(this.dir, importedName)) {
			// Save the diagnostic before stripping the staged label: a retry after
			// interruption must still explain why it publishes an unnamed slot.
			writeImportRecord(transaction, IMPORT_NAME_CONFLICT, importedName);
			fs.rmSync(path.join(payload, WORKER_SLOT_FILE));
		}
		const conflictedName = readReceipt(path.join(transaction, IMPORT_NAME_CONFLICT));
		const committedRoute = route && { ...route, destinationId };
		if (committedRoute) {
			// A route is only visible once the payload has moved. Persist the
			// intended destination first so a stop on either side is unambiguous.
			writeImportRecord(transaction, IMPORT_ROUTE, committedRoute);
			if (!fsyncDirectoryBestEffort(transaction)) throw new Error("Could not sync the christina import route.");
		}
		fs.renameSync(payload, destination);
		this.recordRoute(committedRoute);
		if (typeof conflictedName === "string") {
			try {
				if (options.onNameConflict) options.onNameConflict(conflictedName, destinationId);
				else process.emitWarning(`Imported Christina worker ${destinationId} without the duplicate name ${JSON.stringify(conflictedName)}.`);
			} catch { /* A notification cannot undo a published archive. */ }
		}
		return true;
	}

	private recordRoute(route: ImportRoute | undefined): void {
		if (!route?.destinationId || directoryEntries(workerDir(this.key, route.destinationId, this.launchCwd)) === undefined) return;
		const source = `${route.sourceKey}/${route.sourceWorkerId}`;
		// Divergent runs of the predecessor may create several archives. An
		// ambiguous source ID must not silently route unread events to one of them.
		const previous = this.importRoutes.get(source);
		this.importRoutes.set(source, !this.importRoutes.has(source) || previous === route.destinationId ? route.destinationId : undefined);
	}

	private nextId(floor = 0): string {
		const last = diskIds(this.dir).at(-1);
		const next = Math.max(floor, last ? workerOrdinal(last)! : 0) + 1;
		if (!Number.isSafeInteger(next)) throw new Error("Christina worker ID range exhausted.");
		return `w${next}`;
	}

	/** Also fences managers that have been kept past a roster close/reload. */
	assertOpen(): void {
		if (this.closed || !this.lease.verifyCurrentOwnership().ok ||
			(this.legacyGuard && !this.legacyGuard.verifyCurrentOwnership().ok)) {
			throw new Error("Christina roster is closed or its ownership was lost.");
		}
	}

	ids(): string[] {
		this.assertOpen();
		return diskIds(this.dir);
	}

	/** Absolute session archive path covered by this store's roster lease. */
	get archiveDirectory(): string {
		this.assertOpen();
		return path.dirname(this.dir);
	}

	/** Return only a receipt-proven association, never a slot-number guess. */
	importedWorkerId(sourceKey: string, sourceWorkerId: string): string | undefined {
		this.assertOpen();
		if (workerOrdinal(sourceWorkerId) === undefined) return undefined;
		return this.importRoutes.get(`${sanitizeId(sourceKey)}/${sourceWorkerId}`);
	}

	/** Use current naming logic with the predecessor store's original lease on hot reload. */
	static namedSlots(store: ChristinaRosterStore) {
		return {
			ids: () => store.ids(),
			allocate: (name: string) => ChristinaRosterStore.prototype.allocate.call(store, name),
			nameOf: (id: string) => ChristinaRosterStore.prototype.nameOf.call(store, id),
		};
	}

	nameOf(id: string): string | undefined {
		this.assertOpen();
		return readSlotName(workerDir(this.key, id, this.launchCwd));
	}

	allocate(name?: string): string {
		this.assertOpen();
		const normalized = name === undefined ? undefined : normalizeWorkerName(name);
		if (normalized !== undefined && findNamedSlot(this.dir, normalized)) {
			throw new Error(`Invalid worker name: ${JSON.stringify(normalized)} is already in use in this roster.`);
		}
		const id = this.nextId();
		fs.mkdirSync(this.dir, { recursive: true });
		const destination = workerDir(this.key, id, this.launchCwd);
		if (normalized === undefined) {
			// Standalone managers can still reserve their original unnamed slot.
			fs.mkdirSync(destination);
			return id;
		}

		const stage = fs.mkdtempSync(path.join(this.dir, ".naming-"));
		try {
			fs.writeFileSync(path.join(stage, WORKER_SLOT_FILE), `${JSON.stringify({ name: normalized })}\n`, { flag: "wx", flush: true });
			fsyncDirectoryBestEffort(stage);
			fs.renameSync(stage, destination);
		} catch (error) {
			try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* Not a published slot. */ }
			throw error;
		}
		fsyncDirectoryBestEffort(this.dir);
		return id;
	}

	/** Close to new work; return true only once all leases held by this store are released. */
	close(): boolean {
		this.closed = true;
		const stores = activeRosters();
		if (stores.get(this.leasePath) === this) stores.delete(this.leasePath);
		const guard = this.legacyGuard;
		if (guard) releaseLease(guard, () => christinaWritersAreGone(this.dir), () => {
			if (this.legacyGuard === guard) this.legacyGuard = undefined;
		});
		for (const deferred of this.deferredLeases) this.releaseDeferredLease(deferred);
		const rosterReleased = releaseLease(this.lease, () =>
			!this.opened || !this.lease.ownsDirectory || christinaWritersAreGone(this.dir));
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
		if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Unverified christina worker metadata: ${file}`);
		const meta = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!meta || typeof meta !== "object" || Array.isArray(meta) ||
			(meta.mainSessionFile !== undefined && meta.mainSessionFile !== "")) {
			throw new Error(`Persistent or unverified christina worker metadata: ${file}`);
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
export function withClosedChristinaRoster(storageKey: string, launchCwd: string, cleanup: RosterCleanupFence): boolean {
	retryReleases();
	const lease = new ChristinaLifecycleLock(rosterLockDir(storageKey, launchCwd));
	let legacy: WorkerDirectoryLock | undefined;
	try {
		const root = mainSessionDir(storageKey, launchCwd);
		const slots = workersDir(storageKey, launchCwd);
		// Old cleaners only understand the numeric head. Do not advance it
		// while a known writer would still block the epoch-marked shutdown.
		if (directoryEntries(root) !== undefined) verifyNoChristinaWriters(slots);
		cleanup.preflightArchive();
		requireLease(lease, "christina roster cleanup", true, cleanup.existingLeaseOnly);
		if (directoryEntries(root) !== undefined) verifyNoChristinaWriters(slots);
		cleanup.preflightArchive();
		const generation = lease.generation();
		const action = cleanup.inspect(root, generation);
		if (action === "superseded") return true;
		if (action === "finish-only") return cleanup.finish(generation);
		if (directoryEntries(root) !== undefined) {
			legacy = compatibilityLock(storageKey, launchCwd);
			requireLease(legacy, "legacy christina worker cleanup");
			verifyNoChristinaWriters(slots);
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
