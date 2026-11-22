import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { RpcSubprocess } from "./client.ts";
import { enqueueRetiredPool, reportRetiredLeaseRelease } from "./retired-pools.ts";
import { recoverDispatch } from "./dispatch.ts";
import { publishDurable, syncFile } from "./durable-storage.ts";
import { finishDrop, prepareDrop, retiredDrop, retireDrop } from "./drop-storage.ts";
import { claimInstanceLease, type ForeignOwner, type InstanceLease } from "./lease.ts";
import { canonicalId, instanceDir, instanceLeaseDir, mainSessionDir } from "./paths.ts";
import { getSelfStartId } from "./process-reaper.ts";
import type { DisplayItem, UsageStats } from "./render.ts";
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
	lastError?: string;
	/** Warm continuations honor the spawn-time contract, not edited agent definitions. */
	hasStructuredOutput?: boolean;
	/** Identifies the dispatch that committed, even when wall-clock timestamps coincide. */
	dispatchId?: string;
	/** An aborted run has no deliverable, even if a late child wrote output.json. */
	resultSuppressed?: true;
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
}

const META_FILE = "meta.json";
const RESULT_FILE = "result.md";
const OUTPUT_FILE = "output.json";
const ABORT_FILE = ".abort.json";
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

type PendingAbort =
	| { phase: "intent"; text: string; dispatchSynced: boolean }
	| { phase: "running" }
	| { phase: "startup"; client: RpcSubprocess; stopped: boolean }
	| { phase: "final"; stoppedClient?: RpcSubprocess; meta: InstanceMeta };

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
		(r.lastError === undefined || typeof r.lastError === "string") &&
		(r.hasStructuredOutput === undefined || typeof r.hasStructuredOutput === "boolean") &&
		(r.dispatchId === undefined || (typeof r.dispatchId === "string" && /^[a-f0-9-]{36}$/.test(r.dispatchId))) &&
		(r.resultSuppressed === undefined || r.resultSuppressed === true)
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

function readMeta(dir: string): InstanceMeta | undefined {
	if (!statEntry(dir)?.isDirectory()) return undefined;
	try {
		const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, META_FILE), "utf8"));
		if (isValidMeta(raw) && canonicalId(raw.id) === path.basename(dir)) return raw;
	} catch (error) {
		if (errorCode(error) !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
	}
	return undefined;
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

function readResult(dir: string, meta: InstanceMeta): string | undefined {
	if (meta.resultSuppressed || meta.lastError === "Run aborted by the main agent; no result was produced.") return undefined;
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
	private readonly guardedClients = new Map<Instance, RpcSubprocess>();
	private readonly dropping = new Map<Instance, Promise<boolean>>();
	private readonly dropStoppedClients = new WeakSet<RpcSubprocess>();
	/** A committed rename revokes writes even if removing the tombstone needs a retry. */
	private readonly deleting = new Map<Instance, ReturnType<typeof prepareDrop>>();
	private readonly pendingAborts = new WeakMap<Instance, PendingAbort>();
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

	/** Claim ownership before creating a fresh directory; never adopt an existing one here. */
	add(instance: Instance): void {
		const { id } = instance.meta;
		if (this.closed || instance.client || instance.foreignOwner || !isValidMeta(instance.meta) ||
			this.directoryFor(id) !== instance.dir || this.instances.has(canonicalId(id))) {
			throw new Error(`Cannot register new subagent instance "${id}".`);
		}
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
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
			lease.release();
			throw error;
		}
		this.leases.set(instance, lease);
		this.instances.set(canonicalId(id), instance);
		this.emit();
	}

	/** Guard delayed callbacks and recheck after awaits; a pending drop revokes write access. */
	owns(instance: Instance): boolean {
		try {
			this.requireLease(instance);
			return true;
		} catch {
			return false;
		}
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

	private requireLease(instance: Instance): InstanceLease {
		if (instance.foreignOwner) throw new Error(this.foreignMessage(instance.meta.id, instance.foreignOwner));
		const lease = this.leases.get(instance);
		if (this.closed || this.get(instance.meta.id) !== instance || !lease ||
			this.dropping.has(instance) || this.deleting.has(instance)) {
			throw new Error(`Subagent instance "${instance.meta.id}" is not writable in this pool.`);
		}
		lease.assertDirectory(instance.dir);
		if (!statEntry(instance.dir)?.isDirectory()) throw new Error(`Missing subagent instance directory: ${instance.dir}`);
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
		if (meta.resultSuppressed || instance.abortInitiated) {
			// Recovery of an intent-only abort must seal a terminal state before
			// another dispatch can replace that intent or its metadata.
			publishDurable(path.join(instance.dir, META_FILE), text);
		} else {
			writeAtomic(instance.dir, META_FILE, text);
		}
		return meta;
	}

	saveMeta(instance: Instance): void {
		this.assertAbortSettled(instance);
		instance.meta = this.persistMeta(instance, this.requireLease(instance));
		this.emit();
	}

	markRead(instance: Instance): void {
		const lease = this.requireLease(instance);
		if (this.pendingAborts.has(instance) || instance.starting || instance.meta.status === "running" || instance.meta.unread !== true) return;
		// Do not give the settle sweep an in-memory read mark if persistence failed.
		instance.meta = this.persistMeta(instance, lease, { ...instance.meta, unread: false });
		this.emit();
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
		}
		if (pending.phase !== "intent") throw new Error(`An abort for "${instance.meta.id}" is already in progress.`);
		// Pin the already committed dispatch metadata before making its abort
		// durable. The intent's directory barrier also seals the metadata name.
		if (!pending.dispatchSynced) {
			syncFile(path.join(instance.dir, META_FILE));
			pending.dispatchSynced = true;
		}
		publishDurable(path.join(instance.dir, ABORT_FILE), pending.text);
		this.pendingAborts.set(instance, { phase: "running" });
	}

	saveAbortedRun(
		instance: Instance,
		status: "awaiting_decision" | "recovered",
		lastError: string,
		stoppedClient?: RpcSubprocess,
	): void {
		if (this.pendingAborts.get(instance)?.phase !== "running") throw new Error("No active subagent abort to finalize.");
		// Freeze both the retry payload and timing before I/O. No result is
		// deliverable in memory now, even if the writer journal or barrier fails.
		const meta = this.stampMeta({ ...instance.meta, status, lastError, unread: false, resultSuppressed: true });
		finishRunTiming(meta);
		instance.meta = meta;
		instance.finalOutput = "";
		this.pendingAborts.set(instance, { phase: "final", stoppedClient, meta });
		try { this.retryAbortedRun(instance); }
		catch (error) {
			this.emit();
			throw error;
		}
	}

	finishAbortedStartup(instance: Instance, client: RpcSubprocess): void {
		// Startup never committed a new run, so do not alter the previous mailbox.
		this.pendingAborts.set(instance, { phase: "startup", client, stopped: false });
		this.retryAbortedRun(instance);
	}

	retryAbortedRun(instance: Instance): boolean {
		const pending = this.pendingAborts.get(instance);
		if (!pending) return instance.meta.resultSuppressed === true && !instance.starting;
		if (pending.phase === "intent" || pending.phase === "running") return false;
		this.requireLease(instance);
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
			publishDurable(path.join(instance.dir, META_FILE), `${JSON.stringify(pending.meta, null, 2)}\n`);
			// Keep the dispatch-scoped intent as a recovery fence. A new dispatch
			// has a different ID and will not inherit this run's suppression.
		}
		this.pendingAborts.delete(instance);
		this.emit();
		return true;
	}

	/** Publish a staged dispatch at its metadata commit point. */
	commitDispatchMeta(instance: Instance, next: InstanceMeta): void {
		this.assertAbortSettled(instance);
		instance.meta = this.persistMeta(instance, this.requireLease(instance), next);
		instance.displayItems = [];
		instance.usage = emptyUsage();
		instance.finalOutput = "";
		this.emit();
	}

	writeResult(instance: Instance, output: string): void {
		this.assertAbortSettled(instance);
		this.requireLease(instance);
		writeAtomic(instance.dir, RESULT_FILE, output);
	}

	/** Share one stop/deletion result between concurrent callers for the same instance. */
	async drop(id: string): Promise<boolean> {
		let instance = this.get(id);
		if (instance?.foreignOwner) instance = this.recheckForeign(instance);
		if (!instance) return false;
		const existing = this.dropping.get(instance);
		if (existing) return existing;
		const lease = this.deleting.has(instance) ? this.leases.get(instance) : this.requireLease(instance);
		if (!lease) return false;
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

	private async dropOwned(instance: Instance, lease: InstanceLease): Promise<boolean> {
		const { id } = instance.meta;
		if (this.closed) return false;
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

			drop = prepareDrop(instance.dir, leaseDir);
			lease.assertDirectory(instance.dir);
			try { retireDrop(instance.dir, drop, leaseDir); }
			catch (error) {
				// A native call may fail to report completion after moving the name.
				// Revoke writes; a retry still has to prove the retired directory.
				if (!statEntry(instance.dir) && statEntry(drop.retired)) this.deleting.set(instance, drop);
				throw error;
			}
			this.deleting.set(instance, drop);
			this.pendingAborts.delete(instance);
		}
		try {
			lease.assertHeld();
			finishDrop(drop, leaseDir);
			this.release(instance, lease);
		} catch (error) {
			instance.meta.status = "recovered";
			instance.meta.lastError = `Failed to finish dropping instance: ${String(error)}`;
			this.emit();
			throw error;
		}
		this.instances.delete(canonicalId(id));
		this.removeEmptySessionDir(path.dirname(instance.dir));
		this.emit();
		return true;
	}

	private recoverRetiredDrop(drop: NonNullable<ReturnType<typeof retiredDrop>>): void {
		const leaseDir = instanceLeaseDir(this.sessionKey, drop.key);
		const claim = claimInstanceLease(leaseDir);
		if ("foreignOwner" in claim) return;
		try {
			claim.lease.assertHeld();
			finishDrop(drop, leaseDir);
		} finally {
			claim.lease.release();
		}
		this.removeEmptySessionDir(path.dirname(drop.retired));
	}

	private removeEmptySessionDir(parent: string): void {
		// Atomic empty-only cleanup; concurrent sibling creation is harmless.
		try { fs.rmdirSync(parent); } catch { /* Best effort. */ }
	}

	async sweepUndecided(): Promise<string[]> {
		const dropped: string[] = [];
		for (const instance of this.list()) {
			// A storage failure during abort is not a decision to drop the instance.
			if (instance.foreignOwner || this.pendingAborts.has(instance) ||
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

	private release(instance: Instance, lease: InstanceLease): void {
		lease.release();
		this.leases.delete(instance);
		this.guardedClients.delete(instance);
		this.deleting.delete(instance);
	}

	/** Revoke foreground writes and native launch permission before returning. */
	retire(): void {
		if (this.closed) return;
		this.closed = true;
		this.instances.clear();
		for (const instance of this.leases.keys()) {
			const client = this.guardedClients.get(instance) ?? instance.client;
			client?.revokeStartup();
		}
		if (this.leases.size) enqueueRetiredPool(this);
	}

	private finishRetiredLease(instance: Instance, lease: InstanceLease, client?: RpcSubprocess): void {
		if (client) {
			lease.recordWriterStopped();
			instance.client = undefined;
			this.guardedClients.delete(instance);
		}
		if (instance.meta.status === "running" && instance.meta.runStartedAt !== undefined) {
			try {
				const meta = { ...instance.meta };
				finishRunTiming(meta);
				instance.meta = this.persistMeta(instance, lease, meta);
			} catch { /* Optional timing must not prevent release of a stopped writer. */ }
		}
		this.release(instance, lease);
	}

	/** The retirement queue serializes attempts. Failed stops and journal writes
	 * leave the original lease and client available for the next attempt. */
	async reapInBackground(): Promise<boolean> {
		for (const [instance, lease] of this.leases) {
			if (this.finalizingExit) return false;
			try {
				const client = this.guardedClients.get(instance) ?? instance.client;
				await client?.stopAndConfirm();
				if (this.finalizingExit) return false;
				this.finishRetiredLease(instance, lease, client);
				reportRetiredLeaseRelease(this.sessionKey, instance.meta);
			} catch { /* Do not publish a stopped writer on an unconfirmed exit. */ }
		}
		return !this.leases.size;
	}

	/** Take over unfinished asynchronous stops only for actual process exit. */
	reapBeforeExit(): void {
		this.finalizingExit = true;
		for (const [instance, lease] of this.leases) {
			try {
				const client = this.guardedClients.get(instance) ?? instance.client;
				if (!client?.killSync()) this.finishRetiredLease(instance, lease, client);
			} catch { /* Disk recovery keeps unconfirmed leases read-only. */ }
		}
	}

	/** Refresh a read-only view and try takeover. Never retarget an old view to a new child session. */
	recheckForeign(instance: Instance): Instance | undefined {
		if (this.closed || this.get(instance.meta.id) !== instance) return undefined;
		if (!instance.foreignOwner) return instance;
		const meta = readMeta(instance.dir);
		const refreshed = meta && this.sameInstance(instance.meta, meta) ? this.load(instance.dir, meta, instance) : undefined;
		if (!refreshed) this.instances.delete(canonicalId(instance.meta.id));
		this.emit();
		return refreshed;
	}

	/** A retired writer releases one exact incarnation, not the whole directory tree. */
	recoverReleasedInstance(id: string, childSessionId: string): Instance | undefined {
		if (this.closed) return undefined;
		const existing = this.instances.get(canonicalId(id));
		if (existing && (existing.meta.id !== id || existing.meta.sessionId !== childSessionId)) return undefined;
		// An explicit check/list may have acquired the lease before this notification.
		if (existing && !existing.foreignOwner) return existing;
		try {
			const dir = this.directoryFor(id);
			const meta = readMeta(dir);
			if (!meta || meta.id !== id || meta.sessionId !== childSessionId) return undefined;
			const instance = this.load(dir, meta, existing);
			if (instance) this.emit();
			return instance;
		} catch { return undefined; /* Leave an inaccessible entry untouched. */ }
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
			const drop = retiredDrop(parent, entry.name);
			if (drop) {
				try { this.recoverRetiredDrop(drop); } catch { /* Leave unproven or incomplete drops untouched. */ }
				continue;
			}
			if (!SAFE_ID.test(entry.name)) continue;
			seen.add(entry.name);
			const existing = this.instances.get(entry.name);
			if (existing && !existing.foreignOwner) continue;
			try {
				const dir = path.join(parent, entry.name);
				const meta = readMeta(dir);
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
		if (changed || recovered.length) this.emit();
		return recovered;
	}

	private sameInstance(a: InstanceMeta, b: InstanceMeta): boolean {
		return a.id === b.id && a.sessionId === b.sessionId;
	}

	private load(dir: string, snapshot: InstanceMeta, existing?: Instance): Instance | undefined {
		const claim = claimInstanceLease(instanceLeaseDir(this.sessionKey, snapshot.id));
		const instance: Instance = existing ?? {
			meta: snapshot,
			dir,
			displayItems: [],
			usage: emptyUsage(),
			finalOutput: "",
		};
		if ("foreignOwner" in claim) {
			const meta = readMeta(dir);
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
				const meta = readMeta(dir);
				if (!meta || !this.sameInstance(meta, snapshot)) return undefined;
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
				// Kept/read state is durable. Recovery never invents a crash's end time.
				instance.meta = this.persistMeta(instance, lease, meta);
				instance.finalOutput = result ?? "";
				instance.foreignOwner = undefined;
				this.leases.set(instance, lease);
				loaded = true;
			} finally {
				if (!loaded) lease.release();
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
		if (owner.writerKind === "windows-job") {
			const supervisor = owner.writerPid === undefined ? "supervisor PID unknown" : `supervisor PID ${owner.writerPid}`;
			writer = `the Windows RPC writer job (${supervisor})`;
		}
		return `Subagent instance "${id}" is read-only: ${writer} from previous owner PID ${owner.pid} was not confirmed stopped.`;
	}
}
