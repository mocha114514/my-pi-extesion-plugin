import * as fs from "node:fs";
import { hostname } from "node:os";
import * as path from "node:path";
import type { RpcSubprocess } from "./client.ts";
import type { UnconfirmedPreflightStop } from "./extension-preflight.ts";
import {
	enqueueRetiredPool,
	forgetRecoveryReminderProjection,
	recoveryMailbox,
	reportRetiredLeaseRelease,
	type ReleasedRetiredLease,
} from "./retired-pools.ts";
import { hasFailedDispatch, recoverDispatch, recoverFailedDispatch } from "./dispatch.ts";
import { DiscoveryRetry } from "./discovery-retry.ts";
import { isAmbiguousWindowsReplaceError } from "./storage-recovery.ts";
import {
	cleanWithTemporaryDropLease,
	deferDropHandoff,
	hasTemporaryLeaseCleanup,
	pendingTemporaryLeaseCleanup,
	releaseUnregisteredLease,
} from "./drop-cleanup.ts";
import { clearDropHistoryAlias, detachDropHistoryWitness, recoverDropHistoryWitness } from "./drop-history-witness.ts";
import {
	acknowledgeKeepHandoff, assertCompletedKeepSource, completedKeepHistory, discardCompletedKeep, handOffKeep, recoverKeepHandoff, restoreKeepReader,
	rollbackKeepHandoff, syncKeepAck, verifyAckWitness, type PendingKeep,
} from "./keep-handoff.ts";
import { DropStorage, publishDurable, syncFile } from "./durable-storage.ts";
import { discoverDrops, finishDrop, prepareDrop, reapOrphanDrop, resolveDropMove, retireDrop, type Drop, type DropRecovery } from "./drop-storage.ts";
import { assertDropRecoveryRoot, claimInstanceLease, LeaseLostError, type ForeignOwner, type InstanceLease, type PreparePreflight } from "./lease.ts";
import {
	ABORT_FILE, RESULT_FILE, TERMINAL_FILE,
	readForeignResult, readResult, readTerminalResult, recoverAbortedRun, resultSuppressed,
	terminalResultMeta, terminalResultText, type TerminalResult,
} from "./mailbox-result.ts";
import {
	canonicalId, instanceDir, instanceLeaseDir, legacyV2MainSessionKey, mainSessionDir, mainSessionStorageKey, type MainSessionIdentity,
} from "./paths.ts";
import {
	canRecoverLegacyDrops, matchesMainSessionIdentity, migrateLegacyMainSession, migrateReleasedV2Mailbox, PendingLegacyMoveError,
	resumeLegacyMainSessionMove, type VerifiedLegacyMailbox,
} from "./main-session-migration.ts";
import {
	assertWarmKeepSource, dispatchIdentity, errorCode, initialMailboxProof, KeptReads, metaText,
	needsRecoveryReminder, sameDispatch, StartupRollbackStorage, statEntry, syncKeepFiles, writeAtomic, writerSessionFile, type DispatchIdentity,
} from "./pool-mailbox.ts";
import { getSelfStartId } from "./process-reaper.ts";
import type { DisplayItem, UsageStats } from "./render.ts";
import { finalizeOutcome, readSubmission, type PromptOutcome } from "./result-delivery.ts";
import {
	findHistory, releaseKeptHistoryPin, verifyKeptHistory, type KeptHistory,
} from "./spawn-policy.ts";
import { finishStartupArtifacts, trackStartupArtifacts } from "./startup-artifacts.ts";
import { matchesStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";
import { finishRunTiming } from "./timing.ts";
import {
	META_FILE, SAFE_ID,
	isValidMeta, probeMailboxIdentity, readKeptReadIntent, readMeta, readStoredMeta, reconcileReadIntent,
	type InstanceMeta,
} from "./mailbox-meta.ts";

export type { InstanceMeta, InstanceStatus } from "./mailbox-meta.ts";

interface StagedResult {
	readonly client: RpcSubprocess;
	readonly observed: PromptOutcome;
	readonly expectsOutput: boolean;
	result?: TerminalResult;
	checkpointAttempted?: true;
	checkpointed?: true;
	bodyAttempted?: true;
	bodyWritten?: true;
}

export interface Instance {
	meta: InstanceMeta;
	readonly dir: string;
	client?: RpcSubprocess;
	/** Reserved for startup until the new dispatch is committed or fails. */
	starting?: boolean;
	preparePreflight?: PreparePreflight;
	/** Read-only until a recheck wins ownership. An unconfirmed reap can outlive the PID. */
	foreignOwner?: ForeignOwner;
	/** The identity is known, but the foreign body failed snapshot validation. */
	foreignResultUnavailable?: true;
	displayItems: DisplayItem[];
	usage: UsageStats;
	finalOutput: string;
	/** Suppresses the background wake-up notification after an intentional abort. */
	abortInitiated?: boolean;
	runPromise?: Promise<void>;
	/** Foreground delivery and any terminal observation still owed by this exact dispatch. */
	delivery?: {
		dispatchId: string | undefined;
		cancel: AbortController;
		promptEndedAt?: number;
		staged?: StagedResult;
	};
}

type ReleasedInstanceRecovery =
	| { state: "owned"; instance: Instance }
	| { state: "done" | "retry" | "unrelated" };

type DiscoverySource = "automatic" | "list" | "exact" | "suffix";

interface UnstartedMailbox {
	readonly lease: InstanceLease;
	readonly proof: string;
}

interface DropAttempt {
	readonly explicit: boolean;
	readonly abandonKeep?: PendingKeep;
	readonly rollback?: UnstartedMailbox;
	readonly lease: InstanceLease;
	readonly dispatch: DispatchIdentity;
	readonly delivery: Instance["delivery"];
	readonly client?: RpcSubprocess;
}

interface FailedDrop {
	readonly attempt: DropAttempt;
	readonly meta: InstanceMeta;
	sealed?: true;
}

type PendingAbort =
	| {
		phase: "intent";
		text: string;
		lease: InstanceLease;
		dispatch: DispatchIdentity;
		client?: RpcSubprocess;
		dispatchSynced: boolean;
	}
	| { phase: "running"; client?: RpcSubprocess; mailbox: string }
	| { phase: "stop"; client: RpcSubprocess; mailbox: string }
	| { phase: "startup"; client: RpcSubprocess; stopped: boolean }
	| { phase: "final"; stoppedClient?: RpcSubprocess; meta: InstanceMeta };

export function emptyUsage(): UsageStats {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
}

export class InstancePool {
	private readonly instances = new Map<string, Instance>();
	private readonly leases = new Map<Instance, InstanceLease>();
	private readonly unstarted = new WeakMap<Instance, UnstartedMailbox>();
	private readonly activeStartups = new WeakMap<Instance, Promise<void>>();
	/** Retain the installer and scratch cleanup with the lease, not the tool invocation. */
	private readonly preflightCleanups = new WeakMap<Instance, UnconfirmedPreflightStop>();
	private readonly interruptedDispatches = new WeakMap<Instance, InstanceMeta>();
	/** These exact handles have finished all pre-release work in a closed pool. */
	private readonly preparedRetirements = new WeakSet<InstanceLease>();
	private readonly guardedClients = new Map<Instance, RpcSubprocess>();
	private readonly writerHistories = new WeakMap<RpcSubprocess, { file: string; identity?: StartupDirectoryStamp }>();
	private readonly dropping = new Map<Instance, Promise<boolean>>();
	private readonly dropAttempts = new WeakMap<Instance, DropAttempt>();
	/** Recovery borrowing a live instance lease must fence that pool's drop and reaper. */
	private readonly recoveringDrops = new Map<string, Promise<void>>();
	private dropScanPending = false;
	private unverifiedLegacyStorage = false;
	private readonly dropStoppedClients = new WeakSet<RpcSubprocess>();
	private readonly dropDetachedClients = new WeakMap<RpcSubprocess, Instance>();
	/** A committed rename revokes writes even if removing the tombstone needs a retry. */
	private readonly deleting = new Map<Instance, Drop>();
	/** An uncertain native move must be reconciled even if the first proof read also failed. */
	private readonly uncertainMoves = new WeakMap<Instance, Drop>();
	/** Seal the failed interruption, then keep its original timing source until the RPC settles. */
	private readonly pendingFailedDrops = new WeakMap<Instance, FailedDrop>();
	private readonly pendingAborts = new WeakMap<Instance, PendingAbort>();
	/** The kept record may be visible, but no writer may supersede it before the keep is confirmed. */
	private readonly pendingKeeps = new WeakMap<Instance, PendingKeep>();
	/** Conditional ACKs retain disk evidence, never a resident history descriptor. */
	private readonly completedKeeps = new WeakMap<Instance, PendingKeep>();
	private readonly pendingKeptReads = new KeptReads();
	private readonly listeners = new Set<() => void>();
	private closed = false;
	private finalizingExit = false;
	readonly sessionKey: string;

	private readonly onDiscoveredUnread?: (instance: Instance) => void;

	constructor(
		sessionKey: string,
		onDiscoveredUnread?: (instance: Instance) => void,
		private readonly discoveryRetry = new DiscoveryRetry(),
		readonly mainSession?: MainSessionIdentity,
	) {
		if (mainSession && mainSessionStorageKey(mainSession) !== sessionKey) throw new Error("Main session storage binding mismatch.");
		this.sessionKey = sessionKey;
		this.onDiscoveredUnread = onDiscoveredUnread;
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

	/** List-only states do not rewrite meta.json. */
	listTransition(instance: Instance): "starting" | "deleting" | "mailbox temporarily unreadable" | undefined {
		if (this.deleting.has(instance)) return "deleting";
		if (instance.starting) return "starting";
		if (instance.foreignResultUnavailable || this.dispatchUnconfirmed(instance)) return "mailbox temporarily unreadable";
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
		if (this.mainSession) {
			this.probeLegacy(id, { reserveCanonical: true });
			const blocked = this.discoveryRetry.legacyMailboxes().find(row => row.key === key);
			if (blocked) {
				throw new Error(`Cannot create "${id}" while its verified legacy mailbox slot is ${blocked.state}.`);
			}
			instance.meta = { ...instance.meta, mainSession: this.mainSession };
		}
		const claim = claimInstanceLease(leaseDir);
		if ("foreignOwner" in claim) throw new Error(this.foreignMessage(id, claim.foreignOwner));
		const { lease } = claim;
		let created = false;
		try {
			recoverDropHistoryWitness(leaseDir, lease);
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
			// Exclusive mkdir is positive evidence that the previous incarnation
			// no longer occupied this name. Merely reading different metadata isn't.
			this.discoveryRetry.absent(key);
			if (existing) this.instances.delete(key);
			this.discoveryRetry.noteUnpublished(key);
			lease.bindDirectory(instance.dir);
			instance.meta = this.persistMeta(instance, lease);
		} catch (error) {
			if (created) {
				try { fs.unlinkSync(path.join(instance.dir, "owner.lock")); } catch { /* May not have been bound. */ }
				try {
					fs.rmdirSync(instance.dir);
					this.discoveryRetry.absent(key);
				} catch { /* Keep the reservation if rollback could not remove the directory. */ }
			}
			releaseUnregisteredLease(this.sessionKey, leaseDir, lease);
			throw error;
		}
		this.leases.set(instance, lease);
		this.instances.set(key, instance);
		try {
			const proof = initialMailboxProof(instance);
			if (proof) {
				this.unstarted.set(instance, { lease, proof });
				trackStartupArtifacts(instance);
			}
		} catch { /* Without fresh evidence, leave the mailbox for explicit inspection. */ }
		this.discoveryRetry.observeId(key, id);
		this.discoveryRetry.resolved(key);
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

	/** Fence retirement before startup can authorize an installer or an RPC writer. */
	trackStartup(instance: Instance, done: Promise<void>): () => void {
		if (!this.managesClient(instance) || !this.leases.has(instance) || this.activeStartups.has(instance)) {
			throw new Error(`Cannot reserve startup for subagent "${instance.meta.id}".`);
		}
		this.activeStartups.set(instance, done);
		instance.preparePreflight = (tree, assets) => {
			if (this.activeStartups.get(instance) !== done) throw new Error("Installer preflight startup was superseded.");
			return this.requireLease(instance).preparePreflight(tree, assets);
		};
		return () => {
			if (this.activeStartups.get(instance) !== done) return;
			this.activeStartups.delete(instance);
			instance.preparePreflight = undefined;
		};
	}

	retainPreflightCleanup(instance: Instance, owner: UnconfirmedPreflightStop): void {
		// Drop and retirement may already have revoked foreground writes, but
		// neither can have released this lease while its startup is still active.
		if (!this.activeStartups.has(instance) || !this.leases.has(instance) || this.preflightCleanups.has(instance)) {
			throw new Error(`Cannot transfer preflight cleanup for "${instance.meta.id}".`, { cause: owner });
		}
		this.preflightCleanups.set(instance, owner);
	}

	hasRetryableFreshReservation(instance: Instance): boolean {
		return this.unstarted.has(instance) && this.preflightCleanups.has(instance);
	}

	/** Only success from the original owner proves both stop and scratch cleanup. */
	retryPreflightCleanup(instance: Instance): Promise<void> | undefined {
		const owner = this.preflightCleanups.get(instance);
		return owner?.retryStop().then(() => {
			if (this.preflightCleanups.get(instance) === owner) this.preflightCleanups.delete(instance);
		});
	}

	/** A completed receipt selects the original file even when Pi would rank a different name first. */
	resumeHistory(instance: Instance, cwd: string): string | undefined {
		const lease = this.requireLease(instance);
		this.assertLiveMailbox(instance, lease);
		const receipt = this.completedKeeps.get(instance);
		if (receipt && !sameDispatch(receipt.meta, instance.meta)) {
			throw new Error("No completed keep receipt for this dispatch can authenticate cold continuation.");
		}
		return receipt ? completedKeepHistory(instance.dir, receipt, cwd) :
			findHistory(cwd, instance.meta.sessionId, instance.dir, { coldResume: true });
	}

	/** A successful cold load validates what was present then. The file passed
	 * to Pi must still belong to that same receipt when the child starts. */
	assertResumeSource(instance: Instance, file: string, writer?: RpcSubprocess): void {
		const completed = this.completedKeeps.get(instance);
		if (completed) {
			if (!sameDispatch(completed.meta, instance.meta)) {
				throw new Error("No completed keep receipt for this dispatch can authenticate cold continuation.");
			}
			assertCompletedKeepSource(instance.dir, completed, file);
		}
		if (writer) {
			if (!writer.alive || this.processFor(instance) !== writer || this.guardedClients.get(instance) !== writer) {
				throw new Error("The original subagent writer changed before cold continuation.");
			}
			this.bindWriterHistory(writer, writerSessionFile(instance, file, true), true);
		}
	}

	/** Check the actual get_state session file immediately before dispatch. The
	 * caller must first revalidate startup, client identity and the RPC session ID. */
	assertWarmResumeSource(instance: Instance, sessionFile: string | undefined, writer = instance.client): void {
		const lease = this.requireLease(instance);
		if (!writer?.alive || this.processFor(instance) !== writer || this.guardedClients.get(instance) !== writer) {
			throw new Error("The original subagent writer changed before warm continuation.");
		}
		this.assertLiveMailbox(instance, lease);
		const receipt = this.completedKeeps.get(instance);
		if ((receipt && !sameDispatch(receipt.meta, instance.meta)) || (instance.meta.status === "kept" && !receipt)) {
			throw new Error("No completed keep receipt for this dispatch can authenticate warm continuation.");
		}
		const bound = this.writerHistories.get(writer);
		const file = writerSessionFile(instance, sessionFile, receipt?.proof !== undefined || bound !== undefined);
		if (receipt) assertWarmKeepSource(instance, receipt, file);
		this.bindWriterHistory(writer, file, false);
	}

	/** Once a writer has an approved path, retain it even after dispatch consumes the keep receipt. */
	private bindWriterHistory(writer: RpcSubprocess, file: string, mustExist: boolean): void {
		const previous = this.writerHistories.get(writer);
		const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
		const identity = stat?.isFile() ? stampStartupDirectory(stat) : undefined;
		if ((stat && !identity) || (mustExist && !identity) || (previous && (previous.file !== file ||
			(previous.identity && (!stat || !matchesStartupDirectory(previous.identity, stat)))))) {
			throw new Error(`The original writer's session history changed: ${file}`);
		}
		this.writerHistories.set(writer, { file, identity });
	}

	/** Use before client.start() so another host can verify a writer after a crash. */
	attachClient(instance: Instance, client: RpcSubprocess, history?: string): void {
		const lease = this.requireLease(instance);
		if (this.guardedClients.get(instance) === client) return;
		const previous = this.processFor(instance);
		if (previous && previous !== client && !previous.hasConfirmedExit()) {
			throw new Error(`Subagent "${instance.meta.id}" still has an unconfirmed prior process.`);
		}
		const file = history === undefined ? undefined : writerSessionFile(instance, history, true);
		if (file) this.bindWriterHistory(client, file, true);
		client.observeSpawn({
			beforeSpawn: (tree) => {
				this.assertOwned(instance);
				if (this.processFor(instance) !== client) throw new Error("Subagent RPC client was replaced before startup.");
				if (file) this.bindWriterHistory(client, file, true);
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

	private requireLease(instance: Instance, retry?: "keep" | "check" | "drop", retryFailedDrop = true): InstanceLease {
		if (instance.foreignOwner) throw new Error(this.foreignMessage(instance.meta.id, instance.foreignOwner));
		const lease = this.leases.get(instance);
		if (this.closed || this.get(instance.meta.id) !== instance || !lease ||
			this.dropping.has(instance) || this.deleting.has(instance) || this.uncertainMoves.has(instance)) {
			throw new Error(`Subagent instance "${instance.meta.id}" is not writable in this pool.`);
		}
		if (retry !== "keep" && retry !== "drop" && this.pendingKeeps.has(instance)) {
			throw new Error(`Keep for "${instance.meta.id}" is unresolved; retry subagent_decide (keep) first.`);
		}
		if (retry !== "check" && retry !== "drop" && this.pendingKeptReads.has(instance) &&
			!(retry === "keep" && this.pendingKeeps.has(instance))) {
			throw new Error(`Read for "${instance.meta.id}" is unresolved; retry subagent_check first.`);
		}
		lease.assertDirectory(instance.dir);
		if (!statEntry(instance.dir)?.isDirectory()) throw new Error(`Missing subagent instance directory: ${instance.dir}`);
		this.settleFailedDispatch(instance, lease);
		const failed = this.pendingFailedDrops.get(instance);
		if (failed) {
			if (retryFailedDrop) this.publishFailedDrop(instance, lease);
			else if (!failed.sealed) {
				throw new Error(`Failed drop for "${instance.meta.id}" is awaiting a terminal record.`);
			}
		}
		return lease;
	}

	/** A borrowed cleanup lease blocks release, not writes to a proven live mailbox. */
	private assertLiveMailbox(instance: Instance, lease: InstanceLease, dispatch: DispatchIdentity = instance.meta): void {
		if (this.leases.get(instance) !== lease || (!this.closed && this.get(dispatch.id) !== instance) ||
			this.deleting.has(instance) || this.uncertainMoves.has(instance) || !sameDispatch(instance.meta, dispatch)) {
			throw new Error(`Cannot verify the live dispatch for "${dispatch.id}".`);
		}
		lease.assertDirectory(instance.dir);
		const saved = readStoredMeta(instance.dir)?.meta;
		if (!saved || !sameDispatch(saved, dispatch)) throw new Error(`Live dispatch changed for "${dispatch.id}".`);
	}

	private matchesOriginalClient(instance: Instance, client: RpcSubprocess | undefined): boolean {
		const attached = this.processFor(instance);
		return attached === client || (!attached && !!client && this.dropDetachedClients.get(client) === instance);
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
	keep(instance: Instance, fallbackCwd?: string): KeptHistory {
		const lease = this.requireLease(instance, "keep");
		this.assertAbortSettled(instance);
		if (instance.starting || instance.meta.status === "running") {
			throw new Error(`Subagent instance "${instance.meta.id}" is still running; wait for its completion notification or abort it first.`);
		}

		let pending = this.pendingKeeps.get(instance);
		const confirmed = this.completedKeeps.get(instance);
		if (!pending && confirmed) {
			// A read or a timing correction can have updated the kept metadata.
			pending = { ...confirmed, meta: instance.meta, text: `${JSON.stringify(instance.meta, null, 2)}\n` };
			this.pendingKeeps.set(instance, pending);
			this.completedKeeps.delete(instance);
		}
		let history: KeptHistory;
		try {
			const { dir } = instance;
			if (pending) {
				// An interrupted explicit drop may owe native cleanup. Do it before
				// verifying the history that this retry will acknowledge.
				clearDropHistoryAlias(pending.historyPin);
				restoreKeepReader(dir, pending);
				const { cwd, sessionId } = pending.meta;
				const transaction = pending;
				verifyKeptHistory(dir, sessionId, {
					cwd, fallbackCwd, pin: pending.historyPin, flush: true, allowClaim: !pending.freezeEmpty,
					onClaim: () => handOffKeep(dir, transaction),
				});
			} else {
				recoverDispatch(dir, instance.meta);
				const meta = instance.meta.status === "kept" ? instance.meta : this.stampMeta({ ...instance.meta, status: "kept" });
				const text = `${JSON.stringify(meta, null, 2)}\n`;
				pending = { meta, text, historyPin: syncKeepFiles(instance, fallbackCwd) };
				// A crash immediately after publishing `kept` must still leave an
				// on-disk gate, not a misleading completed continuation receipt.
				this.assertLiveMailbox(instance, lease, meta);
				try { handOffKeep(dir, pending); }
				catch (error) {
					// A published journal with an unfinished seal belongs to the
					// retry/retirement path, not to unpublished-reservation rollback.
					if (pending.handedOff) this.pendingKeeps.set(instance, pending);
					throw error;
				}
			}
			const transaction = pending;
			const { cwd, sessionId } = pending.meta;
			const pin = pending.historyPin;
			const inspect = () => verifyKeptHistory(dir, sessionId, {
				cwd, fallbackCwd, pin, flush: false, allowClaim: !transaction.freezeEmpty,
				onClaim: () => handOffKeep(dir, transaction),
			});
			for (;;) {
				this.publishKeep(instance, lease, pending);
				this.assertLiveMailbox(instance, lease, pending.meta);
				inspect();
				const pinnedBeforeAck = !!pin.held;
				acknowledgeKeepHandoff(dir, pending);
				// No durability operations follow the terminal check. If A arrived
				// during the ACK barrier, its new proof needs its own ACK pass.
				this.assertLiveMailbox(instance, lease, pending.meta);
				verifyAckWitness(dir, pending);
				history = inspect();
				if (pinnedBeforeAck || !pin.held) break;
			}
			// Mirror the confirm record, including an empty receipt. A later
			// keep/resume must not claim a replacement under the old decision.
			pending.freezeEmpty = !pending.proof;
			pending.confirmOnly = true;
			this.completeKeep(instance);
			pin.held = undefined;
			this.completedKeeps.set(instance, pending);
		} catch (error) {
			// A proven pre-publication failure is not a keep decision. Remove the
			// preparatory intent under its original lease; if its rollback cannot
			// be confirmed, retain the pin rather than handing an uncertain slot to sweep.
			if (pending && !this.pendingKeeps.has(instance)) {
				try {
					this.assertLiveMailbox(instance, lease, pending.meta);
					rollbackKeepHandoff(instance.dir, pending);
				} catch (rollbackError) {
					this.pendingKeeps.set(instance, pending);
					error = new AggregateError([error, rollbackError], `Keep intent rollback unconfirmed: ${String(error)}; ${String(rollbackError)}`);
				}
			}
			const unresolved = this.pendingKeeps.has(instance);
			if (unresolved && pending) {
				// Do not wait for a graceful reload to record a lost receipt. A live
				// pin remains authoritative if storage itself is still unavailable;
				// the retiring pool must retry before it can release the lease.
				try {
					this.assertLiveMailbox(instance, lease, pending.meta);
					handOffKeep(instance.dir, pending);
				} catch (handoffError) {
					error = new AggregateError([error, handoffError], `${String(error)}; keep handoff is not yet sealed: ${String(handoffError)}`);
				}
				this.emit();
			} else if (pending) releaseKeptHistoryPin(pending.historyPin);
			throw new Error(unresolved
				? `Keep for "${instance.meta.id}" may have been published, but its storage barrier or receipt was not confirmed; retry keep. ${String(error)}`
				: `Keep for "${instance.meta.id}" failed before publication; its previous decision is unchanged. ${String(error)}`,
			{ cause: error });
		}
		this.emit();
		return history;
	}

	private publishKeep(instance: Instance, lease: InstanceLease, pending: PendingKeep): void {
		lease.assertDirectory(instance.dir);
		publishDurable(path.join(instance.dir, META_FILE), pending.text, state => {
			this.pendingKeeps.set(instance, pending);
			// Reflect a proven rename in memory without treating it as an ACK.
			// If the target could not be read, retain the old view but fence it too.
			if (state === "published") instance.meta = pending.meta;
		});
		instance.meta = pending.meta;
		this.pendingKeeps.set(instance, pending);
	}

	private completeKeep(instance: Instance): void {
		const pending = this.pendingKeeps.get(instance);
		if (!pending) return;
		this.pendingKeeps.delete(instance);
		releaseKeptHistoryPin(pending.historyPin);
	}

	private sealRetiredKeep(instance: Instance, lease: InstanceLease, pending: PendingKeep): void {
		// Publish a recoverable fence before releasing the original reader, even
		// if another file occupies the path. Transient witness or storage errors
		// must leave both this reader and its lease in the retirement queue.
		this.assertLiveMailbox(instance, lease, pending.meta);
		clearDropHistoryAlias(pending.historyPin);
		handOffKeep(instance.dir, pending, true);
		this.publishKeep(instance, lease, pending);
		this.completeKeep(instance);
	}

	markRead(instance: Instance): void {
		const lease = this.requireLease(instance, "check");
		const { meta } = instance;
		if (this.pendingAborts.has(instance) || instance.starting || meta.status === "running") return;
		const mailbox = recoveryMailbox(meta);
		if (!this.pendingKeptReads.has(instance) && !meta.unread && (meta.status !== "recovered" || meta.readMailbox === mailbox)) return;
		if (meta.status === "kept") this.pendingKeptReads.commit(instance, lease, mailbox, proposed => this.stampMeta(proposed));
		else instance.meta = this.persistMeta(instance, lease, { ...meta, unread: false, readMailbox: mailbox });
		forgetRecoveryReminderProjection(this.sessionKey, meta.sessionId);
		this.emit();
	}

	assertAbortSettled(instance: Instance): void {
		if (this.pendingAborts.has(instance)) {
			throw new Error(`Abort for "${instance.meta.id}" is unresolved. Retry subagent_abort before continuing or keeping it.`);
		}
	}

	/** Reserve the dispatch even if publishing its intent temporarily fails. */
	beginAbort(instance: Instance): void {
		const lease = this.requireLease(instance);
		let pending = this.pendingAborts.get(instance);
		if (!pending) {
			const { id, sessionId, dispatchId, runStartedAt } = instance.meta;
			pending = {
				phase: "intent",
				text: JSON.stringify({ version: 2, sessionId, dispatchId, runStartedAt }),
				lease,
				dispatch: { id, sessionId, dispatchId, runStartedAt },
				client: this.processFor(instance),
				dispatchSynced: false,
			};
			this.pendingAborts.set(instance, pending);
			instance.abortInitiated = true;
			// Wake delivery even if the intent write fails. The foreground abort may
			// need to join that promise while its unref'ed read retry is asleep.
			instance.delivery?.cancel.abort();
		}
		if (pending.phase !== "intent") throw new Error(`An abort for "${instance.meta.id}" is already in progress.`);
		this.sealAbortIntent(instance, lease, pending);
	}

	private sealAbortIntent(
		instance: Instance, lease: InstanceLease, pending: Extract<PendingAbort, { phase: "intent" }>,
	): Extract<PendingAbort, { phase: "running" }> {
		if (lease !== pending.lease || !this.matchesOriginalClient(instance, pending.client)) {
			throw new Error("Abort writer or lease was replaced.");
		}
		this.assertLiveMailbox(instance, lease, pending.dispatch);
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
		if (delivery && delivery.dispatchId === instance.meta.dispatchId) delivery.staged = undefined;
		// Retirement may receive stop confirmation while the foreground is still
		// awaiting the abort RPC. Bind that confirmation to this exact dispatch.
		const running = { phase: "running" as const, client: pending.client, mailbox: recoveryMailbox(instance.meta) };
		this.pendingAborts.set(instance, running);
		return running;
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

	/** Publish a staged dispatch at its durable metadata commit point. */
	commitDispatchMeta(instance: Instance, next: InstanceMeta): void {
		this.assertAbortSettled(instance);
		const lease = this.requireLease(instance);
		this.assertLiveMailbox(instance, lease);
		const running = this.stampMeta(next);
		publishDurable(path.join(instance.dir, META_FILE), metaText(running));
		this.finishDispatchCommit(instance, running);
	}

	/** The journal chooses the generation from disk, not stale pool metadata.
	 * If it selected the new run, no prompt was sent: seal it as recovered. */
	private settleFailedDispatch(instance: Instance, lease: InstanceLease): void {
		let interrupted = this.interruptedDispatches.get(instance);
		if (!interrupted) {
			const running = recoverFailedDispatch(instance);
			if (!running) return;
			interrupted = this.stampMeta({
				...running, status: "recovered", unread: false, lastError: "Dispatch did not start: its commit was unconfirmed.",
			});
			finishRunTiming(interrupted);
			this.interruptedDispatches.set(instance, interrupted);
		}
		lease.assertDirectory(instance.dir);
		const saved = readStoredMeta(instance.dir)?.meta;
		if (!saved || !sameDispatch(saved, interrupted)) throw new Error("The interrupted dispatch changed before recovery.");
		publishDurable(path.join(instance.dir, META_FILE), metaText(interrupted));
		this.interruptedDispatches.delete(instance);
		this.finishDispatchCommit(instance, interrupted);
	}

	private dispatchUnconfirmed(instance: Instance): boolean {
		return hasFailedDispatch(instance) || this.interruptedDispatches.has(instance);
	}

	private reconcileListedDispatch(instance: Instance, lease: InstanceLease): void {
		if (!this.dispatchUnconfirmed(instance) || this.dropping.has(instance) ||
			this.deleting.has(instance) || this.uncertainMoves.has(instance)) return;
		try {
			lease.assertDirectory(instance.dir);
			const previous = instance.meta;
			this.settleFailedDispatch(instance, lease);
			// A rollback removes the temporary list state without changing metadata.
			if (instance.meta === previous) queueMicrotask(() => this.emit());
		} catch { /* Keep the provisional mailbox unreadable until it can be reconciled. */ }
	}

	private finishDispatchCommit(instance: Instance, meta: InstanceMeta): void {
		instance.meta = meta;
		this.unstarted.delete(instance);
		finishStartupArtifacts(instance);
		const previous = this.completedKeeps.get(instance);
		if (previous) {
			discardCompletedKeep(instance.dir, previous);
			this.completedKeeps.delete(instance);
		}
		this.pendingFailedDrops.delete(instance);
		instance.delivery = undefined;
		instance.displayItems = [];
		instance.usage = emptyUsage();
		instance.finalOutput = "";
		queueMicrotask(() => this.emit());
	}

	/** Make a result visible to check/keep only after its terminal metadata has been written. */
	finishDelivery(instance: Instance, result: TerminalResult): void {
		this.assertAbortSettled(instance);
		const lease = this.requireLease(instance);
		const staged = this.stagedResult(instance, this.processFor(instance));
		this.persistDelivery(instance, lease, result, staged);
		this.emit();
	}

	private persistDelivery(instance: Instance, lease: InstanceLease, result: TerminalResult, staged?: StagedResult): void {
		const delivery = instance.delivery;
		if (!delivery || delivery.dispatchId !== instance.meta.dispatchId || instance.meta.status !== "running") {
			throw new Error("The delivery dispatch changed before publication.");
		}
		this.assertLiveMailbox(instance, lease);
		if (staged) result = staged.result ??= result;
		const meta = terminalResultMeta(instance.meta, result);
		// Durable outcome and body precede result.md and metadata. A crash between
		// writes cannot relabel an observed length/handled outcome on discovery.
		if (meta.dispatchId && !staged?.checkpointed) {
			if (staged) staged.checkpointAttempted = true;
			publishDurable(path.join(instance.dir, TERMINAL_FILE), terminalResultText(meta, { ...result, runEndedAt: meta.runEndedAt }));
			if (staged) staged.checkpointed = true;
		}
		if (result.output !== undefined && !staged?.bodyWritten) {
			if (staged) staged.bodyAttempted = true;
			writeAtomic(instance.dir, RESULT_FILE, result.output);
			if (staged) staged.bodyWritten = true;
		}
		instance.meta = this.persistMeta(instance, lease, meta);
		instance.finalOutput = result.output ?? "";
		if (delivery.staged === staged) delivery.staged = undefined;
	}

	private stagedResult(instance: Instance, client: RpcSubprocess | undefined): StagedResult | undefined {
		const { delivery, meta } = instance;
		if (!client || client !== instance.client || !delivery || delivery.staged?.client !== client ||
			delivery.dispatchId !== meta.dispatchId || meta.status !== "running") return undefined;
		return delivery.staged;
	}

	private discardStagedResult(instance: Instance, lease: InstanceLease): void {
		const delivery = instance.delivery;
		const staged = this.stagedResult(instance, this.processFor(instance));
		if (!delivery || !staged) return;
		const remove = (file: string) => {
			lease.assertDirectory(instance.dir);
			try { fs.unlinkSync(path.join(instance.dir, file)); }
			catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
		};
		// An ambiguous write may have published before reporting failure. Revoke
		// any attempted body and decision before the admitted drop leaves them.
		if (staged.bodyAttempted) remove(RESULT_FILE);
		if (staged.checkpointAttempted) remove(TERMINAL_FILE);
		delivery.staged = undefined;
	}

	private finishRetiredDelivery(instance: Instance, lease: InstanceLease, client?: RpcSubprocess): void {
		if (this.deleting.has(instance) || this.uncertainMoves.has(instance) || this.pendingFailedDrops.has(instance)) return;
		const staged = this.stagedResult(instance, client);
		if (!staged) return;
		if (this.processFor(instance) !== client) throw new Error("Retired result writer was replaced.");
		this.assertLiveMailbox(instance, lease);
		if (instance.abortInitiated || this.pendingAborts.has(instance) || resultSuppressed(instance.meta)) {
			this.discardStagedResult(instance, lease);
			return;
		}
		const result = staged.result ?? finalizeOutcome(
			staged.observed,
			staged.expectsOutput ? readSubmission(instance) : undefined,
			this.metaWithRunTiming(instance).runEndedAt,
		);
		this.persistDelivery(instance, lease, result, staged);
	}

	private commitDropMove(instance: Instance, drop: Drop): void {
		const entering = !this.deleting.has(instance);
		this.deleting.set(instance, drop);
		// The entire mailbox moved. No terminal record may be published at the old name.
		this.pendingAborts.delete(instance);
		this.pendingFailedDrops.delete(instance);
		this.pendingKeptReads.delete(instance);
		this.completedKeeps.delete(instance);
		this.completeKeep(instance);
		if (entering) this.emit();
	}

	private resolveUncertainMove(instance: Instance, lease: InstanceLease): void {
		const drop = this.uncertainMoves.get(instance);
		if (!drop) return;
		lease.assertHeld();
		const leaseDir = instanceLeaseDir(this.sessionKey, instance.meta.id);
		if (resolveDropMove(instance.dir, drop, leaseDir) === "retired") this.commitDropMove(instance, drop);
		this.uncertainMoves.delete(instance);
	}

	private stageFailedDrop(instance: Instance, attempt: DropAttempt, error: unknown): void {
		if (!sameDispatch(instance.meta, attempt.dispatch)) return;
		instance.starting = false;
		// Preserve the first failed interruption across later attempts. An abort
		// that already owns this dispatch remains responsible for its terminal state.
		if (instance.meta.status !== "running" || this.pendingAborts.has(instance) ||
			this.deleting.has(instance) || this.pendingFailedDrops.has(instance)) return;
		const meta = this.stampMeta({
			...instance.meta,
			status: "recovered",
			lastError: `Could not drop instance: ${String(error)}`,
			unread: false,
			resultSuppressed: true,
		});
		finishRunTiming(meta);
		this.pendingFailedDrops.set(instance, { attempt, meta });
	}

	private publishFailedDrop(instance: Instance, lease: InstanceLease): void {
		const failed = this.pendingFailedDrops.get(instance);
		if (!failed || this.deleting.has(instance) || this.uncertainMoves.has(instance)) return;
		const { attempt, sealed } = failed;
		const base = sealed ? instance.meta : failed.meta;
		const observed = attempt.delivery?.dispatchId === attempt.dispatch.dispatchId ? attempt.delivery?.promptEndedAt : undefined;
		const endedAt = observed !== undefined && base.runStartedAt !== undefined
			? Math.max(observed, base.runStartedAt) : base.runEndedAt;
		if (sealed && (endedAt === base.runEndedAt || this.pendingKeeps.has(instance) || this.pendingKeptReads.has(instance))) return;
		if (lease !== attempt.lease || instance.delivery !== attempt.delivery || !this.matchesOriginalClient(instance, attempt.client)) {
			throw new Error("Failed drop's timing source, writer or lease was replaced.");
		}
		this.assertLiveMailbox(instance, lease, attempt.dispatch);
		// A late RPC observation replaces only the first failure's estimated end.
		// Never stamp a retry time or restore an older read/keep decision.
		const meta = { ...base, runEndedAt: endedAt };
		publishDurable(path.join(instance.dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
		instance.meta = meta;
		if (!sealed) instance.finalOutput = "";
		failed.sealed = true;
		// The retry can be part of a synchronous lease check. Notify listeners
		// after the current writer has finished using that authorization.
		queueMicrotask(() => this.emit());
	}

	/** Persist a late observation without restoring foreground delivery authority. */
	observePromptEnd(instance: Instance, delivery: NonNullable<Instance["delivery"]>): void {
		const lease = this.leases.get(instance);
		if (!lease || this.dropping.has(instance) || this.pendingFailedDrops.get(instance)?.attempt.delivery !== delivery) return;
		try { this.publishFailedDrop(instance, lease); } catch { /* Retry under the original lease. */ }
	}

	/** Purely local permission to manage a client; never authorizes filesystem writes. */
	managesClient(instance: Instance): boolean {
		return !this.closed && this.get(instance.meta.id) === instance && !instance.foreignOwner &&
			!this.dropping.has(instance) && !this.deleting.has(instance) && !this.uncertainMoves.has(instance);
	}

	drop(id: string, onAdmitted?: () => void): Promise<boolean> {
		return this.admitDrop(this.get(id), { onAdmitted });
	}

	/** Only an explicit decision may abandon a pending keep or read. */
	dropExplicitly(id: string, onAdmitted?: () => void | Promise<void>): Promise<boolean> {
		return this.admitDrop(this.get(id), { onAdmitted, explicit: true });
	}

	/** Called by the startup owner on failure. Its reservation may still be set,
	 * but no writer or dispatch can remain. Admission revokes startup writes. */
	async rollbackUnstarted(instance: Instance): Promise<boolean> {
		const proof = this.unstarted.get(instance);
		if (!proof || this.dropping.has(instance) || this.closed || this.get(instance.meta.id) !== instance) return false;
		// Do not confuse a recoverable first-retirement cleanup failure with a
		// stranger's journal. Lease recovery must resolve it before admission.
		if (this.dispatchUnconfirmed(instance)) this.requireLease(instance);
		return this.admitDrop(instance, { rollback: proof });
	}

	/** An exact fresh reservation can still start without session history. */
	isUnstarted(instance: Instance): boolean {
		const proof = this.unstarted.get(instance);
		return !!proof && this.canRollback(instance, proof);
	}

	private canRollback(instance: Instance, original: UnstartedMailbox): boolean {
		if (instance.delivery || instance.runPromise || this.processFor(instance) || this.dispatchUnconfirmed(instance) ||
			this.unstarted.get(instance) !== original || this.leases.get(instance) !== original.lease) return false;
		original.lease.assertDirectory(instance.dir);
		return initialMailboxProof(instance) === original.proof;
	}

	/** Only the caller winning admission may invalidate a running dispatch. Joined or
	 * rejected drops do not own the generation and must not cancel result delivery. */
	private async admitDrop(instance: Instance | undefined, {
		onAdmitted, explicit = false, rollback, sweep,
	}: {
		onAdmitted?: () => void | Promise<void>; explicit?: boolean; rollback?: UnstartedMailbox; sweep?: DispatchIdentity;
	} = {}): Promise<boolean> {
		if (instance?.foreignOwner && !rollback) instance = this.recheckForeign(instance);
		if (!instance || this.get(instance.meta.id) !== instance || this.closed) return false;
		if (rollback && (this.dropping.has(instance) || !this.canRollback(instance, rollback))) return false;
		const existing = this.dropping.get(instance);
		if (existing) return existing;
		const failed = this.pendingFailedDrops.get(instance);
		const retrying = this.deleting.has(instance) || this.uncertainMoves.has(instance) || (failed && !failed.sealed);
		const abandonKeep = explicit ? this.pendingKeeps.get(instance) : undefined;
		const lease = retrying ? this.leases.get(instance) : this.requireLease(instance, explicit ? "drop" : undefined, false);
		if (!lease || (sweep && (!this.canSweep(instance) || !sameDispatch(instance.meta, sweep)))) return false;
		// A retry need not write a terminal record just to delete the mailbox and
		// may already have moved it. Verify the key now, then reconcile under the barrier.
		if (retrying) lease.assertHeld();
		const attempt: DropAttempt = {
			explicit, abandonKeep, rollback, lease,
			dispatch: dispatchIdentity(instance.meta),
			delivery: instance.delivery,
			client: this.processFor(instance),
		};
		// An uncertain move must be resolved before probing the live path again.
		if (!this.deleting.has(instance) && !this.uncertainMoves.has(instance)) this.assertKeepAbandonment(instance, attempt);
		if (!retrying) this.discardStagedResult(instance, lease);
		const drain = onAdmitted?.();
		const target = instance;
		const pending = Promise.resolve(drain).then(() => this.dropOwned(target, lease, attempt));
		this.dropAttempts.set(target, attempt);
		this.dropping.set(target, pending);
		try {
			return await pending;
		} finally {
			this.dropAttempts.delete(target);
			this.dropping.delete(target);
			if (attempt.delivery?.promptEndedAt !== undefined) this.observePromptEnd(target, attempt.delivery);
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

	private assertKeepAbandonment(instance: Instance, attempt: DropAttempt): void {
		const pending = attempt.abandonKeep;
		if (!pending) return;
		if (this.pendingKeeps.get(instance) !== pending || !sameDispatch(pending.meta, attempt.dispatch)) {
			throw new Error("Cannot verify the pending keep selected for drop.");
		}
		// The supervisor abandons the whole verified mailbox, not an individual
		// transcript. The pin is only for keep retries if the live-name move fails.
		this.assertLiveMailbox(instance, attempt.lease, attempt.dispatch);
	}

	private async dropOwned(instance: Instance, lease: InstanceLease, attempt: DropAttempt): Promise<boolean> {
		const storage = attempt.rollback ? new StartupRollbackStorage(instance) : new DropStorage();
		try {
			// Startup rollback is itself part of the startup. Every other drop
			// must wait until the startup owner has published any cleanup debt.
			const startup = this.activeStartups.get(instance);
			if (startup && !attempt.rollback) await startup;
			const recovery = this.recoveringDrops.get(canonicalId(instance.meta.id));
			if (recovery) await recovery;
			if (!this.closed) {
				const cleanup = this.retryPreflightCleanup(instance);
				if (cleanup) await cleanup;
			}
			if (!this.closed) {
				this.resolveUncertainMove(instance, lease);
				const dropped = await this.dropWithStorage(instance, lease, storage, attempt);
				if (dropped || attempt.rollback) return dropped;
			}
			throw new Error("Drop interrupted by session replacement.");
		} catch (error) {
			this.stageFailedDrop(instance, attempt, error);
			try { this.publishFailedDrop(instance, lease); }
			catch (saveError) {
				throw new AggregateError([error, saveError], `Drop failed and its state could not be saved: ${String(error)}`);
			}
			throw error;
		} finally { await storage.close(); }
	}

	private async dropWithStorage(instance: Instance, lease: InstanceLease, storage: DropStorage, attempt: DropAttempt): Promise<boolean> {
		const { id } = instance.meta;
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
		let drop = this.deleting.get(instance);
		if (!drop) {
			const keep = attempt.abandonKeep;
			if (!keep && this.pendingKeeps.has(instance)) {
				throw new Error(`Keep for "${id}" is unresolved; retry subagent_decide (keep) first.`);
			}
			if (!attempt.explicit && this.pendingKeptReads.has(instance)) {
				throw new Error(`Read for "${id}" is unresolved; retry subagent_check first.`);
			}
			// Explicit drop abandons the exact live mailbox, not a keep or read
			// receipt. It must not need to commit either provisional decision.
			this.assertLiveMailbox(instance, lease, attempt.dispatch);
			if (attempt.rollback && !this.canRollback(instance, attempt.rollback)) return false;
			const client = this.processFor(instance);
			// Stop even an unlaunched client. A writer-journal failure must not
			// repeat a stop this drop already confirmed.
			if (client && !this.dropStoppedClients.has(client)) {
				await client.stopAndConfirm();
				if (!client.hasConfirmedExit()) throw new Error(`Subagent "${id}" writer stop is still unconfirmed.`);
				this.dropStoppedClients.add(client);
			}
			if (this.closed || this.get(id) !== instance) return false;
			if (this.processFor(instance) !== client) throw new Error(`Subagent "${id}" changed processes while being dropped.`);
			lease.assertDirectory(instance.dir);
			if (client) {
				lease.recordWriterStopped();
				this.dropDetachedClients.set(client, instance);
				const abort = this.pendingAborts.get(instance);
				if (abort?.phase === "final" && abort.stoppedClient === client) abort.stoppedClient = undefined;
				if (abort?.phase === "startup" && abort.client === client) this.pendingAborts.delete(instance);
			}
			instance.client = undefined;
			this.guardedClients.delete(instance);

			drop = await prepareDrop(instance.dir, leaseDir, storage);
			if (this.closed || this.get(id) !== instance) return false;
			this.assertLiveMailbox(instance, lease, attempt.dispatch);
			if (attempt.rollback && !this.canRollback(instance, attempt.rollback)) return false;
			if (keep) {
				this.assertKeepAbandonment(instance, attempt);
				detachDropHistoryWitness(keep.historyPin, leaseDir, lease, () => {
					// NT cannot link a delete-pending file. The final open may itself
					// keep its descendant name alive. Transfer A's proof to durable
					// storage before releasing it, so a failed move still rejects B.
					this.assertKeepAbandonment(instance, attempt);
					handOffKeep(instance.dir, keep);
					releaseKeptHistoryPin(keep.historyPin);
					keep.historyPin.held = undefined;
				});
				// The native handover can block. Verify the lease and dispatch again
				// before authorizing the live-name move, independently of the pin.
				this.assertKeepAbandonment(instance, attempt);
			}
			// Block mailbox writes from now until the original name is proven live
			// again or the move commits. Merely waiting for a stop does not do this.
			this.uncertainMoves.set(instance, drop);
			try { retireDrop(instance.dir, drop, leaseDir); }
			catch (error) {
				// A failed helper reply may follow the rename. Keep its witness if
				// rechecking also fails rather than guessing which name survived.
				try { this.resolveUncertainMove(instance, lease); }
				catch { /* Preserve the original native error. */ }
				throw error;
			}
			this.commitDropMove(instance, drop);
			this.uncertainMoves.delete(instance);
		}
		lease.assertHeld();
		await finishDrop(instance.dir, drop, leaseDir, storage);
		await storage.close();
		this.release(instance, lease, true);
		const key = canonicalId(id);
		this.instances.delete(key);
		this.discoveryRetry.absent(key); // The live name was retired under this lease.
		this.removeEmptySessionDir(path.dirname(instance.dir));
		this.emit();
		return true;
	}

	private async recoverRetiredDrop(group: DropRecovery, sessionKey = this.sessionKey): Promise<void> {
		const { key } = group;
		const currentLayout = sessionKey === this.sessionKey;
		const legacy = currentLayout ? undefined : this.mainSession;
		const existing = currentLayout ? this.instances.get(key) : undefined;
		if (this.closed || (currentLayout && this.recoveringDrops.has(key)) || (existing && this.dropping.has(existing))) return;
		if (legacy && !canRecoverLegacyDrops(legacy, key)) return;
		const borrowed = existing && this.leases.get(existing);
		const current = existing && (this.deleting.get(existing) ?? this.uncertainMoves.get(existing));
		if (existing && borrowed) {
			// Only the current transaction needs its witness preserved for reconciliation.
			// A failed move probe or metadata write must not block unrelated, proven drops.
			try {
				this.resolveUncertainMove(existing, borrowed);
				if (!this.deleting.has(existing)) this.publishFailedDrop(existing, borrowed);
			} catch { /* Keep the current transaction retryable. */ }
		}

		const retired = current ? group.retired.filter(drop => drop.nonce !== current.nonce) : group.retired;
		const drained = current ? group.drained.filter(nonce => nonce !== current.nonce) : group.drained;
		const logicalLeaseDir = instanceLeaseDir(sessionKey, key);
		const leaseDir = group.root?.physical ?? logicalLeaseDir;
		const dir = instanceDir(sessionKey, key);
		const work = async (lease: InstanceLease) => {
			// An old claimant could have published while we waited for election.
			// Do not bind, repair, or reinterpret that active mailbox as a drop.
			if (legacy && !canRecoverLegacyDrops(legacy, key)) return;
			const assertHeld = () => {
				if (!group.root) return lease.assertHeld();
				assertDropRecoveryRoot(group.root);
				const fd = fs.openSync(leaseDir, "r");
				try { lease.assertDropHistoryDirectory(fd); }
				finally { fs.closeSync(fd); }
			};
			const storage = new DropStorage();
			try {
				if (group.witness) {
					// This witness and each retired mailbox carry independent proofs.
					// An unavailable witness remains discoverable on the next scan.
					try {
						assertHeld();
						recoverDropHistoryWitness(leaseDir, lease);
					} catch { /* Continue with unrelated retired names. */ }
				}
				for (const drop of retired) {
					try {
						assertHeld();
						await finishDrop(dir, drop, leaseDir, storage);
					} catch { /* Leave unproven or incomplete drops untouched. */ }
				}
				for (const nonce of drained) {
					try {
						assertHeld();
						await reapOrphanDrop(dir, nonce, leaseDir, storage);
					} catch { /* Retry only under a lease on the next scan. */ }
				}
				this.removeEmptySessionDir(path.dirname(dir));
			} finally { await storage.close(); }
		};
		if (retired.length || drained.length || group.witness) {
			if (!borrowed) {
				// Elect on the physical root proved by discovery, not through a
				// junction that could be retargeted after this check.
				if (group.root) assertDropRecoveryRoot(group.root);
				if (legacy && !group.root) {
					const rolling = statEntry(path.join(leaseDir, ".rolling"));
					if (!statEntry(leaseDir)?.isDirectory() || (rolling && !rolling.isDirectory())) return;
				}
				return cleanWithTemporaryDropLease(sessionKey, leaseDir, work, logicalLeaseDir);
			}
			const pending = Promise.resolve().then(() => work(borrowed)).catch(() => { /* Recovery is best effort. */ });
			this.recoveringDrops.set(key, pending);
			try { await pending; }
			finally { this.recoveringDrops.delete(key); }
		}

		// A confirmed move can release this lease only after older cleanup has closed
		// its storage helper. If an explicit drop joined the barrier, it owns the retry.
		if (existing && borrowed && this.deleting.has(existing) && !this.dropping.has(existing)) {
			await this.admitDrop(existing);
		}
	}

	private scheduleDropScan(parent: string): void {
		if (this.dropScanPending) return;
		this.dropScanPending = true;
		setImmediate(() => {
			void this.scanDrops(parent).finally(() => { this.dropScanPending = false; });
		}).unref();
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
		try {
			if (this.closed || !this.mainSession) return;
			const oldKey = legacyV2MainSessionKey(this.mainSession);
			const oldParent = mainSessionDir(oldKey);
			const oldLeaseParent = path.dirname(instanceLeaseDir(oldKey, "_"));
			const oldSession = statEntry(oldParent);
			// A missing session parent can still leave committed drained proofs in
			// the lease tree. A symlink at either parent grants no scan authority.
			if ((oldSession && !oldSession.isDirectory()) || !statEntry(oldLeaseParent)?.isDirectory()) return;
			for await (const group of discoverDrops(oldParent, oldLeaseParent, () => !this.closed)) {
				try { await this.recoverRetiredDrop(group, oldKey); } catch { /* Retry this key on another scan. */ }
			}
		} catch { /* Legacy history is independent of the current scan. */ }
	}

	private removeEmptySessionDir(parent: string): void {
		// Atomic empty-only cleanup; concurrent sibling creation is harmless.
		try { fs.rmdirSync(parent); } catch { /* Best effort. */ }
	}

	private canSweep(instance: Instance): boolean {
		return !instance.foreignOwner && !instance.starting && !this.dropping.has(instance) &&
			!this.pendingAborts.has(instance) && !this.pendingKeeps.has(instance) && !this.pendingKeptReads.has(instance) &&
			instance.meta.status === "awaiting_decision" && !instance.meta.unread;
	}

	async sweepUndecided(): Promise<string[]> {
		// The sweep applies only to the dispatches eligible when the turn settled.
		// Later completions, checks, and replacements belong to the next sweep.
		const candidates = this.list().filter(instance => this.canSweep(instance))
			.map(instance => ({ instance, dispatch: dispatchIdentity(instance.meta) }));
		const dropped: string[] = [];
		for (const { instance, dispatch } of candidates) {
			if (this.get(dispatch.id) !== instance || !sameDispatch(instance.meta, dispatch) || !this.canSweep(instance)) continue;
			try {
				if (await this.admitDrop(instance, { sweep: dispatch })) dropped.push(dispatch.id);
			} catch { /* Best-effort sweep; an unconfirmed stop is not a deletion. */ }
		}
		return dropped;
	}

	private release(instance: Instance, lease: InstanceLease, dropCompleted = false): void {
		// A reaper must not publish release across an await while the storage
		// transaction still depends on this lease, even if the writer stopped.
		if (!dropCompleted && this.dropStorageInFlight(instance)) throw new Error("Subagent drop still holds its lease.");
		if (this.preflightCleanups.has(instance) || (!dropCompleted && this.activeStartups.has(instance))) {
			throw new Error("Subagent startup cleanup still holds its lease.");
		}
		lease.release();
		this.leases.delete(instance);
		this.guardedClients.delete(instance);
		this.unstarted.delete(instance);
		finishStartupArtifacts(instance);
		// Only a dropped incarnation loses its projection on lease release.
		// Ordinary retirement can hand the same unread mailbox to a new pool.
		if (this.deleting.delete(instance)) forgetRecoveryReminderProjection(this.sessionKey, instance.meta.sessionId);
	}

	/** Revoke foreground writes and native launch permission before returning. */
	retire(): void {
		if (this.closed) return;
		this.closed = true;
		this.discoveryRetry.retireEvidence();
		this.instances.clear();
		for (const instance of this.leases.keys()) {
			// The reaper owns unfinished keep readers until their durable handoff.
			instance.delivery?.cancel.abort();
			const client = this.guardedClients.get(instance) ?? instance.client;
			client?.revokeStartup();
		}
		if (this.leases.size) enqueueRetiredPool(this);
	}

	/** Suppress the original dispatch independently of stop and drop cleanup. */
	private trySealRetiredAbortIntent(instance: Instance, lease: InstanceLease): void {
		const pending = this.pendingAborts.get(instance);
		if (pending?.phase !== "intent") return;
		// Sealing only fences recovery of the result. It proves neither writer
		// exit nor drop completion, and an unproven live name still blocks it.
		try { this.sealAbortIntent(instance, lease, pending); }
		catch { /* The final handoff still requires the barrier under this lease. */ }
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
		if (this.processFor(instance) !== client || (client && !client.hasConfirmedExit())) {
			throw new Error("Cannot confirm the retired writer stopped.");
		}
		lease.assertDirectory(instance.dir);
		this.settleFailedDispatch(instance, lease);
		let pending = this.pendingAborts.get(instance);
		if (pending?.phase === "intent") {
			// The independent retry may have failed or found an uncertain move.
			// Handoff still requires the barrier before clearing any writer journal.
			pending = this.sealAbortIntent(instance, lease, pending);
		}
		if (pending?.phase === "stop" || pending?.phase === "running") {
			// Retirement may be the first to prove this exact abort's writer stopped.
			if (pending.mailbox !== recoveryMailbox(instance.meta) || !this.matchesOriginalClient(instance, pending.client) ||
				(pending.client && !pending.client.hasConfirmedExit())) throw new Error("Cannot confirm the retired abort's writer.");
			this.assertLiveMailbox(instance, lease);
			pending = this.stageFinalAbort(instance, "recovered", "Run interrupted; its process was confirmed stopped.", client);
		} else if (pending?.phase === "final") {
			this.assertLiveMailbox(instance, lease, pending.meta);
		}
		// Commit before detaching the writer: a failed write leaves the original
		// client available to prove the body or a late RPC end on the next attempt.
		this.finishRetiredDelivery(instance, lease, client);
		const failedKeep = this.pendingFailedDrops.get(instance)?.sealed && this.pendingKeeps.get(instance);
		// A provisional keep owns the current metadata name. Seal it before
		// applying a late timing correction, while the original writer is bound.
		if (failedKeep) this.sealRetiredKeep(instance, lease, failedKeep);
		this.publishFailedDrop(instance, lease);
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
		if (keep) this.sealRetiredKeep(instance, lease, keep);
	}

	/** The retirement queue serializes attempts. Failed stops and journal writes
	 * leave the original lease and client available for the next attempt. */
	async reapInBackground(): Promise<boolean> {
		for (const [instance, lease] of this.leases) {
			if (this.finalizingExit) return false;
			try {
				this.trySealRetiredAbortIntent(instance, lease);
				if (this.dropStorageInFlight(instance)) {
					this.publishFailedDrop(instance, lease);
					continue;
				}
				if (this.activeStartups.has(instance)) continue;
				const cleanup = this.retryPreflightCleanup(instance);
				if (cleanup) await cleanup;
				if (this.finalizingExit) return false;
				if (this.dropStorageInFlight(instance) || this.leases.get(instance) !== lease) continue;
				const client = this.processFor(instance);
				await client?.stopAndConfirm();
				if (this.finalizingExit) return false;
				if (this.dropStorageInFlight(instance) || this.leases.get(instance) !== lease) continue;
				if (this.finishRetiredLease(instance, lease, client)) {
					const { meta } = instance;
					// The reporter filters explicit unread:false. A recovered mailbox
					// with no body is still actionable until explicitly checked.
					const notice = meta.status === "recovered" && needsRecoveryReminder(meta) ? { ...meta, unread: true } : meta;
					reportRetiredLeaseRelease(this.sessionKey, notice);
				}
			} catch {
				if (this.finalizingExit) return false;
				// A failed stop cannot clear the journal, but it need not cost the
				// terminal drop record at a separately verified live name.
				try { this.publishFailedDrop(instance, lease); } catch { /* Retry under this lease. */ }
			}
		}
		return !this.leases.size;
	}

	/** Take over unfinished asynchronous stops only for actual process exit. */
	reapBeforeExit(): void {
		this.finalizingExit = true;
		for (const [instance, lease] of this.leases) {
			try {
				this.trySealRetiredAbortIntent(instance, lease);
				const client = this.processFor(instance);
				const inFlight = this.dropStorageInFlight(instance);
				if (!inFlight) {
					let stopped = !client;
					try { if (client) stopped = !client.killSync() && client.hasConfirmedExit(); }
					catch { /* A thrown stop is not confirmation either. */ }
					// An async-only installer receipt cannot be manufactured in an
					// exit hook. Never mark its lease released without that receipt.
					if (stopped && !this.activeStartups.has(instance) && !this.preflightCleanups.has(instance)) {
						this.finishRetiredLease(instance, lease, client);
						continue;
					}
				}
				// The drop's async catch may never run. A borrowed cleanup, in
				// contrast, did not cancel the live dispatch or move its mailbox.
				const attempt = this.dropAttempts.get(instance);
				if (attempt) this.stageFailedDrop(instance, attempt, new Error("Drop interrupted by process exit."));
				this.publishFailedDrop(instance, lease);
				// Exit destroys an owed outcome even when stop or release is blocked.
				// A terminal delivery is not a stopped-writer or release receipt.
				this.finishRetiredDelivery(instance, lease, client);
			} catch { /* Disk recovery keeps unconfirmed leases read-only. */ }
		}
	}

	private invalidateForeignResult(instance: Instance): void {
		instance.finalOutput = "";
		instance.foreignResultUnavailable = true;
	}

	/** Refresh a read-only view and try takeover. Never retarget an old view to a new child session. */
	recheckForeign(instance: Instance): Instance | undefined {
		if (this.closed || this.get(instance.meta.id) !== instance) return undefined;
		if (!instance.foreignOwner) return instance;
		const key = canonicalId(instance.meta.id);
		const attempt = this.discoveryAttempt(key);
		this.invalidateForeignResult(instance);
		try {
			const meta = attempt.read(instance.dir);
			let refreshed: Instance | undefined;
			if (meta && this.sameInstance(instance.meta, meta)) {
				refreshed = this.load(instance.dir, meta, attempt.read, instance);
			} else if (meta) {
				this.discoveryRetry.defer(key, meta); // Never retarget an old reference.
			} else if (this.instances.get(key) === instance) {
				// An unpublished or invalid record is not proof of absence.
				refreshed = instance;
			}
			if (!refreshed && this.instances.get(key) === instance) this.instances.delete(key);
			this.emit();
			return refreshed;
		} catch (error) {
			// A foreground refresh can be the only observation after an owner exits.
			this.discoveryRetry.deferIfTransient(key, error, attempt.verified());
			this.emit();
			throw error;
		}
	}

	/** A retired writer releases one exact incarnation, not the whole directory tree. */
	recoverReleasedInstance(release: ReleasedRetiredLease): ReleasedInstanceRecovery {
		if (this.closed) return { state: "unrelated" };
		const { sessionKey, instanceId: id, childSessionId, mailbox } = release;
		const matches = (meta: InstanceMeta) => meta.id === id && meta.sessionId === childSessionId &&
			(mailbox === undefined || recoveryMailbox(meta) === mailbox);
		if (sessionKey !== this.sessionKey) {
			if (!this.mainSession || sessionKey !== legacyV2MainSessionKey(this.mainSession)) return { state: "unrelated" };
			const current = { ...release, sessionKey: this.sessionKey };
			const recovered = this.recoverReleasedInstance(current);
			if (recovered.state !== "unrelated") return recovered;
			const migration = migrateReleasedV2Mailbox(this.mainSession, id, matches);
			if (migration !== "migrated") return { state: migration };
			this.discoveryRetry.forgetLegacyPath("v2", canonicalId(id));
			return this.recoverReleasedInstance(current);
		}
		const result = (instance: Instance): ReleasedInstanceRecovery => {
			if (!matches(instance.meta)) return { state: "unrelated" };
			if (!needsRecoveryReminder(instance.meta)) return { state: "done" };
			const ownership = this.ownershipState(instance);
			if (ownership === "retry") return { state: "retry" };
			return ownership === "owned" ? { state: "owned", instance } : { state: "unrelated" };
		};
		const key = canonicalId(id);
		const existing = this.instances.get(key);
		if (existing && !existing.foreignOwner && !matches(existing.meta)) return { state: "unrelated" };
		// A check/list may have acquired the lease before this notification.
		if (existing && !existing.foreignOwner) return result(existing);
		const leaseDir = instanceLeaseDir(this.sessionKey, id);
		const attempt = this.discoveryAttempt(key);
		try {
			const dir = this.directoryFor(id);
			const identity = attempt.read(dir);
			if (!identity) {
				if (existing && !this.instances.has(key)) this.emit();
				return { state: this.discoveryRetry.hasObservedId(key, id) ? "retry" : "unrelated" };
			}
			if (!matches(identity)) return { state: "unrelated" };
			const same = existing && this.sameInstance(existing.meta, identity);
			if (!same) this.discoveryRetry.defer(key, identity);
			if (this.discoveryRetry.skipExhausted(key, identity, same === true)) return { state: "done" };
			const saved = this.reconcileDiscoveredReadIntent(key, dir, identity);
			if (!saved) return { state: "retry" };
			const { meta } = saved;
			if (!matches(meta)) return { state: "unrelated" };
			if (meta.readMailbox === recoveryMailbox(meta) || (meta.status !== "running" && !needsRecoveryReminder(meta))) {
				return { state: "done" };
			}
			// A local cleanup is not a competing writer. Keep the exact handoff
			// pending until its independent lease (possibly from another pool) releases.
			if (deferDropHandoff(leaseDir)) return { state: "retry" };
			const readReleased = (file: string) => {
				const observed = attempt.read(file);
				return observed && matches(observed) ? observed : undefined;
			};
			const instance = this.load(dir, meta, readReleased, same ? existing : undefined);
			if (!instance) return { state: "retry" };
			this.emit();
			return result(instance);
		} catch (error) {
			// A failed load can itself leave a temporary release pending.
			deferDropHandoff(leaseDir);
			const verified = attempt.verified();
			if (isAmbiguousWindowsReplaceError(error)) {
				// Ordinary discovery can deliver this unread mailbox when it obtains
				// ownership. Do not leave a second, unbounded handoff retry loop.
				this.discoveryRetry.deferIfTransient(key, error, verified);
				return { state: "done" };
			}
			if (!verified?.registered) this.discoveryRetry.reserveIdentity(key, verified);
			return { state: "retry" };
		}
	}

	private probeLegacy(id?: string, options: { suffix?: string; reserveCanonical?: boolean } = {}) {
		if (!this.mainSession) return [];
		const ref = id ?? options.suffix;
		const key = ref === undefined ? undefined : canonicalId(ref);
		const known = this.discoveryRetry.legacyMailboxes().filter(row => key === undefined || row.key === key ||
			(options.suffix !== undefined && row.key.endsWith(`-${key}`)));
		// Positive binding evidence survives invalid, unpublished and failed reads.
		// Only an explicit absence probe clears spellings at the historical path.
		for (const row of known) this.discoveryRetry.rememberLegacyMailbox({ ...row, state: "unavailable" });
		return migrateLegacyMainSession(this.mainSession, id, {
			...options, known,
			onAbsent: (layout, name) => this.discoveryRetry.forgetLegacyPath(layout, name),
			onVerified: row => {
				if (row.state === "migrated") this.discoveryRetry.forgetLegacyPath(row.layout, row.name);
				else this.discoveryRetry.rememberLegacyMailbox(row);
			},
		});
	}

	/** The only legacy IDs safe to report have a validated raw ID and parent binding. */
	legacyListStatus(): { blocked: readonly VerifiedLegacyMailbox[]; unverified: boolean } {
		const unique = new Map(this.discoveryRetry.legacyMailboxes().map(row => [JSON.stringify([row.layout, row.id]), row]));
		return { blocked: [...unique.values()], unverified: this.unverifiedLegacyStorage };
	}

	/** Explicit lists discover external creations/replacements. Passive UI lists remain in-memory. */
	rescanFromDisk(): Instance[] {
		this.recoverFromDisk("list");
		return this.list();
	}

	recoverFromDisk(source: "automatic" | "list" = "automatic"): Instance[] {
		if (this.closed) return [];
		if (this.mainSession) {
			const results = this.probeLegacy();
			const bindings = new Set(this.discoveryRetry.legacyMailboxes().map(row => `${row.layout}:${row.key}`));
			this.unverifiedLegacyStorage = results.some(result => result.state === "unproven" ||
				(result.state === "unavailable" && !bindings.has(`${result.layout}:${result.key}`)));
		}
		const parent = mainSessionDir(this.sessionKey);
		this.scheduleDropScan(parent);
		const entries = this.discoveryRetry.readDirectory(parent);
		if (!entries) return [];

		const recovered: Instance[] = [];
		const candidates = this.discoveryRetry.trackedKeys();
		for (const entry of entries) {
			if (entry.isDirectory() && SAFE_ID.test(entry.name)) {
				// Enumeration supplies a candidate, not an identity. Probe only its
				// canonical path: a case-insensitive alias resolves there, a distinct
				// case-sensitive sibling cannot be accidentally opened by its spelling.
				candidates.add(canonicalId(entry.name));
			}
		}
		let changed = false;
		for (const key of candidates) {
			const existing = this.instances.get(key);
			if (existing && !existing.foreignOwner) continue;
			const instance = this.discoverKey(key, source);
			if (instance) recovered.push(instance);
			else if (existing && !this.instances.has(key)) changed = true;
		}
		for (const [instance, lease] of this.leases) {
			if (source === "list") this.reconcileListedDispatch(instance, lease);
			if (!this.pendingFailedDrops.has(instance) || this.dropping.has(instance)) continue;
			try { this.publishFailedDrop(instance, lease); } catch { /* Keep the last committed view until the retry succeeds. */ }
		}
		if (changed || recovered.length) this.emit();
		return recovered;
	}

	private exactUnavailable(id: string): Error {
		return new Error(`The exact subagent instance "${id}" is unavailable. Retry the full ID or subagent_list; it is not a suffix.`);
	}

	/** A directory snapshot cannot prove absence at the time of an exact lookup. */
	retryExactDiscovery(id: string): Instance | undefined {
		const key = canonicalId(id);
		if (this.closed || !key) return undefined;
		const findCurrent = () => {
			const found = this.discoverKey(key, "exact", id);
			if (found) this.emit();
			else if (this.discoveryRetry.hasObservedId(key, id)) throw this.exactUnavailable(id);
			return found;
		};
		const current = findCurrent();
		if (current || !this.mainSession) return current;

		const results = this.probeLegacy(id);
		if (results.some(result => result.state === "migrated")) {
			const moved = findCurrent();
			if (moved) return moved;
		}
		const blocked = this.discoveryRetry.legacyMailboxes().find(row => row.id === id);
		if (blocked) {
			if (blocked.state === "unavailable") throw this.exactUnavailable(id);
			if (blocked.state === "busy") this.scheduleDropScan(mainSessionDir(this.sessionKey));
			throw new Error(`The verified legacy subagent instance "${id}" is ${blocked.state}. Retry the full ID or subagent_list.`);
		}
		return undefined;
	}

	/** Resolve ambiguity using only raw, case-sensitive identities. Do not open
	 * a journal, read a body or elect a writer until a unique match is known. */
	resolveSuffixDiscovery(ref: string): Instance | undefined {
		if (this.closed) return undefined;
		const refKey = canonicalId(ref);
		const suffix = `-${ref}`;
		const incomplete = (cause?: unknown) => new Error(
			"Subagent discovery is incomplete. Use the full instance ID, or retry subagent_list before using a suffix.",
			{ cause },
		);
		const entries = this.discoveryRetry.readDirectory(mainSessionDir(this.sessionKey));
		if (!entries) throw incomplete();
		const legacy = this.probeLegacy(undefined, { suffix: ref });
		const legacyMailboxes = this.discoveryRetry.legacyMailboxes();
		if (legacyMailboxes.some(row => row.id === ref)) throw this.exactUnavailable(ref);
		if (legacy.some(row => row.state === "unavailable")) throw incomplete();

		const local = [...this.instances.values()].filter(instance => !instance.foreignOwner && instance.meta.id.endsWith(suffix));
		const foreign: InstanceMeta[] = [];
		const verified = new Set<string>();
		const previousSize = this.instances.size;
		try {
			const candidates = new Set([refKey, ...this.discoveryRetry.pendingSuffixCandidates(refKey, entries)]);
			for (const key of candidates) {
				const existing = this.instances.get(key);
				if (existing && !existing.foreignOwner) continue;
				// An unreadable bystander makes this lookup unsafe. Unlike a load
				// failure, it cannot create or reorder a background takeover retry.
				const meta = this.probeIdentity(key, this.directoryFor(key), "identity-only");
				if (!meta) continue;
				verified.add(key);
				if (meta.id.endsWith(suffix)) foreign.push(meta);
			}
		} catch (cause) {
			throw incomplete(cause);
		} finally {
			if (previousSize !== this.instances.size) this.emit();
		}
		// The exact binding could have appeared since its first point lookup.
		if (this.discoveryRetry.hasObservedId(refKey, ref)) throw this.exactUnavailable(ref);
		if (!this.discoveryRetry.completeForSuffix(refKey, verified)) throw incomplete();

		const matches = [...local.map(instance => instance.meta), ...foreign];
		// Do not select a different live mailbox past a verified legacy candidate.
		// Only the existing full-ID or list path can retry importing such a row.
		if (legacyMailboxes.some(row => row.id.endsWith(suffix) && !matches.some(meta => meta.id === row.id))) {
			throw incomplete();
		}
		if (matches.length > 1) {
			matches.sort((a, b) => a.createdAt - b.createdAt);
			throw new Error(`Ambiguous subagent instance "${ref}". Matching instances: ${matches.map(m => m.id).join(", ")}.`);
		}
		if (local.length) return local[0];
		if (!foreign.length) return undefined;

		const expected = foreign[0];
		const instance = this.discoverKey(canonicalId(expected.id), "suffix", expected);
		// Do not return the last foreign cache if the selected mailbox is now
		// unavailable (including an exhausted Windows overwrite generation).
		if (!instance) throw incomplete();
		this.emit();
		return instance;
	}

	retryDiscoveryForContext(): void {
		if (this.closed) return;
		if (this.discoveryRetry.needsDirectory) {
			this.recoverFromDisk();
			if (this.discoveryRetry.enumerated) return;
			// Directory listing and named lookup can have different permissions.
			// Continue with the bounded batch even if enumeration is still unavailable.
		}
		let changed = false;
		for (const key of this.discoveryRetry.nextKeys()) {
			const existing = this.instances.get(key);
			const recovered = this.discoverKey(key, "automatic");
			if (recovered || (existing && !this.instances.has(key))) changed = true;
		}
		if (changed) this.emit();
	}

	/** Remember the binding before any journal, payload or lease access can fail.
	 * Absence is the only observation that releases previous exact spellings. */
	private probeIdentity(key: string, dir: string, probe: "discovery" | "identity-only" = "discovery"): InstanceMeta | undefined {
		const identity = probeMailboxIdentity(dir);
		switch (identity.state) {
			case "absent":
				this.discoveryRetry.absent(key);
				// A handoff may be the first (and last) observer of absence. Remove
				// the stale read-only row together with its retry key, never a writer.
				if (this.instances.get(key)?.foreignOwner) this.instances.delete(key);
				break;
			case "unpublished": this.discoveryRetry.noteUnpublished(key, probe); break;
			case "invalid": this.discoveryRetry.noteInvalid(key); break;
			case "identified": {
				const { meta } = identity.record;
				if (this.mainSession && !matchesMainSessionIdentity(meta.mainSession, this.mainSession)) {
					this.discoveryRetry.noteInvalid(key);
					return undefined;
				}
				const registered = this.instances.get(key);
				this.discoveryRetry.observeId(key, meta.id, registered !== undefined && this.sameInstance(registered.meta, meta));
				return meta;
			}
		}
		return undefined;
	}

	/** Each raw read replaces the evidence, including an inconclusive inner
	 * revalidation. A remembered row alone cannot qualify a retry as registered. */
	private discoveryAttempt(key: string) {
		let identity: InstanceMeta | undefined;
		return {
			read: (dir: string) => {
				identity = undefined;
				return identity = this.probeIdentity(key, dir);
			},
			verified: () => {
				if (!identity) return undefined;
				const { id, sessionId } = identity;
				const registered = this.instances.get(key);
				return { id, sessionId, registered: registered !== undefined && this.sameInstance(registered.meta, identity) };
			},
		};
	}

	// A targeted suffix probe is caller-driven, but is not explicit authority to
	// retry a quarantined overwrite. Only list and a matching full ID can do that.
	private discoverKey(key: string, source: DiscoverySource, expected?: string | InstanceMeta): Instance | undefined {
		const attempt = this.discoveryAttempt(key);
		const matches = (meta: InstanceMeta) => expected === undefined ||
			(typeof expected === "string" ? meta.id === expected : this.sameInstance(meta, expected));
		return this.discoveryRetry.probe(key, () => {
			const existing = this.instances.get(key);
			if (existing && !existing.foreignOwner) return matches(existing.meta) ? existing : undefined;
			const dir = this.directoryFor(key);
			if (existing && matches(existing.meta)) this.invalidateForeignResult(existing);
			const meta = attempt.read(dir);
			if (!meta) {
				// probeIdentity already removes a proven absent row. An inconclusive
				// read preserves the known identity, not its last verified body.
				return source !== "suffix" && existing && matches(existing.meta) && this.instances.get(key) === existing ? existing : undefined;
			}
			// An alias or replacement may share the path. Record what was seen, but
			// do not read its auxiliary state, schedule work or acquire its lease.
			if (!matches(meta)) return undefined;
			// Never repurpose another child session's outstanding references.
			const same = existing && this.sameInstance(existing.meta, meta);
			if (existing && !same) this.instances.delete(key);
			// Only an exact lookup or list can retry an exhausted generation.
			if ((source === "automatic" || source === "suffix") && this.discoveryRetry.skipExhausted(key, meta, same === true)) {
				return undefined;
			}
			// An unclassified storage failure must not authorize a different match.
			if (!same) this.discoveryRetry.reserveIdentity(key, meta);
			const instance = this.load(dir, meta, attempt.read, same ? existing : undefined);
			if (!instance && same && this.instances.get(key) === existing) this.instances.delete(key);
			return instance;
		}, source === "exact" || source === "suffix", attempt.verified);
	}

	private sameInstance(a: InstanceMeta, b: InstanceMeta): boolean {
		return a.id === b.id && a.sessionId === b.sessionId;
	}

	private reconcileDiscoveredReadIntent(key: string, dir: string, meta: InstanceMeta) {
		const saved = reconcileReadIntent(dir, meta, "probe");
		if (!saved) this.discoveryRetry.noteInvalidKeptRead(key);
		return saved;
	}

	private load(
		dir: string,
		snapshot: InstanceMeta,
		readIdentity: (dir: string) => InstanceMeta | undefined,
		existing?: Instance,
	): Instance | undefined {
		const key = canonicalId(snapshot.id);
		if (existing) this.invalidateForeignResult(existing);
		if (this.mainSession) {
			try {
				if (resumeLegacyMainSessionMove(this.mainSession, snapshot)) this.discoveryRetry.forgetLegacyPath("v2", key);
			} catch (error) {
				if (error instanceof PendingLegacyMoveError) {
					this.discoveryRetry.rememberLegacyMailbox({ layout: "v2", key, name: key, id: snapshot.id, state: error.state });
				}
				throw error;
			}
		}
		// Fail on a broken auxiliary journal before electing a writer. The raw
		// identity is already registered or reserved independently of that journal.
		if (readKeptReadIntent(dir, snapshot, "probe") === null) {
			this.discoveryRetry.noteInvalidKeptRead(key);
			return existing;
		}
		let bindingLost = false;
		let identityReady = false;
		const revalidate = () => {
			if (bindingLost) return undefined;
			identityReady = false;
			const current = readIdentity(dir);
			if (!current) {
				bindingLost = !this.discoveryRetry.hasObservedId(key, snapshot.id);
				return undefined;
			}
			if (!this.sameInstance(current, snapshot)) {
				bindingLost = true;
				// Do not reconcile the replacement under the snapshot's opportunity.
				// Its own generation decides whether it can rejoin the queue.
				this.discoveryRetry.defer(key, current);
				return undefined;
			}
			const saved = this.reconcileDiscoveredReadIntent(key, dir, current);
			identityReady = saved !== undefined;
			return saved;
		};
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
			const observed = readForeignResult(dir, revalidate);
			if (bindingLost) return undefined;
			instance.meta = observed.meta ?? snapshot;
			instance.foreignOwner = claim.foreignOwner;
			if (observed.state === "unavailable") {
				this.invalidateForeignResult(instance);
			} else {
				instance.foreignResultUnavailable = undefined;
				instance.finalOutput = observed.result ?? "";
			}
		} else {
			const { lease } = claim;
			let loaded = false;
			try {
				// The observed owner may have updated or deleted this incarnation before releasing.
				const saved = revalidate();
				if (!saved) return bindingLost ? undefined : existing;
				let { meta } = saved;
				lease.bindDirectory(dir);
				recoverDropHistoryWitness(leaseDir, lease);
				const keep = recoverKeepHandoff(dir, meta);
				recoverDispatch(dir, meta);
				recoverAbortedRun(dir, meta, true);
				const terminal = meta.status === "running" ? readTerminalResult(dir, meta) : undefined;
				const result = terminal ? terminal.output : readResult(dir, meta);
				if (terminal) {
					meta = terminalResultMeta(meta, terminal);
				} else if (meta.status === "running") {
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
				instance.foreignResultUnavailable = undefined;
				if (keep?.confirmOnly && meta.status === "kept") {
					// A crash between the final barrier and the foreground check
					// leaves the same conditional record as a successful cold keep.
					// Re-run the barrier and validate it rather than guessing which.
					try {
						restoreKeepReader(dir, keep);
						syncKeepAck(dir);
						verifyAckWitness(dir, keep);
						verifyKeptHistory(dir, meta.sessionId, { cwd: meta.cwd, pin: keep.historyPin, flush: false, allowClaim: false });
						this.completedKeeps.set(instance, keep);
					} catch { this.pendingKeeps.set(instance, keep); }
					finally { releaseKeptHistoryPin(keep.historyPin); keep.historyPin.held = undefined; }
				} else if (keep) this.pendingKeeps.set(instance, keep);
				if (saved.pendingKeptRead) this.pendingKeptReads.add(instance);
				this.leases.set(instance, lease);
				loaded = true;
			} finally {
				if (!loaded) releaseUnregisteredLease(this.sessionKey, leaseDir, lease);
			}
		}
		this.instances.set(key, instance);
		// An unreadable snapshot can preserve visibility without clearing an
		// unfinished publication's retry budget or auxiliary journal blocker.
		if (identityReady && !instance.foreignResultUnavailable) {
			this.discoveryRetry.resolved(key, instance.foreignOwner ? undefined : instance.meta);
		}
		// Receipt or cleanup work warrants a context recheck even while the body
		// is unreadable. Queue the registered row without resolving its retry budget.
		if (instance.foreignOwner && (instance.foreignOwner.writerReceiptRetry || hasTemporaryLeaseCleanup(leaseDir))) {
			this.discoveryRetry.deferRegistered(key, instance.meta);
		}
		// Discovery may first succeed on list, an exact lookup, or a handoff. Stage
		// an owned unchecked recovery or unread body; the context projection deduplicates the notice.
		if (!instance.foreignOwner && needsRecoveryReminder(instance.meta)) this.onDiscoveredUnread?.(instance);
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
