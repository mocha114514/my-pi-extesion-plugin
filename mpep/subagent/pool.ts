import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { hostname } from "node:os";
import * as path from "node:path";
import type { RpcSubprocess } from "./client.ts";
import {
	enqueueRetiredPool,
	forgetRecoveryReminderProjection,
	recoveryMailbox,
	reportRetiredLeaseRelease,
	type ReleasedRetiredLease,
} from "./retired-pools.ts";
import { recoverDispatch } from "./dispatch.ts";
import {
	cleanWithTemporaryDropLease,
	deferDropHandoff,
	hasTemporaryLeaseCleanup,
	pendingTemporaryLeaseCleanup,
	releaseUnregisteredLease,
} from "./drop-cleanup.ts";
import { DropStorage, publishDurable, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import { discoverDrops, finishDrop, prepareDrop, reapOrphanDrop, resolveDropMove, retireDrop, type Drop, type DropRecovery } from "./drop-storage.ts";
import { claimInstanceLease, LeaseLostError, type ForeignOwner, type InstanceLease } from "./lease.ts";
import { canonicalId, instanceDir, instanceLeaseDir, mainSessionDir } from "./paths.ts";
import { getSelfStartId } from "./process-reaper.ts";
import type { DisplayItem, UsageStats } from "./render.ts";
import { syncKeptHistory } from "./spawn-policy.ts";
import { finishRunTiming, type RunTiming } from "./timing.ts";

export type InstanceStatus = "running" | "awaiting_decision" | "kept" | "recovered";

export interface InstanceMeta extends RunTiming {
	readonly id: string;
	agent: string;
	/** Absolute working directory, fixed at creation; absent on older metadata. */
	cwd?: string;
	/** Pi session id (uuid); the session file is <dir>/<timestamp>_<sessionId>.jsonl. */
	readonly sessionId: string;
	task: string;
	model?: string;
	thinking?: string;
	createdAt: number;
	updatedAt: number;
	status: InstanceStatus;
	/** Informational only; the lease, not meta.json, authorizes writes. */
	ownerPid?: number;
	ownerStartId?: string;
	/** An unread result survives restart and is spared by the settle sweep. */
	unread?: boolean;
	/** A checked recovery mailbox must not be projected again after reload. */
	readMailbox?: string;
	lastError?: string;
	/** Warm continuations honor the spawn-time contract, not edited agent definitions. */
	hasStructuredOutput?: boolean;
	/** Identifies the dispatch that committed, even when wall-clock timestamps coincide. */
	dispatchId?: string;
	/** An abort or admitted drop may revoke delivery even if the child left output on disk. */
	resultSuppressed?: true;
	/** Set only after the dispatch retired or its writer was confirmed stopped. */
	abortConfirmed?: true;
}

interface ResultBody {
	readonly output: string;
	written?: true;
}

interface StagedTextResult extends ResultBody {
	readonly client: RpcSubprocess;
}

export interface Instance {
	meta: InstanceMeta;
	readonly dir: string;
	client?: RpcSubprocess;
	/** True while client.start() is in flight, before runPromise exists. */
	starting?: boolean;
	/** Read-only until a recheck wins ownership. An unconfirmed reap can outlive the PID. */
	foreignOwner?: ForeignOwner;
	displayItems: DisplayItem[];
	usage: UsageStats;
	finalOutput: string;
	/** Suppresses the background wake-up notification after an intentional abort. */
	abortInitiated?: boolean;
	runPromise?: Promise<void>;
	/** Foreground delivery and any text body still owed by this exact dispatch. */
	delivery?: {
		dispatchId: string | undefined;
		cancel: AbortController;
		promptEndedAt?: number;
		textResult?: StagedTextResult;
	};
}

const META_FILE = "meta.json";
const RESULT_FILE = "result.md";
const OUTPUT_FILE = "output.json";
const ABORT_FILE = ".abort.json";
const KEPT_READ_FILE = ".kept-read.json";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

type ReleasedInstanceRecovery =
	| { state: "owned"; instance: Instance }
	| { state: "done" | "retry" };

type PendingAbort =
	| { phase: "intent"; text: string; dispatchSynced: boolean }
	| { phase: "running"; client?: RpcSubprocess; mailbox: string }
	| { phase: "stop"; client: RpcSubprocess; mailbox: string }
	| { phase: "startup"; client: RpcSubprocess; stopped: boolean }
	| { phase: "final"; stoppedClient?: RpcSubprocess; meta: InstanceMeta };

interface PendingKeep {
	meta: InstanceMeta;
	text: string;
	hasHistory: boolean;
}

interface KeptReadIntent {
	version: 1;
	sessionId: string;
	mailbox: string;
	previousReadMailbox?: string;
}

interface DiskInstanceMeta {
	meta: InstanceMeta;
	pendingKeptRead: boolean;
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

function isValidMeta(value: unknown): value is InstanceMeta {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const r = value as Record<string, unknown>;
	return (
		typeof r.id === "string" && r.id.length > 0 && !r.id.includes("\0") &&
		typeof r.agent === "string" && r.agent.length > 0 &&
		typeof r.sessionId === "string" && SAFE_ID.test(r.sessionId) &&
		typeof r.task === "string" &&
		(r.status === "running" || r.status === "awaiting_decision" || r.status === "kept" || r.status === "recovered") &&
		isTimestamp(r.createdAt) && isTimestamp(r.updatedAt) && r.updatedAt >= r.createdAt &&
		(r.runStartedAt === undefined || isTimestamp(r.runStartedAt)) &&
		(r.runEndedAt === undefined || (isTimestamp(r.runEndedAt) && isTimestamp(r.runStartedAt) && r.runEndedAt >= r.runStartedAt)) &&
		(r.cwd === undefined || (typeof r.cwd === "string" && path.isAbsolute(r.cwd))) &&
		(r.ownerPid === undefined || (typeof r.ownerPid === "number" && Number.isInteger(r.ownerPid) && r.ownerPid > 0 && r.ownerPid <= 0x7fffffff)) &&
		(r.ownerStartId === undefined || (typeof r.ownerStartId === "string" && r.ownerStartId.length > 0)) &&
		(r.model === undefined || typeof r.model === "string") &&
		(r.thinking === undefined || typeof r.thinking === "string") &&
		(r.unread === undefined || typeof r.unread === "boolean") &&
		(r.readMailbox === undefined || typeof r.readMailbox === "string") &&
		(r.lastError === undefined || typeof r.lastError === "string") &&
		(r.hasStructuredOutput === undefined || typeof r.hasStructuredOutput === "boolean") &&
		(r.dispatchId === undefined || (typeof r.dispatchId === "string" && /^[a-f0-9-]{36}$/.test(r.dispatchId))) &&
		(r.resultSuppressed === undefined || r.resultSuppressed === true) &&
		(r.abortConfirmed === undefined || (r.abortConfirmed === true && r.resultSuppressed === true && r.status !== "running"))
	);
}

function statEntry(entry: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(entry);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
}

function readKeptReadIntent(dir: string, meta: InstanceMeta): KeptReadIntent | undefined {
	if (meta.status !== "kept") return undefined;
	const file = path.join(dir, KEPT_READ_FILE);
	let intent: Partial<KeptReadIntent> | null;
	try {
		const stat = statEntry(file);
		if (!stat) return undefined;
		if (!stat.isFile()) throw new Error(`Invalid kept read intent: ${file}`);
		intent = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return undefined;
		throw error;
	}
	if (!intent || intent.version !== 1 || typeof intent.sessionId !== "string" || typeof intent.mailbox !== "string" ||
		(intent.previousReadMailbox !== undefined && typeof intent.previousReadMailbox !== "string")) {
		throw new Error(`Invalid kept read intent: ${file}`);
	}
	// A journal removal can roll back on power loss. An old intent must never
	// change the read state of a later dispatch or of a replacement instance.
	return intent.sessionId === meta.sessionId && intent.mailbox === recoveryMailbox(meta) ? intent as KeptReadIntent : undefined;
}

function readMeta(dir: string): DiskInstanceMeta | undefined {
	if (!statEntry(dir)?.isDirectory()) return undefined;
	let meta: unknown;
	try {
		meta = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8"));
	} catch (error) {
		if (errorCode(error) === "ENOENT" || error instanceof SyntaxError) return undefined;
		throw error;
	}
	if (!isValidMeta(meta) || canonicalId(meta.id) !== path.basename(dir)) return undefined;
	const intent = readKeptReadIntent(dir, meta);
	if (intent) {
		// Even a visible read record is provisional until the intent is removed.
		meta.unread = true;
		meta.readMailbox = intent.previousReadMailbox;
	}
	return { meta, pendingKeptRead: intent !== undefined };
}

function recoverAbortedRun(dir: string, meta: InstanceMeta, owned: boolean): void {
	if (meta.resultSuppressed) return;
	let record: Partial<InstanceMeta> | null;
	try {
		record = JSON.parse(fs.readFileSync(path.join(dir, ABORT_FILE), "utf8"));
	} catch (error) {
		if (errorCode(error) === "ENOENT") return;
		throw error;
	}
	if (record?.sessionId !== meta.sessionId || record.dispatchId !== meta.dispatchId ||
		record.runStartedAt !== meta.runStartedAt) return;

	// The intent was published before touching RPC. Even if final metadata never
	// landed, late child output is not a deliverable for this dispatch.
	meta.resultSuppressed = true;
	if (owned) {
		meta.status = "recovered";
		meta.unread = false;
		meta.lastError = "Run interrupted by an abort request before its final state could be saved.";
	}
}

function resultSuppressed(meta: InstanceMeta): boolean {
	return meta.resultSuppressed === true || meta.lastError === "Run aborted by the main agent; no result was produced.";
}

function readResult(dir: string, meta: InstanceMeta): string | undefined {
	if (resultSuppressed(meta)) return undefined;
	try {
		return fs.readFileSync(path.join(dir, RESULT_FILE), "utf8");
	} catch (error) {
		if (errorCode(error) !== "ENOENT") throw error;
	}
	if (!meta.hasStructuredOutput) return undefined;
	try {
		return JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, OUTPUT_FILE), "utf8")), null, 2);
	} catch (error) {
		if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
		return undefined;
	}
}

function syncOptionalKeepFile(file: string): boolean {
	const stat = statEntry(file);
	if (!stat) return false;
	if (!stat.isFile()) throw new Error(`Invalid subagent keep payload: ${file}`);
	syncFile(file);
	return true;
}

/** Flush payload bytes before the metadata barrier seals their names and the original directory. */
function syncKeepFiles(instance: Instance): boolean {
	const { dir, meta } = instance;
	if (!resultSuppressed(meta)) {
		const savedResult = syncOptionalKeepFile(path.join(dir, RESULT_FILE));
		if (meta.hasStructuredOutput) syncOptionalKeepFile(path.join(dir, OUTPUT_FILE));
		if (!savedResult && instance.finalOutput && readResult(dir, meta) !== instance.finalOutput) {
			throw new Error(`The recorded result for "${meta.id}" is missing.`);
		}
	}

	return syncKeptHistory(dir, meta.sessionId);
}

/** Never mkdir here: a late callback must not bring a deleted instance back. */
function writeAtomic(dir: string, file: string, text: string): void {
	const temporary = path.join(dir, `.${file}.${randomUUID()}.tmp`);
	const fd = fs.openSync(temporary, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, text, "utf8");
		} finally {
			fs.closeSync(fd);
		}
		fs.renameSync(temporary, path.join(dir, file));
	} finally {
		try { fs.unlinkSync(temporary); } catch { /* Never touch another writer's name. */ }
	}
}

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export class InstancePool {
	private readonly instances = new Map<string, Instance>();
	private readonly leases = new Map<Instance, InstanceLease>();
	/** These exact handles have finished all pre-release work in a closed pool. */
	private readonly preparedRetirements = new WeakSet<InstanceLease>();
	private readonly guardedClients = new Map<Instance, RpcSubprocess>();
	private readonly dropping = new Map<Instance, Promise<boolean>>();
	/** Recovery borrowing a live instance lease must fence that pool's drop and reaper. */
	private readonly recoveringDrops = new Map<string, Promise<void>>();
	private dropScanPending = false;
	private readonly dropStoppedClients = new WeakSet<RpcSubprocess>();
	/** A committed rename revokes writes even if removing the tombstone needs a retry. */
	private readonly deleting = new Map<Instance, Drop>();
	/** An uncertain native move must be reconciled even if the first proof read also failed. */
	private readonly uncertainMoves = new WeakMap<Instance, Drop>();
	/** Admission retired result delivery. Seal the interrupted run before another writer can supersede it. */
	private readonly pendingFailedDrops = new WeakMap<Instance, InstanceMeta>();
	private readonly pendingAborts = new WeakMap<Instance, PendingAbort>();
	/** The kept record may be visible, but no writer may supersede it until its barrier succeeds. */
	private readonly pendingKeeps = new WeakMap<Instance, PendingKeep>();
	/** Only another explicit check may commit a provisional read. */
	private readonly pendingKeptReads = new WeakSet<Instance>();
	private readonly listeners = new Set<() => void>();
	private closed = false;
	private finalizingExit = false;
	readonly sessionKey: string;

	constructor(sessionKey: string) {
		this.sessionKey = sessionKey;
	}

	directoryFor(id: string): string {
		return instanceDir(this.sessionKey, id);
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const listener of this.listeners) {
			try { listener(); } catch { /* A projection cannot undo committed storage changes. */ }
		}
	}

	get(id: string): Instance | undefined {
		const instance = this.instances.get(canonicalId(id));
		return instance?.meta.id === id ? instance : undefined;
	}

	list(): Instance[] {
		return [...this.instances.values()].sort((a, b) => a.meta.createdAt - b.meta.createdAt);
	}

	/** Only an independent cleanup lease delays a fresh election, not a foreign writer. */
	pendingLeaseCleanup(id: string, deadline: number, signal?: AbortSignal): Promise<void> | undefined {
		return pendingTemporaryLeaseCleanup(instanceLeaseDir(this.sessionKey, id), id, deadline, signal);
	}

	/** Claim ownership before creating a fresh directory; never adopt an existing one here. */
	add(instance: Instance): void {
		const { id } = instance.meta;
		if (this.closed || instance.client || instance.foreignOwner || !isValidMeta(instance.meta) ||
			this.directoryFor(id) !== instance.dir) {
			throw new Error(`Cannot register new subagent instance "${id}".`);
		}
		const key = canonicalId(id);
		const existing = this.instances.get(key);
		if (existing && (!existing.foreignOwner || statEntry(instance.dir))) {
			throw new Error(`A living subagent instance "${id}" already exists; pick a different name.`);
		}
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
		if (hasTemporaryLeaseCleanup(leaseDir)) {
			throw new Error(`Subagent "${id}" lease cleanup is still in progress. Retry the dispatch.`);
		}
		const claim = claimInstanceLease(leaseDir);
		if ("foreignOwner" in claim) throw new Error(this.foreignMessage(id, claim.foreignOwner));
		const { lease } = claim;
		let created = false;
		try {
			const parent = path.dirname(instance.dir);
			for (let attempt = 0; ; attempt++) {
				fs.mkdirSync(parent, { recursive: true });
				try {
					fs.mkdirSync(instance.dir);
					break;
				} catch (error) {
					// A sibling's last-instance cleanup may remove the empty parent first.
					if (errorCode(error) !== "ENOENT" || attempt === 2) throw error;
				}
			}
			created = true;
			lease.bindDirectory(instance.dir);
			instance.meta = this.persistMeta(instance, lease);
		} catch (error) {
			if (created) {
				try { fs.unlinkSync(path.join(instance.dir, "owner.lock")); } catch { /* May not have been bound. */ }
				try { fs.rmdirSync(instance.dir); } catch { /* Preserve unexpected data. */ }
			}
			releaseUnregisteredLease(this.sessionKey, leaseDir, lease);
			throw error;
		}
		this.leases.set(instance, lease);
		this.instances.set(key, instance);
		this.emit();
	}

	/** Only proven replacement/release is terminal. A temporarily unreadable lease grants no writes. */
	ownershipState(instance: Instance): "owned" | "lost" | "retry" {
		if (this.closed || instance.foreignOwner || this.get(instance.meta.id) !== instance ||
			!this.leases.has(instance) || this.deleting.has(instance)) return "lost";
		if (this.dropping.has(instance)) return "retry";
		try {
			// A protected unread mailbox is still owned and can be projected on reload.
			this.requireLease(instance, "check", false);
			return "owned";
		} catch (error) {
			return error instanceof LeaseLostError ? "lost" : "retry";
		}
	}

	/** An immediate yes/no permission check; use ownershipState for retryable delivery. */
	owns(instance: Instance): boolean {
		return !this.pendingKeptReads.has(instance) && this.ownershipState(instance) === "owned";
	}

	/** Guard an index-side synchronous write block (e.g. prompt creation or result reset). */
	assertOwned(instance: Instance): void {
		this.requireLease(instance);
	}

	/** Use before client.start() so another host can verify a writer after a crash. */
	attachClient(instance: Instance, client: RpcSubprocess): void {
		const lease = this.requireLease(instance);
		if (this.guardedClients.get(instance) === client) return;
		const previous = this.processFor(instance);
		if (previous && previous !== client && !previous.hasConfirmedExit()) {
			throw new Error(`Subagent "${instance.meta.id}" still has an unconfirmed prior process.`);
		}
		client.observeSpawn({
			beforeSpawn: (tree) => {
				this.assertOwned(instance);
				if (this.processFor(instance) !== client) throw new Error("Subagent RPC client was replaced before startup.");
				return lease.prepareWriter(tree);
			},
			afterSpawn: (pid) => lease.recordWriter(pid),
			spawnFailed: () => lease.recordWriterStopped(),
		});
		this.guardedClients.set(instance, client);
		instance.client = client;
	}

	/** Clear the writer journal only after the guarded client is confirmed stopped. */
	detachStoppedClient(instance: Instance, client: RpcSubprocess): void {
		const lease = this.requireLease(instance);
		if (this.processFor(instance) !== client || !client.hasConfirmedExit()) {
			throw new Error(`Subagent "${instance.meta.id}" has not confirmed that this process is stopped.`);
		}
		lease.recordWriterStopped();
		instance.client = undefined;
		this.guardedClients.delete(instance);
	}

	private processFor(instance: Instance): RpcSubprocess | undefined {
		const guarded = this.guardedClients.get(instance);
		if (guarded && instance.client && instance.client !== guarded) {
			throw new Error(`Subagent "${instance.meta.id}" changed processes outside pool ownership.`);
		}
		return guarded ?? instance.client;
	}

	private requireLease(instance: Instance, retry?: "keep" | "check", retryFailedDrop = true): InstanceLease {
		if (instance.foreignOwner) throw new Error(this.foreignMessage(instance.meta.id, instance.foreignOwner));
		const lease = this.leases.get(instance);
		if (this.closed || this.get(instance.meta.id) !== instance || !lease ||
			this.dropping.has(instance) || this.deleting.has(instance) || this.uncertainMoves.has(instance)) {
			throw new Error(`Subagent instance "${instance.meta.id}" is not writable in this pool.`);
		}
		if (retry !== "keep" && this.pendingKeeps.has(instance)) {
			throw new Error(`Keep for "${instance.meta.id}" is unresolved; retry subagent_decide (keep) first.`);
		}
		if (retry !== "check" && this.pendingKeptReads.has(instance)) {
			throw new Error(`Read for "${instance.meta.id}" is unresolved; retry subagent_check first.`);
		}
		lease.assertDirectory(instance.dir);
		if (!statEntry(instance.dir)?.isDirectory()) throw new Error(`Missing subagent instance directory: ${instance.dir}`);
		if (this.pendingFailedDrops.has(instance)) {
			if (!retryFailedDrop) throw new Error(`Failed drop for "${instance.meta.id}" is awaiting a terminal record.`);
			this.publishFailedDrop(instance, lease);
		}
		return lease;
	}

	private stampMeta(proposed: InstanceMeta): InstanceMeta {
		const meta: InstanceMeta = {
			...proposed,
			updatedAt: Math.max(Date.now(), proposed.createdAt, proposed.updatedAt),
			ownerPid: process.pid,
			ownerStartId: getSelfStartId(),
		};
		if (!isValidMeta(meta)) throw new Error(`Invalid metadata for subagent "${proposed.id}".`);
		return meta;
	}

	private persistMeta(instance: Instance, lease: InstanceLease, proposed = instance.meta): InstanceMeta {
		lease.assertDirectory(instance.dir);
		const meta = this.stampMeta(proposed);
		const text = `${JSON.stringify(meta, null, 2)}\n`;
		if (meta.status === "kept" || meta.resultSuppressed || instance.abortInitiated) {
			// Never weaken a kept record when updating its read state. Recovery of
			// an abort must also seal its terminal state before another dispatch.
			publishDurable(path.join(instance.dir, META_FILE), text);
		} else {
			writeAtomic(instance.dir, META_FILE, text);
		}
		return meta;
	}

	saveMeta(instance: Instance, proposed = instance.meta): void {
		this.assertAbortSettled(instance);
		instance.meta = this.persistMeta(instance, this.requireLease(instance), proposed);
		this.emit();
	}

	/** Pin the already saved context and commit a keep without an await under the lease. */
	keep(instance: Instance): boolean {
		const lease = this.requireLease(instance, "keep");
		this.assertAbortSettled(instance);
		if (instance.starting || instance.meta.status === "running") {
			throw new Error(`Subagent instance "${instance.meta.id}" is still running; wait for its completion notification or abort it first.`);
		}

		let pending = this.pendingKeeps.get(instance);
		try {
			if (!pending) {
				recoverDispatch(instance.dir, instance.meta);
				const hasHistory = syncKeepFiles(instance);
				const meta = instance.meta.status === "kept" ? instance.meta : this.stampMeta({ ...instance.meta, status: "kept" });
				pending = { meta, text: `${JSON.stringify(meta, null, 2)}\n`, hasHistory };
			}
			this.sealKeep(instance, lease, pending);
		} catch (error) {
			const unresolved = this.pendingKeeps.has(instance);
			if (unresolved) this.emit();
			throw new Error(unresolved
				? `Keep for "${instance.meta.id}" may have been published, but its storage barrier or receipt was not confirmed; retry keep. ${String(error)}`
				: `Keep for "${instance.meta.id}" failed before publication; its previous decision is unchanged. ${String(error)}`,
			{ cause: error });
		}
		this.emit();
		return pending.hasHistory;
	}

	private sealKeep(instance: Instance, lease: InstanceLease, pending: PendingKeep): void {
		lease.assertDirectory(instance.dir);
		publishDurable(path.join(instance.dir, META_FILE), pending.text, state => {
			this.pendingKeeps.set(instance, pending);
			// Reflect a proven rename in memory without treating it as an ACK.
			// If the target could not be read, retain the old view but fence it too.
			if (state === "published") instance.meta = pending.meta;
		});
		instance.meta = pending.meta;
		this.pendingKeeps.delete(instance);
	}

	markRead(instance: Instance): void {
		const lease = this.requireLease(instance, "check");
		const { meta } = instance;
		if (this.pendingAborts.has(instance) || instance.starting || meta.status === "running") return;
		const mailbox = recoveryMailbox(meta);
		if (!meta.unread && (meta.status !== "recovered" || meta.readMailbox === mailbox)) return;
		const next = { ...meta, unread: false, readMailbox: mailbox };
		if (meta.status === "kept") this.commitKeptRead(instance, lease, next, mailbox);
		else instance.meta = this.persistMeta(instance, lease, next);
		forgetRecoveryReminderProjection(this.sessionKey, meta.sessionId);
		this.emit();
	}

	private commitKeptRead(instance: Instance, lease: InstanceLease, next: InstanceMeta, mailbox: string): void {
		const file = path.join(instance.dir, KEPT_READ_FILE);
		const intent: KeptReadIntent = {
			version: 1, sessionId: instance.meta.sessionId, mailbox, previousReadMailbox: instance.meta.readMailbox,
		};
		try {
			// Seal the unread witness before attempting the metadata replacement. A
			// failed metadata barrier leaves this witness for the next lease owner;
			// retirement must not acknowledge a check that failed in the foreground.
			publishDurable(file, `${JSON.stringify(intent)}\n`, () => this.pendingKeptReads.add(instance));
			this.pendingKeptReads.add(instance);
			const committed = this.persistMeta(instance, lease, next);
			fs.unlinkSync(file);
			instance.meta = committed;
			this.pendingKeptReads.delete(instance);
		} catch (error) {
			throw new Error(`Could not mark "${instance.meta.id}" as read; retry subagent_check. ${String(error)}`, { cause: error });
		}
		// Unlink is the local commit point: metadata is already durable. Do not
		// report a failed check after it. A lost unlink may replay the unread mark;
		// a crash after commit can still interrupt delivery of the tool response.
		try { syncCacheDirectories(instance.dir); } catch { /* Conservative replay on power loss. */ }
	}

	assertAbortSettled(instance: Instance): void {
		if (this.pendingAborts.has(instance)) {
			throw new Error(`Abort for "${instance.meta.id}" is unresolved. Retry subagent_abort before continuing or keeping it.`);
		}
	}

	/** Reserve the dispatch even if publishing its intent temporarily fails. */
	beginAbort(instance: Instance): void {
		this.requireLease(instance);
		let pending = this.pendingAborts.get(instance);
		if (!pending) {
			const { sessionId, dispatchId, runStartedAt } = instance.meta;
			pending = { phase: "intent", text: JSON.stringify({ version: 2, sessionId, dispatchId, runStartedAt }), dispatchSynced: false };
			this.pendingAborts.set(instance, pending);
			instance.abortInitiated = true;
			// Wake delivery even if the intent write fails. The foreground abort may
			// need to join that promise while its unref'ed read retry is asleep.
			instance.delivery?.cancel.abort();
		}
		if (pending.phase !== "intent") throw new Error(`An abort for "${instance.meta.id}" is already in progress.`);
		// Pin the already committed dispatch metadata before making its abort
		// durable. The intent's directory barrier also seals the metadata name.
		if (!pending.dispatchSynced) {
			syncFile(path.join(instance.dir, META_FILE));
			pending.dispatchSynced = true;
		}
		publishDurable(path.join(instance.dir, ABORT_FILE), pending.text);
		// Cold recovery now suppresses any body already written for this dispatch.
		// Until the intent is durable, retirement needs the partial-write marker.
		const delivery = instance.delivery;
		if (delivery && delivery.dispatchId === instance.meta.dispatchId) delivery.textResult = undefined;
		// Retirement may receive stop confirmation while the foreground is still
		// awaiting the abort RPC. Bind that confirmation to this exact dispatch.
		this.pendingAborts.set(instance, {
			phase: "running", client: this.processFor(instance), mailbox: recoveryMailbox(instance.meta),
		});
	}

	/** Preserve the exact writer across failed force attempts; the durable intent already suppresses late output. */
	deferAbortStop(instance: Instance, client: RpcSubprocess, lastError: string): void {
		if (!this.abortInFlight(instance)) throw new Error("No active subagent abort awaiting a stop.");
		this.pendingAborts.set(instance, { phase: "stop", client, mailbox: recoveryMailbox(instance.meta) });
		instance.finalOutput = "";
		const meta = { ...instance.meta, status: "recovered" as const, lastError, unread: false, resultSuppressed: true as const };
		instance.meta = this.persistMeta(instance, this.requireLease(instance), meta);
		this.emit();
	}

	saveAbortedRun(
		instance: Instance,
		status: "awaiting_decision" | "recovered",
		lastError: string,
		stoppedClient?: RpcSubprocess,
	): void {
		const pending = this.pendingAborts.get(instance);
		if (pending?.phase !== "running" && pending?.phase !== "stop") throw new Error("No active subagent abort to finalize.");
		if (pending.phase === "stop" && pending.mailbox !== recoveryMailbox(instance.meta)) throw new Error("Abort dispatch was replaced.");
		this.stageFinalAbort(instance, status, lastError, stoppedClient);
		try { this.retryAbortedRun(instance); }
		catch (error) {
			this.emit();
			throw error;
		}
	}

	/** Freeze the dispatch and its end time once; journal, metadata and release may fail independently. */
	private stageFinalAbort(
		instance: Instance, status: "awaiting_decision" | "recovered", lastError: string, stoppedClient?: RpcSubprocess,
	): Extract<PendingAbort, { phase: "final" }> {
		const meta = this.stampMeta({
			...this.metaWithRunTiming(instance), status, lastError,
			unread: false, resultSuppressed: true, abortConfirmed: true,
		});
		finishRunTiming(meta);
		const final = { phase: "final" as const, stoppedClient, meta };
		this.pendingAborts.set(instance, final);
		// The abort can outlive a failed drop reply, but may not project a new
		// mailbox state while the drop's live name is still unproven.
		if (!this.uncertainMoves.has(instance)) {
			instance.meta = meta;
			instance.finalOutput = "";
		}
		return final;
	}

	private publishFinalAbort(instance: Instance, lease: InstanceLease, meta: InstanceMeta): void {
		lease.assertDirectory(instance.dir);
		publishDurable(path.join(instance.dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
		// Keep the dispatch-scoped intent as a fence. A new dispatch gets a fresh ID.
	}

	finishAbortedStartup(instance: Instance, client: RpcSubprocess): void {
		// Startup never committed a new run, so do not alter the previous mailbox.
		this.pendingAborts.set(instance, { phase: "startup", client, stopped: false });
		this.retryAbortedRun(instance);
	}

	retryAbortedRun(instance: Instance): boolean {
		const pending = this.pendingAborts.get(instance);
		if (!pending) return instance.meta.abortConfirmed === true && !instance.starting;
		if (pending.phase === "intent" || pending.phase === "running") return false;
		const lease = this.requireLease(instance);
		if (pending.phase === "stop") {
			if (pending.mailbox !== recoveryMailbox(instance.meta)) throw new Error("Abort dispatch was replaced.");
			const client = pending.client;
			const attached = this.processFor(instance);
			if (attached && attached !== client) throw new Error("Cannot retry abort on a different writer.");
			if (!client.hasConfirmedExit()) {
				const error = client.killSync();
				if (error) throw error;
				if (!client.hasConfirmedExit()) throw new Error("Subagent writer stop is still unconfirmed.");
			}
			// From this point only writer-journal and terminal metadata writes may need a retry.
			this.saveAbortedRun(instance, "recovered", "Run interrupted; its process was confirmed stopped.", attached);
			return true;
		}
		if (pending.phase === "startup") {
			if (!pending.stopped) {
				const error = pending.client.killSync();
				if (error) throw error;
				pending.stopped = true;
			}
			this.detachStoppedClient(instance, pending.client);
		} else {
			if (pending.stoppedClient) {
				this.detachStoppedClient(instance, pending.stoppedClient);
				pending.stoppedClient = undefined;
			}
			this.publishFinalAbort(instance, lease, pending.meta);
			instance.meta = pending.meta;
			instance.finalOutput = "";
		}
		this.pendingAborts.delete(instance);
		this.emit();
		return true;
	}

	/** Expose the observed end without marking a still-pending mailbox deliverable. */
	metaWithRunTiming(instance: Instance): InstanceMeta {
		const { meta, delivery } = instance;
		if (delivery?.promptEndedAt === undefined || delivery.dispatchId !== meta.dispatchId) return meta;
		const timed = { ...meta };
		finishRunTiming(timed, delivery.promptEndedAt);
		return timed;
	}

	/** Publish a staged dispatch at its metadata commit point. */
	commitDispatchMeta(instance: Instance, next: InstanceMeta): void {
		this.assertAbortSettled(instance);
		instance.meta = this.persistMeta(instance, this.requireLease(instance), next);
		instance.delivery = undefined;
		instance.displayItems = [];
		instance.usage = emptyUsage();
		instance.finalOutput = "";
		this.emit();
	}

	/** Make a result visible to check/keep only after its terminal metadata has been written. */
	finishDelivery(instance: Instance, meta: InstanceMeta, result?: ResultBody): void {
		this.assertAbortSettled(instance);
		this.persistDelivery(instance, this.requireLease(instance), meta, result);
		this.emit();
	}

	private persistDelivery(instance: Instance, lease: InstanceLease, meta: InstanceMeta, result?: ResultBody): void {
		if (result && !result.written) {
			lease.assertDirectory(instance.dir);
			writeAtomic(instance.dir, RESULT_FILE, result.output);
			result.written = true;
		}
		instance.meta = this.persistMeta(instance, lease, meta);
		instance.finalOutput = result?.output ?? "";
		const delivery = instance.delivery;
		if (delivery && delivery.textResult === result) delivery.textResult = undefined;
	}

	private stagedText(instance: Instance, client: RpcSubprocess | undefined): StagedTextResult | undefined {
		const { delivery, meta } = instance;
		if (!client || client !== instance.client || !delivery || delivery.textResult?.client !== client ||
			delivery.dispatchId !== meta.dispatchId || meta.status !== "running") return undefined;
		return delivery.textResult;
	}

	private discardStagedText(instance: Instance, lease: InstanceLease): void {
		const delivery = instance.delivery;
		const result = this.stagedText(instance, this.processFor(instance));
		if (!delivery || !result) return;
		if (result.written) {
			// Recovery can read result.md under running metadata. Revoke a partial
			// publication too, not just its in-memory copy, before leaving it behind.
			lease.assertDirectory(instance.dir);
			try { fs.unlinkSync(path.join(instance.dir, RESULT_FILE)); }
			catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
		}
		delivery.textResult = undefined;
	}

	private finishRetiredText(instance: Instance, lease: InstanceLease, client?: RpcSubprocess): void {
		if (this.deleting.has(instance) || this.uncertainMoves.has(instance) || this.pendingFailedDrops.has(instance)) return;
		const result = this.stagedText(instance, client);
		if (!result) return;
		if (instance.abortInitiated || this.pendingAborts.has(instance) || resultSuppressed(instance.meta)) {
			this.discardStagedText(instance, lease);
			return;
		}
		const meta: InstanceMeta = {
			...this.metaWithRunTiming(instance), status: "awaiting_decision", unread: true, lastError: undefined,
		};
		finishRunTiming(meta);
		this.persistDelivery(instance, lease, meta, result);
	}

	private commitDropMove(instance: Instance, drop: Drop): void {
		this.deleting.set(instance, drop);
		// The entire mailbox moved. No terminal record may be published at the old name.
		this.pendingAborts.delete(instance);
		this.pendingFailedDrops.delete(instance);
	}

	private resolveUncertainMove(instance: Instance, lease: InstanceLease): void {
		const drop = this.uncertainMoves.get(instance);
		if (!drop) return;
		lease.assertHeld();
		const leaseDir = instanceLeaseDir(this.sessionKey, instance.meta.id);
		if (resolveDropMove(instance.dir, drop, leaseDir) === "retired") this.commitDropMove(instance, drop);
		this.uncertainMoves.delete(instance);
	}

	private stageFailedDrop(instance: Instance, error: unknown): void {
		instance.starting = false;
		// Preserve the first failed interruption across later attempts. An abort
		// that already owns this dispatch remains responsible for its terminal state.
		if (instance.meta.status !== "running" || this.pendingAborts.has(instance) ||
			this.deleting.has(instance) || this.pendingFailedDrops.has(instance)) return;
		const meta = this.stampMeta({
			...this.metaWithRunTiming(instance),
			status: "recovered",
			lastError: `Could not drop instance: ${String(error)}`,
			unread: false,
			resultSuppressed: true,
		});
		finishRunTiming(meta);
		this.pendingFailedDrops.set(instance, meta);
	}

	private publishFailedDrop(instance: Instance, lease: InstanceLease): void {
		const meta = this.pendingFailedDrops.get(instance);
		if (!meta) return;
		lease.assertDirectory(instance.dir);
		publishDurable(path.join(instance.dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
		instance.meta = meta;
		instance.finalOutput = "";
		this.pendingFailedDrops.delete(instance);
		// The retry can be part of a synchronous lease check. Notify listeners
		// after the current writer has finished using that authorization.
		queueMicrotask(() => this.emit());
	}

	/** Purely local permission to manage a client; never authorizes filesystem writes. */
	managesClient(instance: Instance): boolean {
		return !this.closed && this.get(instance.meta.id) === instance && !instance.foreignOwner &&
			!this.dropping.has(instance) && !this.deleting.has(instance) && !this.uncertainMoves.has(instance);
	}

	/** Only the caller winning admission may invalidate a running dispatch. Joined or
	 * rejected drops do not own the generation and must not cancel result delivery. */
	async drop(id: string, onAdmitted?: () => void): Promise<boolean> {
		let instance = this.get(id);
		if (instance?.foreignOwner) instance = this.recheckForeign(instance);
		if (!instance) return false;
		const existing = this.dropping.get(instance);
		if (existing) return existing;
		if (this.closed) return false;
		const retrying = this.deleting.has(instance) || this.uncertainMoves.has(instance) || this.pendingFailedDrops.has(instance);
		const lease = retrying ? this.leases.get(instance) : this.requireLease(instance);
		if (!lease) return false;
		// A retry need not write a terminal record just to delete the mailbox and
		// may already have moved it. Verify the key now, then reconcile under the barrier.
		if (retrying) lease.assertHeld();
		else this.discardStagedText(instance, lease);
		onAdmitted?.();
		const target = instance;
		const pending = Promise.resolve().then(() => this.dropOwned(target, lease));
		this.dropping.set(target, pending);
		try {
			return await pending;
		} finally {
			this.dropping.delete(target);
		}
	}

	/** Check the local transition separately from filesystem IO, which may be retryable. */
	abortInFlight(instance: Instance): boolean {
		return !this.closed && this.get(instance.meta.id) === instance && !this.deleting.has(instance) &&
			this.pendingAborts.get(instance)?.phase === "running";
	}

	/** An in-flight drop temporarily revokes writes, not the abort's identity. */
	async waitForDrop(instance: Instance): Promise<void> {
		for (;;) {
			const pending = this.dropping.get(instance);
			if (!pending) return;
			try { await pending; } catch { /* The drop caller reports its own failure. */ }
		}
	}

	/** A retired pool must not release a lease while a drop barrier is pending. */
	private dropStorageInFlight(instance: Instance): boolean {
		return this.dropping.has(instance) || this.recoveringDrops.has(canonicalId(instance.meta.id));
	}

	private async dropOwned(instance: Instance, lease: InstanceLease): Promise<boolean> {
		const storage = new DropStorage();
		try {
			const recovery = this.recoveringDrops.get(canonicalId(instance.meta.id));
			if (recovery) await recovery;
			if (!this.closed) {
				this.resolveUncertainMove(instance, lease);
				if (await this.dropWithStorage(instance, lease, storage)) return true;
			}
			throw new Error("Drop interrupted by session replacement.");
		} catch (error) {
			this.stageFailedDrop(instance, error);
			if (!this.closed && !this.uncertainMoves.has(instance)) {
				try { this.publishFailedDrop(instance, lease); }
				catch (saveError) {
					throw new AggregateError([error, saveError], `Drop failed and its state could not be saved: ${String(error)}`);
				}
			}
			throw error;
		} finally { await storage.close(); }
	}

	private async dropWithStorage(instance: Instance, lease: InstanceLease, storage: DropStorage): Promise<boolean> {
		const { id } = instance.meta;
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
		let drop = this.deleting.get(instance);
		if (!drop) {
			const client = this.processFor(instance);
			// Stop even an unlaunched client. A writer-journal failure must not
			// repeat a stop this drop already confirmed.
			if (client && !this.dropStoppedClients.has(client)) {
				await client.stopAndConfirm();
				this.dropStoppedClients.add(client);
			}
			if (this.closed || this.get(id) !== instance) return false;
			if (this.processFor(instance) !== client) throw new Error(`Subagent "${id}" changed processes while being dropped.`);
			lease.assertDirectory(instance.dir);
			if (client) {
				lease.recordWriterStopped();
				const abort = this.pendingAborts.get(instance);
				if (abort?.phase === "final" && abort.stoppedClient === client) abort.stoppedClient = undefined;
				if (abort?.phase === "startup" && abort.client === client) this.pendingAborts.delete(instance);
			}
			instance.client = undefined;
			this.guardedClients.delete(instance);

			drop = await prepareDrop(instance.dir, leaseDir, storage);
			if (this.closed || this.get(id) !== instance) return false;
			lease.assertDirectory(instance.dir);
			try { retireDrop(instance.dir, drop, leaseDir); }
			catch (error) {
				// A failed helper reply may follow the rename. Retain its witness
				// across further I/O errors rather than guessing which name survived.
				this.uncertainMoves.set(instance, drop);
				try { this.resolveUncertainMove(instance, lease); }
				catch { /* Keep both the witness and the original native error. */ }
				throw error;
			}
			this.commitDropMove(instance, drop);
		}
		lease.assertHeld();
		await finishDrop(instance.dir, drop, leaseDir, storage);
		await storage.close();
		this.release(instance, lease, true);
		this.instances.delete(canonicalId(id));
		this.removeEmptySessionDir(path.dirname(instance.dir));
		this.emit();
		return true;
	}

	private async recoverRetiredDrop(group: DropRecovery): Promise<void> {
		const { key } = group;
		const existing = this.instances.get(key);
		if (this.closed || this.recoveringDrops.has(key) || (existing && this.dropping.has(existing))) return;
		const borrowed = existing && this.leases.get(existing);
		if (existing && borrowed) {
			// The generic cleaner may consume the only matching proof. First bind
			// its meaning to the pool's exact incarnation, or leave the group untouched.
			this.resolveUncertainMove(existing, borrowed);
			if (this.deleting.has(existing)) {
				await this.drop(existing.meta.id);
				return;
			}
			this.publishFailedDrop(existing, borrowed);
		}
		const leaseDir = instanceLeaseDir(this.sessionKey, key);
		const dir = this.directoryFor(key);
		const work = async (lease: InstanceLease) => {
			const storage = new DropStorage();
			try {
				for (const drop of group.retired) {
					try {
						lease.assertHeld();
						await finishDrop(dir, drop, leaseDir, storage);
					} catch { /* Leave unproven or incomplete drops untouched. */ }
				}
				for (const nonce of group.drained) {
					try {
						lease.assertHeld();
						await reapOrphanDrop(dir, nonce, leaseDir, storage);
					} catch { /* Retry only under a lease on the next scan. */ }
				}
				this.removeEmptySessionDir(path.dirname(dir));
			} finally { await storage.close(); }
		};
		if (!group.retired.length && !group.drained.length) return;
		if (!borrowed) return cleanWithTemporaryDropLease(this.sessionKey, leaseDir, work);
		const pending = Promise.resolve().then(() => work(borrowed)).catch(() => { /* Recovery is best effort. */ });
		this.recoveringDrops.set(key, pending);
		try { await pending; }
		finally { this.recoveringDrops.delete(key); }
	}

	private scheduleDropScan(parent: string): void {
		if (this.dropScanPending) return;
		this.dropScanPending = true;
		setImmediate(() => void this.scanDrops(parent)).unref();
	}

	private async scanDrops(parent: string): Promise<void> {
		try {
			if (this.closed) return;
			const leaseParent = path.dirname(instanceLeaseDir(this.sessionKey, "_"));
			const scanned = new Set<string>();
			const recover = async (group: DropRecovery) => {
				try { await this.recoverRetiredDrop(group); } catch { /* Retry this key on another scan. */ }
			};
			for await (const group of discoverDrops(parent, leaseParent, () => !this.closed)) {
				scanned.add(group.key);
				await recover(group);
			}
			// A move that stayed live has no tombstone to discover. A finished
			// tombstone can also disappear before its lease release is acknowledged.
			for (const [key, instance] of this.instances) {
				if (!scanned.has(key) && (this.uncertainMoves.has(instance) || this.deleting.has(instance))) {
					await recover({ key, retired: [], drained: [] });
				}
			}
		} catch { /* Discovery is best effort. */ }
		finally { this.dropScanPending = false; }
	}

	private removeEmptySessionDir(parent: string): void {
		// Atomic empty-only cleanup; concurrent sibling creation is harmless.
		try { fs.rmdirSync(parent); } catch { /* Best effort. */ }
	}

	async sweepUndecided(): Promise<string[]> {
		const dropped: string[] = [];
		for (const instance of this.list()) {
			// An unresolved abort or possibly published keep is not a decision to drop.
			if (instance.foreignOwner || this.pendingAborts.has(instance) || this.pendingKeeps.has(instance) ||
				instance.meta.status !== "awaiting_decision" || instance.meta.unread) {
				continue;
			}
			if (this.get(instance.meta.id) !== instance) continue;
			try {
				if (await this.drop(instance.meta.id)) dropped.push(instance.meta.id);
			} catch { /* Best-effort sweep; an unconfirmed stop is not a deletion. */ }
		}
		return dropped;
	}

	private release(instance: Instance, lease: InstanceLease, dropCompleted = false): void {
		// A reaper must not publish release across an await while the storage
		// transaction still depends on this lease, even if the writer stopped.
		if (!dropCompleted && this.dropStorageInFlight(instance)) throw new Error("Subagent drop still holds its lease.");
		lease.release();
		this.leases.delete(instance);
		this.guardedClients.delete(instance);
		// Only a dropped incarnation loses its projection on lease release.
		// Ordinary retirement can hand the same unread mailbox to a new pool.
		if (this.deleting.delete(instance)) forgetRecoveryReminderProjection(this.sessionKey, instance.meta.sessionId);
	}

	/** Revoke foreground writes and native launch permission before returning. */
	retire(): void {
		if (this.closed) return;
		this.closed = true;
		this.instances.clear();
		for (const instance of this.leases.keys()) {
			instance.delivery?.cancel.abort();
			const client = this.guardedClients.get(instance) ?? instance.client;
			client?.revokeStartup();
		}
		if (this.leases.size) enqueueRetiredPool(this);
	}

	private finishRetiredLease(instance: Instance, lease: InstanceLease, client?: RpcSubprocess): boolean {
		if (!this.preparedRetirements.has(lease)) {
			this.prepareRetiredLease(instance, lease, client);
			// Set only after the writer journal and all required mailbox barriers
			// succeeded. A failed release can now retry without touching the instance directory.
			this.preparedRetirements.add(lease);
		}
		const notify = !this.deleting.has(instance);
		this.release(instance, lease);
		return notify;
	}

	private prepareRetiredLease(instance: Instance, lease: InstanceLease, client?: RpcSubprocess): void {
		this.resolveUncertainMove(instance, lease);
		if (this.deleting.has(instance)) {
			// The client stopped before the move. A new pool can finish the proven
			// tombstone; neither timing nor an abort may recreate the old mailbox.
			return;
		}
		// Commit before detaching the writer: on a write failure the next
		// retirement attempt still has the body and its original client identity.
		this.finishRetiredText(instance, lease, client);
		let pending = this.pendingAborts.get(instance);
		if (pending?.phase === "stop" || (pending?.phase === "running" && pending.client)) {
			// Retirement can be the first path to prove the original writer stopped.
			// A suppressed result, a different dispatch or a different client is not evidence.
			if (pending.mailbox !== recoveryMailbox(instance.meta) || (client && client !== pending.client) ||
				!pending.client?.hasConfirmedExit()) throw new Error("Cannot confirm the retired abort's writer.");
			pending = this.stageFinalAbort(instance, "recovered", "Run interrupted; its process was confirmed stopped.", client);
		}
		if (client) {
			lease.recordWriterStopped();
			instance.client = undefined;
			this.guardedClients.delete(instance);
			if (pending?.phase === "final") pending.stoppedClient = undefined;
		}
		if (pending?.phase === "final") {
			// Unlike optional timing below, a failed abort barrier must retain the lease.
			this.publishFinalAbort(instance, lease, pending.meta);
			instance.meta = pending.meta;
			instance.finalOutput = "";
			this.pendingAborts.delete(instance);
		} else if (this.pendingFailedDrops.has(instance)) {
			// Handoff must retain the failure and its original timing, not an estimate.
			this.publishFailedDrop(instance, lease);
		} else if (instance.meta.status === "running" && instance.meta.runStartedAt !== undefined) {
			const meta = { ...this.metaWithRunTiming(instance) };
			if (meta.runEndedAt !== undefined) {
				// An observed prompt end is part of this dispatch's result. Preserve
				// it across a failed handoff write instead of losing it on release.
				instance.meta = this.persistMeta(instance, lease, meta);
			} else {
				// A run interrupted without an observed end has only an estimate.
				try {
					finishRunTiming(meta);
					instance.meta = this.persistMeta(instance, lease, meta);
				} catch { /* An optional estimate must not prevent release. */ }
			}
		}
		const keep = this.pendingKeeps.get(instance);
		// Seal the same transaction before a replacement pool may acquire this lease.
		// On failure the reaper retries; it must not hand off an unconfirmed keep.
		if (keep) this.sealKeep(instance, lease, keep);
	}

	/** The retirement queue serializes attempts. Failed stops and journal writes
	 * leave the original lease and client available for the next attempt. */
	async reapInBackground(): Promise<boolean> {
		for (const [instance, lease] of this.leases) {
			if (this.finalizingExit) return false;
			if (this.dropStorageInFlight(instance)) continue;
			try {
				const client = this.guardedClients.get(instance) ?? instance.client;
				await client?.stopAndConfirm();
				if (this.finalizingExit) return false;
				if (this.dropStorageInFlight(instance) || this.leases.get(instance) !== lease) continue;
				if (this.finishRetiredLease(instance, lease, client)) reportRetiredLeaseRelease(this.sessionKey, instance.meta);
			} catch { /* Do not publish a stopped writer on an unconfirmed exit. */ }
		}
		return !this.leases.size;
	}

	/** Take over unfinished asynchronous stops only for actual process exit. */
	reapBeforeExit(): void {
		this.finalizingExit = true;
		for (const [instance, lease] of this.leases) {
			if (this.dropStorageInFlight(instance)) continue;
			try {
				const client = this.guardedClients.get(instance) ?? instance.client;
				if (!client?.killSync()) {
					this.finishRetiredLease(instance, lease, client);
				} else {
					// Exit destroys the in-memory body even if force-stop failed. Save it
					// under the original lease, but never clear or release that writer.
					this.finishRetiredText(instance, lease, client);
				}
			} catch { /* Disk recovery keeps unconfirmed leases read-only. */ }
		}
	}

	/** Refresh a read-only view and try takeover. Never retarget an old view to a new child session. */
	recheckForeign(instance: Instance): Instance | undefined {
		if (this.closed || this.get(instance.meta.id) !== instance) return undefined;
		if (!instance.foreignOwner) return instance;
		const meta = readMeta(instance.dir)?.meta;
		const refreshed = meta && this.sameInstance(instance.meta, meta) ? this.load(instance.dir, meta, instance) : undefined;
		if (!refreshed) this.instances.delete(canonicalId(instance.meta.id));
		this.emit();
		return refreshed;
	}

	/** A retired writer releases one exact incarnation, not the whole directory tree. */
	recoverReleasedInstance(release: ReleasedRetiredLease): ReleasedInstanceRecovery {
		if (this.closed || release.sessionKey !== this.sessionKey) return { state: "done" };
		const { instanceId: id, childSessionId, mailbox } = release;
		const matches = (meta: InstanceMeta) => meta.id === id && meta.sessionId === childSessionId;
		const result = (instance: Instance): ReleasedInstanceRecovery => {
			const { meta } = instance;
			const currentMailbox = recoveryMailbox(meta);
			if ((mailbox !== undefined && currentMailbox !== mailbox) || !meta.unread || meta.readMailbox === currentMailbox) {
				return { state: "done" };
			}
			const ownership = this.ownershipState(instance);
			if (ownership === "retry") return { state: "retry" };
			return ownership === "owned" ? { state: "owned", instance } : { state: "done" };
		};
		const existing = this.instances.get(canonicalId(id));
		if (existing && !matches(existing.meta)) return { state: "done" };
		// A check/list may have acquired the lease before this notification.
		if (existing && !existing.foreignOwner) return result(existing);
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
		try {
			const dir = this.directoryFor(id);
			const meta = readMeta(dir)?.meta;
			if (!meta || !matches(meta) || (mailbox !== undefined && recoveryMailbox(meta) !== mailbox)) {
				return { state: "done" };
			}
			if (meta.readMailbox === recoveryMailbox(meta) || (!meta.unread && meta.status !== "running")) {
				return { state: "done" };
			}
			// A local cleanup is not a competing writer. Keep the exact handoff
			// pending until its independent lease (possibly from another pool) releases.
			if (deferDropHandoff(leaseDir)) return { state: "retry" };
			const instance = this.load(dir, meta, existing);
			if (!instance) return { state: "done" };
			this.emit();
			return result(instance);
		} catch {
			// A failed load can itself leave a temporary release pending.
			deferDropHandoff(leaseDir);
			return { state: "retry" };
		}
	}

	/** Explicit lists discover external creations/replacements. Passive UI lists remain in-memory. */
	rescanFromDisk(): Instance[] {
		this.recoverFromDisk();
		return this.list();
	}

	recoverFromDisk(): Instance[] {
		if (this.closed) return [];
		let entries: fs.Dirent[];
		const parent = mainSessionDir(this.sessionKey);
		try {
			entries = fs.readdirSync(parent, { withFileTypes: true });
		} catch (error) {
			if (errorCode(error) !== "ENOENT") return [];
			entries = [];
		}

		const recovered: Instance[] = [];
		const seen = new Set<string>();
		let changed = false;
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			if (!SAFE_ID.test(entry.name)) continue;
			seen.add(entry.name);
			const existing = this.instances.get(entry.name);
			if (existing && !existing.foreignOwner) continue;
			try {
				const dir = path.join(parent, entry.name);
				const meta = readMeta(dir)?.meta;
				const same = meta && existing && this.sameInstance(existing.meta, meta);
				if (existing && !same) {
					// An outstanding reference must never be repurposed for a new session.
					this.instances.delete(entry.name);
					changed = true;
				}
				const instance = meta ? this.load(dir, meta, same ? existing : undefined) : undefined;
				if (instance) recovered.push(instance);
				else if (same) {
					this.instances.delete(entry.name);
					changed = true;
				}
			} catch { /* Corrupt or inaccessible entry: leave it untouched. */ }
		}
		for (const [key, instance] of this.instances) {
			if (instance.foreignOwner && !seen.has(key)) {
				this.instances.delete(key);
				changed = true;
			}
		}
		for (const [instance, lease] of this.leases) {
			if (!this.pendingFailedDrops.has(instance) || this.dropStorageInFlight(instance) || this.uncertainMoves.has(instance)) continue;
			try { this.publishFailedDrop(instance, lease); } catch { /* Keep the last committed view until the retry succeeds. */ }
		}
		this.scheduleDropScan(parent);
		if (changed || recovered.length) this.emit();
		return recovered;
	}

	private sameInstance(a: InstanceMeta, b: InstanceMeta): boolean {
		return a.id === b.id && a.sessionId === b.sessionId;
	}

	private load(dir: string, snapshot: InstanceMeta, existing?: Instance): Instance | undefined {
		const leaseDir = instanceLeaseDir(this.sessionKey, snapshot.id);
		// Keep existing sessions visible without electing across a pending local release.
		const claim = hasTemporaryLeaseCleanup(leaseDir)
			? { foreignOwner: { pid: process.pid, host: hostname() } }
			: claimInstanceLease(leaseDir);
		const instance: Instance = existing ?? {
			meta: snapshot,
			dir,
			displayItems: [],
			usage: emptyUsage(),
			finalOutput: "",
		};
		if ("foreignOwner" in claim) {
			const meta = readMeta(dir)?.meta;
			if (!meta || !this.sameInstance(meta, snapshot)) return undefined;
			recoverAbortedRun(dir, meta, false);
			const result = readResult(dir, meta);
			instance.meta = meta;
			instance.foreignOwner = claim.foreignOwner;
			instance.finalOutput = result ?? "";
		} else {
			const { lease } = claim;
			let loaded = false;
			try {
				// The observed owner may have updated or deleted this incarnation before releasing.
				const saved = readMeta(dir);
				if (!saved || !this.sameInstance(saved.meta, snapshot)) return undefined;
				const { meta } = saved;
				lease.bindDirectory(dir);
				recoverDispatch(dir, meta);
				recoverAbortedRun(dir, meta, true);
				const result = readResult(dir, meta);
				if (meta.status === "running") {
					meta.status = result === undefined ? "recovered" : "awaiting_decision";
					if (result !== undefined) {
						meta.unread = true;
						meta.lastError = undefined;
					}
				} else if (meta.status === "awaiting_decision" && result === undefined && !meta.lastError) {
					meta.status = "recovered";
				}
				// Leave a kept record exactly as published. The lease is authoritative;
				// refreshing its informational owner here would only replace the record.
				instance.meta = meta.status === "kept" ? meta : this.persistMeta(instance, lease, meta);
				instance.finalOutput = result ?? "";
				instance.foreignOwner = undefined;
				if (saved.pendingKeptRead) this.pendingKeptReads.add(instance);
				this.leases.set(instance, lease);
				loaded = true;
			} finally {
				if (!loaded) releaseUnregisteredLease(this.sessionKey, leaseDir, lease);
			}
		}
		this.instances.set(canonicalId(snapshot.id), instance);
		return instance;
	}

	foreignMessage(id: string, owner: ForeignOwner): string {
		if (!owner.unconfirmedReap) {
			return `Subagent instance "${id}" is read-only: the lease belongs to PID ${owner.pid} on ${owner.host}.`;
		}
		let writer = owner.writerPid === undefined ? "the RPC writer (PID unknown)" : `RPC writer PID ${owner.writerPid}`;
		if (owner.writerKind === "windows-job" || owner.writerKind === "posix-supervisor") {
			const supervisor = owner.writerPid === undefined ? "supervisor PID unknown" : `supervisor PID ${owner.writerPid}`;
			writer = owner.writerKind === "windows-job"
				? `the Windows RPC writer job (${supervisor})`
				: `the POSIX RPC writer tree (${supervisor})`;
		}
		return `Subagent instance "${id}" is read-only: ${writer} from previous owner PID ${owner.pid} was not confirmed stopped.`;
	}
}
