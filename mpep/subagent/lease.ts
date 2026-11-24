import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join, sep, toNamespacedPath } from "node:path";
import { finishRecordBarrier, syncCacheDirectories } from "./durable-storage.ts";
import { comparePosixLeaseIdentity, getPosixLeaseIdentity, type PosixLeaseIdentity } from "./posix-lease-identity.ts";
import { recoverPosixProcessTree, syncPosixDirectory, type PosixProcessTree } from "./posix-process-supervisor.ts";
import { getSelfStartId, linuxZombieOwner, processStartIdsProveReuse, readProcessStartId } from "./process-reaper.ts";
import type { WriterRecovery } from "./storage-recovery.ts";
import { getWindowsBootId, isPriorWindowsBoot, recoverWindowsProcessTree, type WindowsProcessTree } from "./windows-process-job.ts";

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
type PendingWriter = Pick<ForeignOwner, "writerPid" | "writerKind" | "writerReceiptRetry">;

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
		finishMigrationFence(rolling, join(rolling, String(next), "owner.json"));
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

function finishMigrationFence(rolling: string, ownerFile: string): void {
	syncCacheDirectories(rolling);
	// The lease can be on a different Darwin volume from the payload. A full
	// flush of moved metadata cannot seal this old election's write cache.
	finishRecordBarrier(ownerFile);
}

/** Verify and reseal a previously published migration fence without electing on the old key. */
export function confirmMigrationFence(dir: string, target: string): void {
	const rolling = join(dir, ".rolling");
	const { previous } = readTip(rolling, join(rolling, ".floor"));
	if (previous?.owner.host !== MIGRATED_LEASE_HOST || previous.owner.migrationTarget !== target ||
		hasMarker(`${previous.slot}.released`)) {
		throw new LeaseLostError("Cannot verify the legacy subagent migration fence.");
	}
	finishMigrationFence(rolling, previous.slot);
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
			const priorBoot = posixBoot === "prior-boot" ||
				(posixBoot === undefined && host === localHost && isPriorWindowsBoot(previous.owner.windowsBootId));
			// A verified prior boot rules out both the owner and every writer.
			// Otherwise only a matching POSIX PID view, or the legacy rule for
			// records without POSIX evidence, permits local process/receipt checks.
			if (!priorBoot) {
				const local = posixBoot === undefined ? host === localHost : posixBoot === "same-boot";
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
