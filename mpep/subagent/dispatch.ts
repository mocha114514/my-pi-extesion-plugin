import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Instance, InstanceMeta, InstancePool } from "./pool.ts";
import { startRunTiming } from "./timing.ts";

const JOURNAL = ".dispatch";
const EPOCH = ".dispatch-epoch";
const MAILBOXES = ["output.json", "result.md"] as const;

/** Undefined means no journal; null means it was invalid or moved during the observation. */
function readDispatchId(journal: string, sessionId: string): string | null | undefined {
	const stat = fs.lstatSync(journal, { throwIfNoEntry: false });
	if (!stat) return undefined;
	if (!stat.isDirectory()) return null;
	try {
		const record = JSON.parse(fs.readFileSync(path.join(journal, "run.json"), "utf8")) as {
			sessionId?: string;
			dispatchId?: string;
		} | null;
		return record?.sessionId === sessionId && typeof record.dispatchId === "string" &&
			/^[a-f0-9-]{36}$/.test(record.dispatchId) ? record.dispatchId : null;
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
		epoch = fs.readFileSync(path.join(dir, EPOCH), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const dispatchId = readDispatchId(path.join(dir, JOURNAL), meta.sessionId);
	return { epoch, pending: dispatchId !== undefined && dispatchId !== meta.dispatchId };
}

/** Resolve an interrupted transaction before reading mailboxes or staging another run. */
export function recoverDispatch(dir: string, meta: InstanceMeta): void {
	const journal = path.join(dir, JOURNAL);
	const dispatchId = readDispatchId(journal, meta.sessionId);
	if (dispatchId === undefined) return;
	if (dispatchId === null) throw new Error(`Invalid dispatch journal: ${journal}`);
	if (meta.dispatchId !== dispatchId) {
		// Metadata still names the previous run. Restore only entries actually moved;
		// recovery can be retried if interrupted between these renames.
		for (const name of MAILBOXES) {
			const backup = path.join(journal, name);
			const saved = fs.lstatSync(backup, { throwIfNoEntry: false });
			if (!saved) continue;
			if (!saved.isFile()) throw new Error(`Invalid staged mailbox: ${backup}`);
			fs.renameSync(backup, path.join(dir, name));
		}
	}
	// Remove the entire discoverable journal in one rename. A crash or partial rm
	// during cleanup must not leave a journal without its deciding record.
	const retired = path.join(dir, `.dispatch-retired-${randomUUID()}`);
	fs.renameSync(journal, retired);
	try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* Inert; removed with the instance. */ }
}

/** Commit a new run only after its previous mailbox can be retired. No awaits inside the lease. */
export function commitDispatch(pool: InstancePool, instance: Instance, next: InstanceMeta): void {
	pool.assertOwned(instance);
	const previous = instance.meta;
	if (next.id !== previous.id || next.sessionId !== previous.sessionId) {
		throw new Error("Dispatch cannot replace its instance or session identity.");
	}
	recoverDispatch(instance.dir, previous);
	const dispatchId = randomUUID();
	const committed = { ...next, dispatchId, resultSuppressed: undefined, abortConfirmed: undefined };
	const journal = path.join(instance.dir, JOURNAL);
	const staging = path.join(instance.dir, `.dispatch-stage-${dispatchId}`);
	fs.mkdirSync(staging);
	try {
		const options = { flag: "wx", mode: 0o600 };
		fs.writeFileSync(path.join(staging, "run.json"), JSON.stringify({ sessionId: next.sessionId, dispatchId }), options);
		fs.writeFileSync(path.join(staging, EPOCH), dispatchId, options);
		fs.renameSync(staging, journal);
	} finally {
		try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* Only our private staging path. */ }
	}

	try {
		// Unlike the journal, this fence survives rollback. A read bracketed by
		// two absent journals can still detect a move-and-restore in between.
		fs.renameSync(path.join(journal, EPOCH), path.join(instance.dir, EPOCH));
		for (const name of MAILBOXES) {
			const original = path.join(instance.dir, name);
			const stat = fs.lstatSync(original, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isFile()) throw new Error(`Previous mailbox entry is not a file: ${name}`);
			fs.renameSync(original, path.join(journal, name));
		}
		startRunTiming(committed);
		pool.commitDispatchMeta(instance, committed);
	} catch (error) {
		try {
			recoverDispatch(instance.dir, previous);
		} catch (recoveryError) {
			throw new AggregateError([error, recoveryError], "Dispatch failed and its previous mailbox could not be restored yet.");
		}
		throw error;
	}
	try { recoverDispatch(instance.dir, committed); } catch { /* The next recovery or dispatch can finish cleanup. */ }
}
