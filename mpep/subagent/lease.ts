import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep, toNamespacedPath } from "node:path";
import { finishRecordBarrier, publishDurable, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import {
	isStoredPreflightAsset, recoverPreflightAsset, storePreflightAsset,
	type OwnedPreflightDirectory, type PreflightRoots, type StoredPreflightAsset,
} from "./extension-preflight-assets.ts";
import { subagentRoot } from "./paths.ts";
import { comparePosixLeaseIdentity, getPosixLeaseIdentity, type PosixLeaseIdentity } from "./posix-lease-identity.ts";
import { recoverPosixProcessTree, syncPosixDirectory, type PosixProcessTree } from "./posix-process-supervisor.ts";
import { getSelfStartId, linuxZombieOwner, processStartIdsProveReuse, readProcessStartId } from "./process-reaper.ts";
import type { WriterRecovery } from "./storage-recovery.ts";
import { compareWindowsLeaseBoot, getWindowsBootId, recoverWindowsProcessTree, type WindowsProcessTree } from "./windows-process-job.ts";

interface ProcessIdentity {
	pid: number;
	startId?: string;
}

interface Owner extends ProcessIdentity {
	host: string;
	token: string;
	windowsBootId?: string;
	posixIdentity?: PosixLeaseIdentity;
	migrationTarget?: string;
}

type WriterTree = WindowsProcessTree | PosixProcessTree;
type PendingWriter = Pick<ForeignOwner, "writerPid" | "writerKind" | "writerReceiptRetry" | "preflight">;

export interface PreflightJournal {
	readonly receipt: string;
	start(): void;
	spawned(pid: number): void;
	/** Record only assets still owned by this attempt, after containment drained. */
	drained(assets: readonly OwnedPreflightDirectory[]): void;
	finish(): void;
}

export type PreparePreflight = (tree: WriterTree, assets: readonly OwnedPreflightDirectory[]) => PreflightJournal;

type PreflightRecord = { state: "stopped" } | {
	state: "starting" | "spawned" | "drained";
	tree: WriterTree;
	assets: readonly StoredPreflightAsset[];
	pid?: number;
};

const PREFLIGHT_TOKEN = "[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}";
const PREFLIGHT_JOURNAL = new RegExp(`^owner\\.json\\.preflight-(${PREFLIGHT_TOKEN})\\.json$`);

function preflightRoots(leaseDir: string): PreflightRoots {
	const root = subagentRoot();
	const leaseRoot = join(root, "leases");
	const sessionKey = /^v[23]-[a-f0-9]{64}$/;
	let [session, ...parts] = relative(leaseRoot, leaseDir).split(sep);
	// Cold drop can elect on a verified physical path under a reserved subtree.
	// Use the configured lease root in either spelling, not a name in the record.
	if (process.platform === "win32" && !sessionKey.test(session)) {
		try { [session, ...parts] = relative(fs.realpathSync.native(leaseRoot), leaseDir).split(sep); }
		catch { /* An unresolvable root supplies no mailbox authority. */ }
	}
	const instance = parts.at(-1);
	const mailbox = sessionKey.test(session) && instance && /^[a-z0-9_-]+$/.test(instance)
		? join(root, "sessions", session, instance) : undefined;
	return { scratch: tmpdir(), agentDir: dirname(dirname(root)), mailbox };
}

type Writer = { state: "stopped" } | (
	({ state: "starting" } | ({ state: "spawned"; pidKind?: "windows-supervisor" | "posix-supervisor" } & ProcessIdentity)) & { tree?: WriterTree }
);

const localHost = hostname();

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

function readRecord<T>(file: string): T | null | undefined {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8")) as T | null;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function isProcessIdentity(value: Partial<ProcessIdentity>): value is ProcessIdentity {
	return typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0 && value.pid <= 0x7fffffff &&
		(value.startId === undefined || (typeof value.startId === "string" && value.startId.length > 0));
}

function readOwner(slot: string): Owner | undefined {
	const owner = readRecord<Partial<Owner>>(slot);
	if (owner === undefined) return undefined;
	if (!owner || typeof owner.host !== "string" || !owner.host || typeof owner.token !== "string" ||
		!/^[a-f0-9-]{36}$/.test(owner.token) || !isProcessIdentity(owner)) {
		throw new Error(`Invalid subagent lease record: ${slot}`);
	}
	return owner as Owner;
}

function pidProvenGone(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		// An inaccessible PID is not evidence that the old writer is gone.
		return errorCode(error) === "ESRCH";
	}
}

function processProvenDead({ pid, startId }: ProcessIdentity): boolean {
	if (pidProvenGone(pid)) return true;
	if (!startId || (process.platform === "win32" && !/^[1-9]\d{14,18}$/.test(startId))) return false;
	const runningStart = pid === process.pid ? getSelfStartId() : readProcessStartId(pid);
	return runningStart !== undefined && processStartIdsProveReuse(startId, runningStart);
}

function writerReceipt(slot: string, tree: WriterTree): string {
	const stem = `${slot}.writer-${tree.token}`;
	return tree.kind === "posix-supervisor" ? `${stem}.posix` : stem;
}

function pendingWriter(slot: string): PendingWriter | undefined {
	const writer = readRecord<Writer>(`${slot}.writer`);
	// The old marker has no writer identity to verify. New launches never create it.
	if (writer === undefined) return hasMarker(`${slot}.unconfirmed`) ? {} : undefined;
	if (writer?.state === "stopped") return undefined;
	if (writer?.state !== "starting" && writer?.state !== "spawned") return {};
	const spawned = writer.state === "spawned" && isProcessIdentity(writer) ? writer : undefined;
	const pending = spawned ? { writerPid: spawned.pid } : {};
	if (writer.tree === undefined) {
		// A legacy journal has no containment proof. The absence of a leader
		// or its group does not rule out detached groups or adopted descendants.
		return pending;
	}
	const { tree } = writer;
	if (!tree || typeof tree.token !== "string" || !/^[a-f0-9-]{36}$/.test(tree.token)) return {};
	// Older job journals recorded the bootstrap wrapper. Do not report its
	// PID as a supervisor PID, but still use the job token for recovery.
	const pidKind = tree.kind === "posix-supervisor" ? tree.kind : "windows-supervisor";
	const supervisor = spawned?.pidKind === pidKind ? pending : {};
	if (tree.kind !== "posix-supervisor" && tree.kind !== "windows-job") return supervisor;
	const receipt = writerReceipt(slot, tree);
	let recovery: WriterRecovery = "blocked";
	if (tree.kind === "windows-job") recovery = recoverWindowsProcessTree(tree.token, receipt);
	else if (process.platform === "linux" || process.platform === "darwin") {
		recovery = recoverPosixProcessTree(receipt, writer.state === "starting");
	}
	if (recovery === "confirmed") return undefined;
	return {
		...supervisor,
		writerKind: tree.kind,
		...((recovery === "retryable" || (tree.kind === "posix-supervisor" && recovery === "draining")) &&
			{ writerReceiptRetry: true as const }),
	};
}

function preflightReceipt(file: string, tree: WriterTree): string {
	return `${file.slice(0, -5)}${tree.kind === "posix-supervisor" ? ".posix" : ""}`;
}

/** Called only after proving the election owner and its RPC writer cannot write. */
function pendingPreflight(slot: string, priorBoot: boolean): PendingWriter | undefined {
	const dir = dirname(slot);
	const roots = preflightRoots(dirname(dirname(dir)));
	let entries: string[];
	try { entries = fs.readdirSync(dir); }
	catch { return { preflight: true, writerReceiptRetry: true }; }
	for (const name of entries) {
		const match = PREFLIGHT_JOURNAL.exec(name);
		if (!match) continue;
		const file = join(dir, name);
		let record: PreflightRecord | null | undefined;
		try {
			const stat = fs.lstatSync(file, { throwIfNoEntry: false });
			if (!stat?.isFile() || stat.size > 8192) return { preflight: true };
			record = readRecord<PreflightRecord>(file);
		}
		catch (error) {
			return { preflight: true, ...(error instanceof SyntaxError ? {} : { writerReceiptRetry: true }) };
		}
		if (record?.state === "stopped") continue;
		if (!record || !["starting", "spawned", "drained"].includes(record.state) || record.tree?.token !== match[1] ||
			!["posix-supervisor", "windows-job"].includes(record.tree.kind) || !Array.isArray(record.assets) ||
			record.assets.length > 2 || !record.assets.every(isStoredPreflightAsset)) return { preflight: true };
		const { tree } = record;
		const pending = { preflight: true as const, writerKind: tree.kind,
			writerPid: isProcessIdentity(record) ? record.pid : undefined };
		if (!priorBoot && record.state !== "drained") {
			const receipt = preflightReceipt(file, tree);
			const recovery = tree.kind === "windows-job" ? recoverWindowsProcessTree(tree.token, receipt) :
				process.platform === "linux" || process.platform === "darwin"
					? recoverPosixProcessTree(receipt, record.state === "starting") : "blocked";
			if (recovery !== "confirmed") return { ...pending,
				...((recovery === "draining" || recovery === "retryable") && { writerReceiptRetry: true as const }) };
		}
		try {
			for (const asset of record.assets) recoverPreflightAsset(asset, roots);
		} catch {
			return { ...pending, writerReceiptRetry: true };
		}
	}
}

function publishRecord(target: string, record: Owner | Writer | number, durable = false): void {
	const privateFile = `${target}.${randomUUID()}.tmp`;
	const fd = fs.openSync(privateFile, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, JSON.stringify(record), "utf8");
			if (durable) fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(privateFile, target);
		if (durable) syncPosixDirectory(dirname(target));
	} finally {
		try { fs.unlinkSync(privateFile); } catch { /* Only this writer's temporary name. */ }
	}
}

function hasMarker(file: string): boolean {
	try {
		if (!fs.lstatSync(file).isFile()) throw new Error(`Invalid subagent lease marker: ${file}`);
		return true;
	} catch (error) {
		if (errorCode(error) === "ENOENT") return false;
		throw error;
	}
}

function mark(file: string): void {
	let fd: number;
	try {
		fd = fs.openSync(file, "wx", 0o600);
	} catch (error) {
		if (errorCode(error) !== "EEXIST" || !hasMarker(file)) throw error;
		return;
	}
	// This is an empty marker: opening it has already committed the release.
	try { fs.closeSync(fd); } catch { /* Do not report a published release as retryable. */ }
}

type WitnessRootIdentity = Pick<fs.BigIntStats, "dev" | "ino" | "birthtimeNs">;
const LEASE_KEY = /^[a-z0-9_-]+$/;

function sameWitnessRoot(current: fs.BigIntStats | undefined, expected: WitnessRootIdentity): boolean {
	return current?.isDirectory() === true && current.ino !== 0n && current.dev === expected.dev &&
		current.ino === expected.ino && current.birthtimeNs === expected.birthtimeNs;
}

export interface DropRecoveryRoot {
	readonly logical: string;
	readonly parent: string;
	readonly physical: string;
	readonly identity: WitnessRootIdentity;
	readonly parentIdentity: WitnessRootIdentity;
}

/** Resolve an existing lease key without enumerating an arbitrary junction target. */
export function windowsDropRecoveryRoot(leaseParent: string, key: string): DropRecoveryRoot | undefined {
	if (!LEASE_KEY.test(key)) return undefined;
	const parent = fs.realpathSync.native(leaseParent);
	const logical = join(leaseParent, key);
	const physical = fs.realpathSync.native(logical);
	// Native realpaths give the on-disk spelling. Do not case-fold this
	// boundary: NTFS can enable distinct case-sensitive sibling directories.
	const prefix = parent.endsWith(sep) ? parent : parent + sep;
	if (!physical.startsWith(prefix)) return undefined;
	const components = physical.slice(prefix.length).split(sep);
	if (components.at(-1) !== key) return undefined;
	// A direct canonical key has its own election. A junction can use a
	// same-named physical root in a reserved subtree, not another key's root
	// (or a directory inside that key's election or payload).
	if (components.length > 1 && LEASE_KEY.test(components[0].toLowerCase())) return undefined;
	const identity = fs.lstatSync(physical, { bigint: true, throwIfNoEntry: false });
	const parentIdentity = fs.lstatSync(parent, { bigint: true, throwIfNoEntry: false });
	if (!identity?.isDirectory() || identity.ino === 0n || !parentIdentity?.isDirectory() || parentIdentity.ino === 0n) return undefined;
	const root = { logical, parent, physical, identity, parentIdentity };
	assertDropRecoveryRoot(root);
	return root;
}

/** Recheck the scan binding before election and before using its proofs. */
export function assertDropRecoveryRoot(root: DropRecoveryRoot): void {
	if (fs.realpathSync.native(dirname(root.logical)) !== root.parent ||
		fs.realpathSync.native(root.logical) !== root.physical || fs.realpathSync.native(root.physical) !== root.physical ||
		!sameWitnessRoot(fs.lstatSync(root.parent, { bigint: true, throwIfNoEntry: false }), root.parentIdentity) ||
		!sameWitnessRoot(fs.lstatSync(root.physical, { bigint: true, throwIfNoEntry: false }), root.identity)) {
		throw new LeaseLostError("The cold drop scan no longer names the verified physical lease root.");
	}
	const rolling = fs.lstatSync(join(root.physical, ".rolling"), { throwIfNoEntry: false });
	if (rolling && !rolling.isDirectory()) throw new LeaseLostError("The cold drop scan found an invalid rolling lease directory.");
}

/** A verified ownership mismatch, as distinct from inability to read the evidence. */
export class LeaseLostError extends Error {}

export class InstanceLease {
	private readonly slot: string;
	private readonly owner: Owner;
	private readonly witnessRoot?: WitnessRootIdentity;
	private writerTree?: WriterTree;
	private readonly preparing = new Set<string>();

	constructor(slot: string, owner: Owner, witnessRoot?: WitnessRootIdentity) {
		this.slot = slot;
		this.owner = owner;
		this.witnessRoot = witnessRoot;
	}

	/** Authorize native witness work on the opened physical root of this election. */
	assertDropHistoryDirectory(fd: number): string {
		this.assertHeld();
		const current = fs.fstatSync(fd, { bigint: true });
		const root = this.witnessRoot;
		if (!root || !sameWitnessRoot(current, root)) {
			throw new LeaseLostError("The drop history witness directory does not belong to this lease.");
		}
		return this.owner.token;
	}

	/** Bind this CAS winner to the actual instance directory before any metadata writes. */
	bindDirectory(dir: string): void {
		this.assertHeld();
		publishRecord(join(dir, "owner.lock"), this.owner);
	}

	assertDirectory(dir: string): void {
		this.assertHeld();
		const bound = readOwner(join(dir, "owner.lock"));
		if (!bound) throw new Error(`Cannot verify the instance directory binding: ${dir}`);
		if (bound.token !== this.owner.token) {
			throw new LeaseLostError(`Subagent instance directory no longer belongs to this lease: ${dir}`);
		}
	}

	assertHeld(): void {
		const owner = readOwner(this.slot);
		if ((owner && owner.token !== this.owner.token) || hasMarker(`${this.slot}.released`)) {
			throw new LeaseLostError("Subagent instance lease is no longer held by this pool.");
		}
		if (!owner) throw new Error(`Cannot verify the subagent lease record: ${this.slot}`);
	}

	release(): void {
		this.assertHeld();
		if (this.preparing.size) throw new Error("Cannot release a lease with unfinished installer preflights.");
		mark(`${this.slot}.released`);
	}

	/** Retire the old election before moving its payload. A cooperating old
	 * binary sees a foreign owner even after this process exits. */
	sealForMigration(target: string): void {
		this.assertHeld();
		const current = dirname(this.slot);
		const rolling = dirname(current);
		const next = Number(basename(current)) + 1;
		if (basename(rolling) !== ".rolling" || !Number.isSafeInteger(next) || !MIGRATION_TARGET.test(target)) {
			throw new Error("Invalid subagent lease migration fence.");
		}
		// Publish a successor, never replace the held record: a delayed old
		// contender trying to publish this generation must lose at rename.
		publishOwner(rolling, next, {
			pid: process.pid, host: MIGRATED_LEASE_HOST, token: randomUUID(), migrationTarget: target,
		}, true);
		confirmMigrationFence(dirname(rolling), target);
	}

	/** An installer gets its own durable gate and never edits the RPC journal. */
	preparePreflight(tree: WriterTree, assets: readonly OwnedPreflightDirectory[]): PreflightJournal {
		this.assertHeld();
		if (!PREFLIGHT_JOURNAL.test(`owner.json.preflight-${tree.token}.json`) || this.preparing.has(tree.token) || assets.length > 2) {
			throw new Error("Invalid installer preflight registration.");
		}
		const roots = preflightRoots(dirname(dirname(dirname(this.slot))));
		const entries = new Map(assets.map(asset => [asset, storePreflightAsset(asset, roots)]));
		const file = `${this.slot}.preflight-${tree.token}.json`;
		const receipt = preflightReceipt(file, tree);
		let state: PreflightRecord | undefined;
		const publish = (next: PreflightRecord) => {
			this.assertHeld();
			publishDurable(file, JSON.stringify(next));
			state = next;
		};
		this.preparing.add(tree.token);
		return {
			receipt,
			// The caller can still close this handle if the first barrier fails
			// after publication. No supervisor has been launched in that case.
			start: () => {
				if (state) throw new Error("Installer preflight already registered.");
				publish({ state: "starting", tree, assets: [...entries.values()] });
			},
			spawned: (pid) => {
				if (state?.state !== "starting" || !isProcessIdentity({ pid })) throw new Error("Invalid preflight supervisor identity.");
				publish({ state: "spawned", tree, assets: state.assets, pid });
			},
			drained: (remaining) => {
				const evidence = remaining.map(asset => entries.get(asset));
				const previous = state?.state === "stopped" ? undefined : state?.assets;
				if (state?.state === "stopped" || evidence.some(asset => !asset || (previous && !previous.includes(asset)))) {
					throw new Error("Cannot add relinquished installer cleanup evidence.");
				}
				publish({ state: "drained", tree, assets: evidence as StoredPreflightAsset[] });
			},
			finish: () => {
				if (state?.state === "stopped") return;
				if (state?.state !== "drained") throw new Error("Cannot close an installer preflight before drain.");
				publish({ state: "stopped" });
				this.preparing.delete(tree.token);
				for (const suffix of tree.kind === "posix-supervisor" ? [""] : [".armed", ".drained"]) {
					try { fs.unlinkSync(`${receipt}${suffix}`); } catch { /* Inert after the stopped record. */ }
				}
			},
		};
	}

	prepareWriter(tree?: WriterTree): string | undefined {
		this.assertHeld();
		publishRecord(`${this.slot}.writer`, { state: "starting", tree }, tree?.kind === "posix-supervisor");
		this.cleanWriterReceipts();
		this.writerTree = tree;
		return tree ? writerReceipt(this.slot, tree) : undefined;
	}

	/** Commit the gated supervisor identity before allowing it to launch the RPC writer. */
	recordWriter(pid: number | undefined): void {
		this.assertHeld();
		// Missing PID evidence is not confirmation that spawn never created a writer.
		if (pid === undefined) return;
		const target = `${this.slot}.writer`;
		if (this.writerTree?.kind === "posix-supervisor") {
			const startId = readProcessStartId(pid);
			if (!startId) throw new Error(`Cannot identify the gated POSIX RPC supervisor (PID ${pid})`);
			publishRecord(target, { state: "spawned", pid, startId, pidKind: this.writerTree.kind, tree: this.writerTree }, true);
			return;
		}
		if (this.writerTree) {
			// Readiness reports the real supervisor PID. Only the job token and
			// receipts, not this diagnostic PID, authorize Windows recovery.
			publishRecord(target, { state: "spawned", pid, pidKind: "windows-supervisor", tree: this.writerTree });
			return;
		}
		publishRecord(target, { state: "spawned", pid });
		const startId = readProcessStartId(pid);
		if (startId) publishRecord(target, { state: "spawned", pid, startId });
	}

	recordWriterStopped(): void {
		this.assertHeld();
		publishRecord(`${this.slot}.writer`, { state: "stopped" }, this.writerTree?.kind === "posix-supervisor");
		this.cleanWriterReceipts();
		this.writerTree = undefined;
	}

	private cleanWriterReceipts(): void {
		if (!this.writerTree) return;
		const receipt = writerReceipt(this.slot, this.writerTree);
		for (const suffix of this.writerTree.kind === "posix-supervisor" ? [""] : [".armed", ".drained"]) {
			try { fs.unlinkSync(`${receipt}${suffix}`); } catch { /* Inert after publishing the next writer state. */ }
		}
	}
}

export interface ForeignOwner {
	/** PID of the lease owner, not of its RPC writer. */
	pid: number;
	host: string;
	unconfirmedReap?: true;
	/** A supervised writer's PID is diagnostic only; containment receipts authorize recovery. */
	writerPid?: number;
	writerKind?: "windows-job" | "posix-supervisor";
	/** Recheck transient receipt I/O or an armed POSIX gate still missing its drain proof. */
	writerReceiptRetry?: true;
	preflight?: true;
	/** Only a sealed legacy election can name the migration destination. */
	migrationTarget?: string;
}

export type LeaseClaim = { lease: InstanceLease } | { foreignOwner: ForeignOwner };

const GENERATION = /^(0|[1-9]\d*)$/;
const MIGRATION_TARGET = /^v3-[a-f0-9]{64}$/;
const MIGRATED_LEASE_HOST = "<mpep:migrated-lease>";

function publishOwner(dir: string, generation: number, owner: Owner, durable = false): void {
	// On Windows mkdtemp's suffix can exceed MAX_PATH even for a legal instance key.
	const staging = fs.mkdtempSync(toNamespacedPath(join(dir, `.claim-${generation}-`)));
	try {
		fs.writeFileSync(join(staging, "owner.json"), JSON.stringify(owner), { flag: "wx", mode: 0o600, flush: durable });
		if (durable) syncCacheDirectories(join(dir, basename(staging)));
		// Neither Windows nor POSIX can replace a populated directory by rename.
		fs.renameSync(staging, join(dir, String(generation)));
	} finally {
		try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* Only our staging path. */ }
	}
}

function readFloor(file: string): number {
	const floor = readRecord<number>(file);
	if (floor === undefined) return 0; // Legacy slots begin at zero.
	if (typeof floor !== "number" || !Number.isSafeInteger(floor) || floor < 0) {
		throw new Error(`Invalid subagent lease floor: ${file}`);
	}
	return floor;
}

function compactGenerations(dir: string, floorFile: string, generation: number): void {
	// Only the validated, unreleased winner can advance the floor. Publish it before
	// pruning so a contender delayed at rename can never acquire a recycled path.
	publishRecord(floorFile, generation);
	for (const entry of fs.readdirSync(dir)) {
		const staleClaim = /^\.claim-(0|[1-9]\d*)-/.exec(entry);
		const old = GENERATION.test(entry) ? Number(entry) : Number(staleClaim?.[1]);
		if (old < generation) {
			try { fs.rmSync(join(dir, entry), { recursive: true, force: true }); } catch { /* Retry at the next compaction. */ }
		}
	}
}

// Older binaries do not know about the floor. A permanent foreign-owner record at
// their original tip blocks them even after every rolling generation has been pruned.
// Never remove the pre-upgrade prefix: an old contender may already be paused inside it.
const SEALED_LEGACY_HOST = "<mpep:rolling-lease>";

export function claimInstanceLease(dir: string): LeaseClaim {
	const rolling = join(dir, ".rolling");
	if (!fs.existsSync(rolling)) {
		fs.mkdirSync(dir, { recursive: true });
		const boundary = elect(dir, true);
		if (!("foreignOwner" in boundary) || boundary.foreignOwner.host !== SEALED_LEGACY_HOST) return boundary;
		fs.mkdirSync(rolling, { recursive: true });
	}
	// A junction is allowed if it names this same physical directory. Capture
	// the root before election; a later pathname substitution cannot authorize it.
	const witnessRoot = process.platform === "win32" ? fs.statSync(dir, { bigint: true }) : undefined;
	return elect(rolling, false, witnessRoot);
}

function readTip(dir: string, floorFile: string) {
	for (;;) {
		const floor = readFloor(floorFile);
		let generation = floor;
		let previous: { slot: string; owner: Owner } | undefined;
		for (;;) {
			const slot = join(dir, String(generation), "owner.json");
			const owner = readOwner(slot);
			if (!owner) break;
			previous = { slot, owner };
			generation++;
			if (!Number.isSafeInteger(generation)) throw new Error("Subagent lease generation exhausted.");
		}
		// Traversal can cross a slot removed by a concurrent compaction. Restart
		// rather than using an obsolete predecessor or treating it as genesis.
		if (readFloor(floorFile) !== floor) continue;
		if (!previous && floor > 0) throw new Error(`Missing subagent lease floor slot: ${dir}`);
		return { floor, generation, previous };
	}
}

/** Verify and reseal a published migration fence, including the paths old readers follow to find it. */
export function confirmMigrationFence(dir: string, target: string): void {
	const rolling = join(dir, ".rolling");
	const legacyFloor = join(dir, ".floor");
	const rollingFloor = join(rolling, ".floor");
	const legacy = readTip(dir, legacyFloor);
	const sealed = readTip(rolling, rollingFloor);
	const { previous } = sealed;
	if (legacy.previous?.owner.host !== SEALED_LEGACY_HOST || hasMarker(`${legacy.previous.slot}.released`) ||
		previous?.owner.host !== MIGRATED_LEASE_HOST || previous.owner.migrationTarget !== target ||
		hasMarker(`${previous.slot}.released`)) {
		throw new LeaseLostError("Cannot verify the legacy subagent migration fence.");
	}
	// A surviving tip is not a fence if a floor or any earlier slot on its
	// addressing prefix can roll back. Pre-rolling readers may start at zero
	// regardless of the stored floor; rolling readers start at their floor.
	for (const [root, floorFile, start, end] of [
		[dir, legacyFloor, 0, legacy.generation], [rolling, rollingFloor, sealed.floor, sealed.generation],
	] as const) {
		if (fs.lstatSync(floorFile, { throwIfNoEntry: false })) syncFile(floorFile);
		for (let generation = start; generation < end; generation++) {
			const slot = join(root, String(generation));
			syncFile(join(slot, "owner.json"));
			syncCacheDirectories(slot);
		}
	}
	// A full flush of moved metadata cannot seal the old lease volume on Darwin.
	finishRecordBarrier(previous.slot);
}

/** Publish complete, non-replaceable election slots; the floor fences delayed contenders. */
function elect(dir: string, sealLegacy: boolean, witnessRoot?: WitnessRootIdentity): LeaseClaim {
	const floorFile = join(dir, ".floor");
	let posixIdentity: PosixLeaseIdentity | undefined;
	for (;;) {
		const { floor, generation, previous } = readTip(dir, floorFile);
		if (previous && !hasMarker(`${previous.slot}.released`)) {
			const { pid, host, migrationTarget } = previous.owner;
			if (host === MIGRATED_LEASE_HOST) {
				return { foreignOwner: { pid, host, migrationTarget: typeof migrationTarget === "string" && MIGRATION_TARGET.test(migrationTarget)
					? migrationTarget : undefined } };
			}
			const posixBoot = previous.owner.posixIdentity === undefined ? undefined :
				comparePosixLeaseIdentity(previous.owner.posixIdentity, posixIdentity ??= getPosixLeaseIdentity());
			const windowsBoot = process.platform === "win32" && previous.owner.windowsBootId !== undefined ?
				compareWindowsLeaseBoot(previous.owner.windowsBootId) : undefined;
			const boot = posixBoot ?? windowsBoot;
			// A verified prior boot rules out both the owner and every writer.
			// Otherwise use a verified local process view. Hostname compatibility
			// applies only to historical records without that platform's evidence.
			if (boot !== "prior-boot") {
				const local = boot === undefined ? host === localHost : boot === "same-boot";
				const ownerExited = local && ((posixBoot === "same-boot" && linuxZombieOwner(pid)) || processProvenDead(previous.owner));
				if (!ownerExited) {
					if (readFloor(floorFile) !== floor) continue;
					return { foreignOwner: { pid, host } };
				}
				// Only after proving owner death: a writer may have spawned just before it exited.
				const writer = hasMarker(`${previous.slot}.released`) ? undefined : pendingWriter(previous.slot);
				if (writer) {
					if (readFloor(floorFile) !== floor) continue;
					return { foreignOwner: { pid, host, unconfirmedReap: true, ...writer } };
				}
			}
			const installer = pendingPreflight(previous.slot, boot === "prior-boot");
			if (installer) {
				if (readFloor(floorFile) !== floor) continue;
				return { foreignOwner: { pid, host, unconfirmedReap: true, ...installer } };
			}
		}

		const generationDir = join(dir, String(generation));
		const slot = join(generationDir, "owner.json");
		const host = sealLegacy ? SEALED_LEGACY_HOST : localHost;
		const candidate: Owner = {
			pid: process.pid,
			host,
			startId: getSelfStartId(),
			token: randomUUID(),
			windowsBootId: sealLegacy ? undefined : getWindowsBootId(),
			posixIdentity: sealLegacy ? undefined : (posixIdentity ??= getPosixLeaseIdentity()),
		};
		try {
			publishOwner(dir, generation, candidate);
		} catch (error) {
			if (readFloor(floorFile) > generation || readOwner(slot)) continue;
			throw error;
		}
		if (readFloor(floorFile) > generation) {
			// Publication in a pruned slot is inert. All occupants below the floor
			// are stale, so even a concurrent cleanup or republication is harmless.
			try { fs.rmSync(generationDir, { recursive: true, force: true }); } catch { /* Retry at compaction. */ }
			continue;
		}
		if (sealLegacy) return { foreignOwner: { pid: candidate.pid, host } };
		try { compactGenerations(dir, floorFile, generation); } catch { /* Safe to retry at the next election. */ }
		return { lease: new InstanceLease(slot, candidate, witnessRoot) };
	}
}
