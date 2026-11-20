import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { legacyWorkerDir, mainSessionDir, rosterLockDir, sanitizeId, workerDir, workerOrdinal, workersDir } from "./paths.ts";
import { RelayLifecycleLock, WorkerDirectoryLock } from "./worker/locks.ts";
import { hasWindowsCaseCollision, readSessionHeader } from "./worker/session-files.ts";
import { canonicalizeFsPath, LEGACY_LOCK_FILE, LOCK_FILE, META_FILE, WORKER_LEASE_DIR, type WorkerMeta } from "./worker/types.ts";

const ACTIVE_ROSTERS = Symbol.for("mpep.relay-mode.active-roster-stores.v1");
const PENDING_RELEASES = Symbol.for("mpep.relay-mode.pending-roster-lock-releases.v2");
const IMPORTS_DIR = ".legacy-imports";
const IMPORT_PAYLOAD = "payload";

type Lease = RelayLifecycleLock | WorkerDirectoryLock;

function activeRosters(): Map<string, RelayRosterStore> {
	// Pi can load a fresh module instance on /reload while retaining the fleet.
	const globals = globalThis as typeof globalThis & { [ACTIVE_ROSTERS]?: Map<string, RelayRosterStore> };
	return (globals[ACTIVE_ROSTERS] ??= new Map());
}

function pendingReleases(): Map<Lease, () => boolean> {
	const globals = globalThis as typeof globalThis & { [PENDING_RELEASES]?: Map<Lease, () => boolean> };
	return (globals[PENDING_RELEASES] ??= new Map());
}

function releaseLease(lock: Lease, safe = pendingReleases().get(lock) ?? (() => true)): boolean {
	const pending = pendingReleases();
	if (safe() && lock.releaseOwnership()) {
		pending.delete(lock);
		return true;
	}
	if (!pending.has(lock)) {
		pending.set(lock, safe);
		// Retry once without waiting for the next local open or cleanup. An
		// independent foreground may be waiting while this process stays open.
		setTimeout(() => { if (pending.has(lock)) releaseLease(lock); }, 100).unref();
	}
	return false;
}

function retryReleases(): void {
	for (const lock of pendingReleases().keys()) releaseLease(lock);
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

function requireLease(lock: Lease, resource: string): void {
	const acquired = lock.acquireOwnership();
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
	if (!metaFile || !fs.lstatSync(metaFile).isFile()) return undefined;
	const raw = fs.readFileSync(metaFile, "utf8");
	try {
		return JSON.parse(raw) ?? undefined;
	} catch {
		// Malformed legacy metadata can still be backed by a valid transcript.
		return undefined;
	}
}

function matchesLegacyIdentity(entries: LegacyEntry[], { cwd, mainSessionFile }: RosterOptions): boolean {
	const meta = legacyMeta(entries);
	const savedMain = typeof meta?.mainSessionFile === "string" ? meta.mainSessionFile.trim() : "";
	if (savedMain) {
		if (!mainSessionFile || canonicalizeFsPath(savedMain) !== canonicalizeFsPath(mainSessionFile)) return false;
	} else if (hasWindowsCaseCollision(mainSessionFile) || hasWindowsCaseCollision(cwd)) {
		// Even the local key may be the old lowercased key for a different session.
		return false;
	}

	const knownCwds = typeof meta?.cwd === "string" && meta.cwd.trim() ? [meta.cwd] : [];
	const addHeaderCwd = ({ file }: LegacyEntry) => {
		if (!fs.lstatSync(file).isFile()) return;
		const headerCwd = readSessionHeader(file)?.cwd;
		if (headerCwd) knownCwds.push(headerCwd);
	};
	for (const entry of entries) {
		if (entry.name.endsWith(".jsonl")) addHeaderCwd(entry);
	}
	if (!knownCwds.length) {
		// An orphaned rebase may have left only a backup or staged transcript.
		for (const entry of entries) {
			if (/\.jsonl\.rebased-\d+\.bak$/.test(entry.name)) addHeaderCwd(entry);
			if (entry.name.startsWith(".rebase-") && fs.lstatSync(entry.file).isDirectory()) {
				for (const child of childEntries(entry.file)) {
					if (child.name.endsWith(".jsonl")) addHeaderCwd(child);
				}
			}
		}
	}
	const expectedCwd = canonicalizeFsPath(cwd);
	return knownCwds.length > 0 && knownCwds.every((saved) => canonicalizeFsPath(saved) === expectedCwd);
}

function inspectLegacy(source: string, oldStage: string, options: RosterOptions): { empty: boolean; snapshots: LegacySnapshot[] } {
	const legacy = legacyPayload(source);
	const staged = legacyPayload(oldStage);
	const snapshots: LegacySnapshot[] = [];
	// Earlier builds moved pieces into .adopting-w1. Reunite disjoint pieces
	// only after checking their combined identity; never overwrite an overlap.
	const sourceAmbiguous = staged.length > 0 && legacy.length > 0 &&
		(hasWindowsCaseCollision(options.mainSessionFile) || hasWindowsCaseCollision(options.cwd)) && !legacyMeta(legacy)?.mainSessionFile;
	if (staged.length && !sourceAmbiguous && !staged.some(({ name }) => legacy.some((entry) => entry.name === name))) {
		const combined = [...legacy, ...staged];
		if (matchesLegacyIdentity(combined, options)) {
			return { empty: false, snapshots: [{ entries: combined, oldStage, restoreSource: source }] };
		}
	}
	if (legacy.length && matchesLegacyIdentity(legacy, options)) snapshots.push({ entries: legacy });
	if (staged.length && matchesLegacyIdentity(staged, options)) snapshots.push({ entries: staged, oldStage });
	return { empty: legacy.length === 0 && staged.length === 0, snapshots };
}

function snapshotDigest(entries: LegacyEntry[]): string {
	const digest = createHash("sha256");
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
			store.resumeImports(options);
			store.adoptLegacy(storageKey, options, false);
			const alias = options.legacyWindowsKey;
			if (alias && sanitizeId(alias) !== sanitizeId(storageKey)) store.adoptLegacy(alias, options, true);
			if (store.legacyGuard && !store.legacyGuard.armDurableFence()) {
				throw new Error("Could not publish the legacy compatibility fence; relay workers were not started.");
			}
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

	private adoptLegacy(key: string, options: RosterOptions, alias: boolean): void {
		const source = legacyWorkerDir(key, this.launchCwd);
		const oldStage = path.join(this.dir, alias ? `.adopting-w1-${sanitizeId(key)}` : ".adopting-w1");
		let guard: WorkerDirectoryLock | undefined;
		try {
			directoryEntries(mainSessionDir(key, this.launchCwd));
			const before = inspectLegacy(source, oldStage, options);
			// An alias is only a candidate, never a claim on its modern roster.
			// Do not create old lock paths for empty or unrelated aliases.
			if (!before.snapshots.length && (alias || !before.empty)) return;
			guard = compatibilityLock(key, this.launchCwd);
			requireLease(guard, alias ? "legacy Windows relay worker" : "legacy relay worker");
			const verified = inspectLegacy(source, oldStage, options);
			if (!alias && (verified.empty || verified.snapshots.length)) this.legacyGuard = guard;
			for (const snapshot of verified.snapshots) this.importLegacy(snapshot, options);
		} catch (error) {
			// An old process may reopen worker/ after its foreground lock dies.
			// It cannot write to workers/wN, so do not strand existing modern slots.
			if (!(alias && !guard) && !diskIds(this.dir).length) throw error;
		} finally {
			if (guard && this.legacyGuard !== guard) releaseLease(guard);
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
		const transaction = path.join(imports, snapshotDigest(snapshot.entries));
		if (directoryEntries(transaction) === undefined) {
			fs.mkdirSync(imports, { recursive: true });
			const stage = fs.mkdtempSync(path.join(imports, ".copy-"));
			try {
				const payload = path.join(stage, IMPORT_PAYLOAD);
				fs.mkdirSync(payload);
				for (const { name, file } of snapshot.entries) {
					fs.cpSync(file, path.join(payload, name), { recursive: true, force: false, errorOnExist: true });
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
		// Moving the payload both publishes the slot and leaves a durable receipt
		// (an import directory without payload). Reset cannot erase this receipt.
		fs.renameSync(payload, workerDir(this.key, this.nextId(), this.launchCwd));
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

	allocate(): string {
		this.assertOpen();
		const id = this.nextId();
		fs.mkdirSync(this.dir, { recursive: true });
		fs.mkdirSync(workerDir(this.key, id, this.launchCwd));
		return id;
	}

	close(): void {
		this.closed = true;
		const stores = activeRosters();
		if (stores.get(this.leasePath) === this) stores.delete(this.leasePath);
		if (this.legacyGuard && releaseLease(this.legacyGuard, () => relayWritersAreGone(this.dir))) {
			this.legacyGuard = undefined;
		}
		releaseLease(this.lease);
	}
}

/** Fence both generations of writers while detaching a closed ephemeral roster. */
export function withClosedRelayRoster(storageKey: string, launchCwd: string, fn: (root: string) => boolean): boolean {
	retryReleases();
	const lease = new RelayLifecycleLock(rosterLockDir(storageKey, launchCwd));
	let legacy: WorkerDirectoryLock | undefined;
	try {
		requireLease(lease, "relay roster cleanup");
		const root = mainSessionDir(storageKey, launchCwd);
		if (directoryEntries(root) === undefined) return true;
		verifyNoRelayWriters(workersDir(storageKey, launchCwd));
		legacy = compatibilityLock(storageKey, launchCwd);
		requireLease(legacy, "legacy relay worker cleanup");
		// A preserved persistent singleton does not belong to ephemeral cleanup,
		// even if its directory was somehow named with an ephemeral storage key.
		const legacyMain = legacyMeta(legacyPayload(legacy.dir))?.mainSessionFile;
		if (typeof legacyMain === "string" && legacyMain.trim()) return false;
		return fn(root);
	} catch {
		return false;
	} finally {
		if (legacy) releaseLease(legacy);
		releaseLease(lease);
	}
}
