import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { finishRecordBarrier, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import { META_FILE, readStoredMeta } from "./mailbox-meta.ts";
import type { Instance, InstanceMeta, InstancePool } from "./pool.ts";
import { startRunTiming } from "./timing.ts";

const JOURNAL = ".dispatch";
export const DISPATCH_EPOCH = ".dispatch-epoch";
const RUN = "run.json";
const MAILBOXES = ["output.json", "result.md"] as const;
const DISPATCH_ID = /^[a-f0-9-]{36}$/;

interface Journal {
	sessionId: string;
	dispatchId: string;
	// Absent only in legacy journals. Null identifies the first dispatch.
	previousDispatchId?: string | null;
}

interface FailedDispatch {
	previous: InstanceMeta;
	next: InstanceMeta & { dispatchId: string };
	epochPublished: boolean;
}

const failedDispatches = new WeakMap<Instance, FailedDispatch>();
const rolledBackFirstEpochs = new WeakMap<Instance, string>();

export function hasFailedDispatch(instance: Instance): boolean {
	return failedDispatches.has(instance);
}

export function rolledBackFirstDispatchEpoch(instance: Instance): string | undefined {
	return rolledBackFirstEpochs.get(instance);
}

/** The epoch is a regular file containing the exact ID of the rolled-back run. */
export function matchesDispatchEpoch(dir: string, expected: string | undefined): boolean {
	const file = path.join(dir, DISPATCH_EPOCH);
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	return expected === undefined ? !entry : entry?.isFile() === true && fs.readFileSync(file).equals(Buffer.from(expected));
}

/** Undefined means no journal; null means it was invalid or moved during the observation. */
function readJournal(journal: string, sessionId: string): Journal | null | undefined {
	const stat = fs.lstatSync(journal, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isDirectory()) return null;
	try {
		const file = path.join(journal, RUN);
		if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return null;
		const record = JSON.parse(fs.readFileSync(file, "utf8")) as Journal | null;
		const previous = record?.previousDispatchId;
		return record?.sessionId === sessionId && typeof record.dispatchId === "string" && DISPATCH_ID.test(record.dispatchId) &&
			(previous === undefined || previous === null || (typeof previous === "string" && DISPATCH_ID.test(previous))) ? record : null;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "EISDIR" || error instanceof SyntaxError) return null;
		throw error;
	}
}

/** Read the epoch before the journal. Once the new epoch is visible, the journal
 * is already published (or fully recovered), so a rollback cannot hide a move. */
export function observeDispatch(dir: string, meta: InstanceMeta): { epoch: string | undefined; pending: boolean } {
	let epoch: string | undefined;
	try {
		epoch = fs.readFileSync(path.join(dir, DISPATCH_EPOCH), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const journal = readJournal(path.join(dir, JOURNAL), meta.sessionId);
	return { epoch, pending: journal === null || (journal !== undefined && journal.dispatchId !== meta.dispatchId) };
}

function sameDispatch(a: InstanceMeta | undefined, b: InstanceMeta): boolean {
	return a?.id === b.id && a.sessionId === b.sessionId && a.createdAt === b.createdAt &&
		a.dispatchId === b.dispatchId && a.runStartedAt === b.runStartedAt;
}

function syncDispatchRecord(dir: string, expected: InstanceMeta): string {
	const file = path.join(dir, META_FILE);
	if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() || !sameDispatch(readStoredMeta(dir)?.meta, expected)) {
		throw new Error(`Cannot confirm the metadata deciding the dispatch journal: ${dir}`);
	}
	syncFile(file);
	return file;
}

function sealDispatchDecision(dir: string, expected: InstanceMeta): void {
	const file = syncDispatchRecord(dir, expected);
	syncCacheDirectories(dir);
	finishRecordBarrier(file);
}

function sealJournal(journal: string): void {
	// Flushing bottom-up covers both sides of moves between the journal and its
	// parent. The existing deciding record is the same-device Darwin barrier.
	syncCacheDirectories(journal);
	finishRecordBarrier(path.join(journal, RUN));
}

function finishJournal(dir: string, journal: string, rollback: boolean): void {
	if (rollback) {
		for (const name of MAILBOXES) {
			const backup = path.join(journal, name);
			const saved = fs.lstatSync(backup, { throwIfNoEntry: false });
			if (!saved) continue;
			const original = path.join(dir, name);
			if (!saved.isFile() || fs.lstatSync(original, { throwIfNoEntry: false })) {
				throw new Error(`Cannot safely restore staged mailbox: ${backup}`);
			}
			syncFile(backup);
			fs.renameSync(backup, original);
		}
		sealJournal(journal);
	}
	// Retire the complete record before reclaiming it. Do not start rm until
	// the name change is durable, or replay could find a partial live journal.
	const retired = path.join(dir, `.dispatch-retired-${randomUUID()}`);
	fs.renameSync(journal, retired);
	syncCacheDirectories(dir);
	finishRecordBarrier(path.join(retired, RUN));
	try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* Inert; removed with the instance. */ }
}

/** Resolve an interrupted transaction before reading mailboxes or staging another run. */
export function recoverDispatch(dir: string, meta: InstanceMeta): string | undefined {
	const journal = path.join(dir, JOURNAL);
	const run = readJournal(journal, meta.sessionId);
	if (run === undefined) return;
	if (run === null) throw new Error(`Invalid dispatch journal: ${journal}`);
	const rollback = meta.dispatchId !== run.dispatchId;
	if (rollback && run.previousDispatchId !== undefined && run.previousDispatchId !== (meta.dispatchId ?? null)) {
		throw new Error(`Dispatch journal does not belong to the current run: ${journal}`);
	}
	// Visibility alone does not prove that the deciding metadata will survive.
	sealDispatchDecision(dir, meta);
	finishJournal(dir, journal, rollback);
	return rollback ? run.dispatchId : undefined;
}

function recoverOwnedDispatch(instance: Instance, saved: InstanceMeta, failed: FailedDispatch): void {
	const rolledBack = recoverDispatch(instance.dir, saved);
	if (saved.dispatchId === failed.next.dispatchId) {
		rolledBackFirstEpochs.delete(instance);
	} else if (failed.epochPublished && rolledBack === failed.next.dispatchId &&
		failed.previous.dispatchId === undefined && failed.previous.runStartedAt === undefined) {
		// The read fence survives rollback. Only this instance's successful
		// rollback can make that exact epoch compatible with an empty reservation.
		rolledBackFirstEpochs.set(instance, rolledBack);
	}
	failedDispatches.delete(instance);
}

/** Reconcile a failed live dispatch only after the caller verifies its lease.
 * The returned metadata, if any, is a committed run whose prompt was not sent. */
export function recoverFailedDispatch(instance: Instance): InstanceMeta | undefined {
	const failed = failedDispatches.get(instance);
	if (!failed) return;
	const { dir } = instance;
	const saved = readStoredMeta(dir)?.meta;
	if (!saved || (!sameDispatch(saved, failed.previous) && !sameDispatch(saved, failed.next))) {
		throw new Error(`Cannot determine the failed dispatch's current metadata: ${dir}`);
	}
	sealDispatchDecision(dir, saved);
	recoverOwnedDispatch(instance, saved, failed);
	return saved.dispatchId === failed.next.dispatchId ? saved : undefined;
}

/** Commit a new run only after its previous mailbox can be retired. No awaits inside the lease. */
export function commitDispatch(pool: InstancePool, instance: Instance, next: InstanceMeta): void {
	pool.assertOwned(instance);
	if (failedDispatches.has(instance)) throw new Error("The previous dispatch requires lease recovery before another dispatch.");
	const { dir, meta: previous } = instance;
	if (next.id !== previous.id || next.sessionId !== previous.sessionId || next.createdAt !== previous.createdAt) {
		throw new Error("Dispatch cannot replace its instance or session identity.");
	}
	recoverDispatch(dir, previous);
	// The staged journal's first directory/device barrier also seals the
	// previous metadata. Up to that point no discoverable paths are changed.
	syncDispatchRecord(dir, previous);
	const dispatchId = randomUUID();
	const committed = { ...next, dispatchId, resultSuppressed: undefined, abortConfirmed: undefined };
	const failed = { previous, next: committed, epochPublished: false };
	const journal = path.join(dir, JOURNAL);
	const staging = path.join(dir, `.dispatch-stage-${dispatchId}`);
	fs.mkdirSync(staging, { mode: 0o700 });
	try {
		const options = { flag: "wx", mode: 0o600 };
		const run: Journal = { sessionId: next.sessionId, dispatchId, previousDispatchId: previous.dispatchId ?? null };
		fs.writeFileSync(path.join(staging, RUN), JSON.stringify(run), options);
		fs.writeFileSync(path.join(staging, DISPATCH_EPOCH), dispatchId, options);
		syncFile(path.join(staging, RUN));
		syncFile(path.join(staging, DISPATCH_EPOCH));
		sealJournal(staging);
		fs.renameSync(staging, journal);
		// No mailbox or epoch moves until the recovery record is durable.
		sealJournal(journal);
		// Unlike the journal, this fence survives rollback. A read bracketed by
		// two absent journals can still detect a move-and-restore in between.
		fs.renameSync(path.join(journal, DISPATCH_EPOCH), path.join(dir, DISPATCH_EPOCH));
		failed.epochPublished = true;
		for (const name of MAILBOXES) {
			const original = path.join(dir, name);
			const stat = fs.lstatSync(original, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isFile()) throw new Error(`Previous mailbox entry is not a file: ${name}`);
			syncFile(original);
			fs.renameSync(original, path.join(journal, name));
		}
		sealJournal(journal);
		startRunTiming(committed);
		// The pool durably publishes metadata before releasing old keep state.
		pool.commitDispatchMeta(instance, committed);
	} catch (error) {
		failedDispatches.set(instance, failed);
		try {
			// A metadata write can throw after replacement. Only a positively
			// identified previous dispatch permits rollback; never put its body
			// under new or unreadable metadata. Leave the journal for lease recovery.
			if (sameDispatch(readStoredMeta(dir)?.meta, previous)) {
				recoverOwnedDispatch(instance, previous, failed);
			}
		} catch (recoveryError) {
			throw new AggregateError([error, recoveryError], "Dispatch failed and its previous mailbox could not be restored yet.");
		}
		throw error;
	} finally {
		try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* Only our private staging path. */ }
	}
	rolledBackFirstEpochs.delete(instance);
	try { finishJournal(dir, journal, false); } catch { /* The next recovery or dispatch can finish cleanup. */ }
}
