import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { finishRecordBarrier, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import { META_FILE, readStoredMeta } from "./mailbox-meta.ts";
import type { Instance, InstanceMeta, InstancePool } from "./pool.ts";
import {
	createStartupFile, matchesStartupArtifactDirectory, matchesStartupFile, recordMovedStartupFile, startupDirectoryAt, type StartupFileRecord,
} from "./startup-artifacts.ts";
import { matchesStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";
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
	first?: FirstJournal;
}

interface FirstJournal {
	identity: StartupDirectoryStamp;
	files: Map<string, StartupFileRecord>;
	epoch: StartupFileRecord;
	retired?: string;
	sealed?: true;
}

const failedDispatches = new WeakMap<Instance, FailedDispatch>();
const rolledBackFirstEpochs = new WeakMap<Instance, StartupFileRecord>();

export function hasFailedDispatch(instance: Instance): boolean {
	return failedDispatches.has(instance);
}

/** Only the exact fence published by this reservation can survive startup rollback. */
export function matchesRollbackDispatchEpoch(instance: Instance): boolean {
	const file = path.join(instance.dir, DISPATCH_EPOCH);
	const expected = rolledBackFirstEpochs.get(instance);
	return expected ? matchesStartupFile(file, expected) : !fs.lstatSync(file, { throwIfNoEntry: false });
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

function finishFirstRetirement(dir: string, first: FirstJournal): void {
	const retired = first.retired!;
	const assertDirectory = () => {
		const stat = fs.lstatSync(retired, { bigint: true, throwIfNoEntry: false });
		if (!stat?.isDirectory() || !matchesStartupDirectory(first.identity, stat)) {
			throw new Error(`Retired first dispatch directory changed: ${retired}`);
		}
	};
	assertDirectory();
	if (!first.sealed) {
		if (!matchesStartupArtifactDirectory(retired, first.identity, first.files)) {
			throw new Error(`Retired first dispatch contents changed: ${retired}`);
		}
		syncCacheDirectories(dir);
		finishRecordBarrier(path.join(retired, RUN));
		first.sealed = true;
	}
	// A retry may see a partially removed journal. Never recursively remove
	// a directory that could have acquired an unrecognized entry.
	for (const name of fs.readdirSync(retired)) {
		const file = path.join(retired, name);
		const record = first.files.get(name);
		if (!record || !matchesStartupFile(file, record)) throw new Error(`Unrecognized retired first dispatch entry: ${file}`);
	}
	for (const [name, record] of first.files) {
		assertDirectory();
		const file = path.join(retired, name);
		if (!fs.lstatSync(file, { throwIfNoEntry: false })) continue;
		if (!matchesStartupFile(file, record)) throw new Error(`Retired first dispatch entry changed: ${file}`);
		fs.unlinkSync(file);
	}
	assertDirectory();
	fs.rmdirSync(retired);
}

function finishJournal(dir: string, journal: string, rollback: boolean, first?: FirstJournal): void {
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
	if (first) {
		if (!matchesStartupArtifactDirectory(journal, first.identity, first.files) ||
			fs.lstatSync(retired, { throwIfNoEntry: false })) throw new Error("Cannot authenticate the first dispatch journal for retirement.");
		first.retired = retired;
	}
	fs.renameSync(journal, retired);
	if (first) return finishFirstRetirement(dir, first);
	syncCacheDirectories(dir);
	finishRecordBarrier(path.join(retired, RUN));
	try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* Inert; removed with the instance. */ }
}

/** Resolve an interrupted transaction before reading mailboxes or staging another run. */
export function recoverDispatch(dir: string, meta: InstanceMeta): string | undefined {
	return reconcileJournal(dir, meta);
}

function recordPublishedFirstEpoch(dir: string, first: FirstJournal): void {
	first.epoch = recordMovedStartupFile(path.join(dir, DISPATCH_EPOCH), first.epoch);
	first.files.delete(DISPATCH_EPOCH);
}

function reconcileJournal(dir: string, meta: InstanceMeta, first?: FirstJournal): string | undefined {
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
	if (rollback && first && first.files.has(DISPATCH_EPOCH) &&
		!fs.lstatSync(path.join(journal, DISPATCH_EPOCH), { throwIfNoEntry: false })) {
		// The rename can have published even if its caller never observed success.
		recordPublishedFirstEpoch(dir, first);
	}
	finishJournal(dir, journal, rollback, rollback ? first : undefined);
	return rollback ? run.dispatchId : undefined;
}

function recoverOwnedDispatch(instance: Instance, saved: InstanceMeta, failed: FailedDispatch): void {
	const { dir } = instance;
	const first = failed.first;
	let rolledBack: string | undefined;
	if (first?.retired && fs.lstatSync(first.retired, { throwIfNoEntry: false })) {
		if (saved.dispatchId === failed.next.dispatchId || fs.lstatSync(path.join(dir, JOURNAL), { throwIfNoEntry: false })) {
			throw new Error("Cannot reconcile the retired first dispatch with the current journal decision.");
		}
		finishFirstRetirement(dir, first);
		rolledBack = failed.next.dispatchId;
	} else {
		rolledBack = reconcileJournal(dir, saved, first);
		// rmdir may have finished before its failure was observed. A sealed
		// retirement and absent live journal still identify that exact rollback.
		if (rolledBack === undefined && first?.sealed && saved.dispatchId !== failed.next.dispatchId) rolledBack = failed.next.dispatchId;
	}
	if (saved.dispatchId === failed.next.dispatchId) {
		rolledBackFirstEpochs.delete(instance);
	} else if (first && rolledBack === failed.next.dispatchId && !first.files.has(DISPATCH_EPOCH)) {
		// The read fence survives rollback, with the identity captured before publication.
		rolledBackFirstEpochs.set(instance, first.epoch);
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
	const failed: FailedDispatch = { previous, next: committed };
	const journal = path.join(dir, JOURNAL);
	const staging = path.join(dir, `.dispatch-stage-${dispatchId}`);
	fs.mkdirSync(staging, { mode: 0o700 });
	try {
		const run: Journal = { sessionId: next.sessionId, dispatchId, previousDispatchId: previous.dispatchId ?? null };
		const runFile = createStartupFile(path.join(staging, RUN), JSON.stringify(run));
		const epochFile = createStartupFile(path.join(staging, DISPATCH_EPOCH), dispatchId);
		const firstFiles = new Map([[RUN, runFile], [DISPATCH_EPOCH, epochFile]]);
		if (previous.dispatchId === undefined && previous.runStartedAt === undefined) {
			const identity = startupDirectoryAt(staging);
			if (!identity) throw new Error("Cannot authenticate the newly staged first dispatch journal.");
			failed.first = { identity, files: firstFiles, epoch: epochFile };
		}
		syncFile(path.join(staging, RUN));
		syncFile(path.join(staging, DISPATCH_EPOCH));
		sealJournal(staging);
		fs.renameSync(staging, journal);
		// No mailbox or epoch moves until the recovery record is durable.
		sealJournal(journal);
		// Unlike the journal, this fence survives rollback. A read bracketed by
		// two absent journals can still detect a move-and-restore in between.
		fs.renameSync(path.join(journal, DISPATCH_EPOCH), path.join(dir, DISPATCH_EPOCH));
		if (failed.first) recordPublishedFirstEpoch(dir, failed.first);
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
