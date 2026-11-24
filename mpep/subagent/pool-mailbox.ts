import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { DISPATCH_EPOCH, matchesRollbackDispatchEpoch } from "./dispatch.ts";
import { DropStorage, finishRecordBarrier, publishDurable, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import { isOwnedPreflightAsset } from "./extension-preflight-assets.ts";
import { assertCompletedKeepSource, type PendingKeep } from "./keep-handoff.ts";
import type { InstanceLease } from "./lease.ts";
import { KEPT_READ_FILE, META_FILE, readKeptReadIntent, readStoredMeta, type InstanceMeta, type KeptReadIntent } from "./mailbox-meta.ts";
import { OUTPUT_FILE, RESULT_FILE, TERMINAL_FILE, readResult, readTerminalResult, resultSuppressed } from "./mailbox-result.ts";
import type { Instance } from "./pool.ts";
import { recoveryMailbox } from "./retired-pools.ts";
import { pinKeptHistory, releaseKeepReader, verifyKeptHistory, type KeptHistoryPin } from "./spawn-policy.ts";
import { createStartupFile, isOwnedStartupArtifact, matchesStartupFile, recordStartupFile } from "./startup-artifacts.ts";
import { stampStartupDirectory } from "./startup-directory.ts";

export function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException).code;
}

export function statEntry(entry: string): fs.Stats | undefined {
	return fs.lstatSync(entry, { throwIfNoEntry: false });
}

export type DispatchIdentity = Pick<InstanceMeta, "id" | "sessionId" | "dispatchId" | "runStartedAt">;

export function dispatchIdentity({ id, sessionId, dispatchId, runStartedAt }: InstanceMeta): DispatchIdentity {
	return { id, sessionId, dispatchId, runStartedAt };
}

export function sameDispatch(a: DispatchIdentity, b: DispatchIdentity): boolean {
	return a.id === b.id && a.sessionId === b.sessionId && a.dispatchId === b.dispatchId && a.runStartedAt === b.runStartedAt;
}

export function needsRecoveryReminder(meta: InstanceMeta): boolean {
	return meta.readMailbox !== recoveryMailbox(meta) && (meta.unread === true || meta.status === "recovered");
}

/** Exclusive creation, without a later dispatch or writer, is only a candidate.
 * Recheck the physical directory and exact original metadata before abandoning it. */
export function initialMailboxProof(instance: Instance): string | undefined {
	const { meta, dir } = instance;
	if (meta.status !== "recovered" || meta.dispatchId !== undefined || meta.runStartedAt !== undefined ||
		meta.unread || meta.readMailbox !== undefined || meta.resultSuppressed || instance.finalOutput) return undefined;
	const entry = fs.lstatSync(dir, { bigint: true, throwIfNoEntry: false });
	const identity = entry?.isDirectory() && stampStartupDirectory(entry);
	if (!identity) return undefined;
	// Names and even matching bytes do not establish ownership of an artifact.
	// The lease, metadata and dispatch epoch have their own checks below or at admission.
	if (fs.readdirSync(dir).some(name => ![META_FILE, "owner.lock", DISPATCH_EPOCH].includes(name) &&
		!isOwnedStartupArtifact(instance, name) && !isOwnedPreflightAsset(instance, name))) return undefined;
	if (!matchesRollbackDispatchEpoch(instance)) return undefined;
	const stored = readStoredMeta(dir);
	if (!stored || !stored.bytes.equals(Buffer.from(metaText(meta)))) return undefined;
	return `${JSON.stringify(identity)}:${createHash("sha256").update(stored.bytes).digest("hex")}`;
}

/** Rollback may reuse only a marker it actually created. Publish the complete
 * file without replacing a name that appeared while preparing the drop. */
export class StartupRollbackStorage extends DropStorage {
	constructor(private readonly instance: Instance) { super(); }

	override async publishAnchor(file: string, text: string): Promise<void> {
		const dir = path.dirname(file);
		const temporary = path.join(dir, `.startup-anchor-${randomUUID()}.tmp`);
		const record = createStartupFile(temporary, text);
		try {
			syncFile(temporary);
			if (!matchesStartupFile(temporary, record)) throw new Error("Startup rollback anchor changed before publication.");
			fs.linkSync(temporary, file);
			recordStartupFile(this.instance, file, record);
		} finally {
			if (matchesStartupFile(temporary, record)) fs.unlinkSync(temporary);
		}
		await this.sync(dir);
		if (!matchesStartupFile(file, record)) throw new Error("Startup rollback anchor changed during publication.");
		finishRecordBarrier(file);
	}
}

/** Resolve only the parent. Resolving the file itself could turn a symlink
 * into a seemingly valid receipt, or fail when Pi has not flushed a file yet. */
export function writerSessionFile(instance: Instance, sessionFile: string | undefined, authenticated: boolean): string {
	// Without a nonempty receipt, the writer's normal filename is still required.
	// Otherwise the receipt itself authenticates the exact (possibly nonstandard) name.
	if (typeof sessionFile !== "string" || !path.isAbsolute(sessionFile) ||
		!(authenticated ? sessionFile.endsWith(".jsonl") : sessionFile.endsWith(`_${instance.meta.sessionId}.jsonl`))) {
		throw new Error(`The original writer did not report the session file for "${instance.meta.id}".`);
	}
	// Native realpath resolves normal Windows aliases without merging distinct case-sensitive directories.
	if (fs.realpathSync.native(path.dirname(sessionFile)) !== fs.realpathSync.native(instance.dir)) {
		throw new Error(`The original writer's session file is outside the mailbox for "${instance.meta.id}".`);
	}
	return path.join(instance.dir, path.basename(sessionFile));
}

export function assertWarmKeepSource(instance: Instance, receipt: PendingKeep, file: string): void {
	if (receipt.proof) return assertCompletedKeepSource(instance.dir, receipt, file);
	// Pi may have assigned a filename but never flushed it. An empty receipt
	// permits that original in-memory session, not an unbound on-disk file.
	if (!receipt.freezeEmpty || statEntry(file)) throw new Error("The empty keep receipt cannot authenticate the writer's session file.");
	verifyKeptHistory(instance.dir, receipt.meta.sessionId, {
		pin: receipt.historyPin, flush: false, allowClaim: false,
	});
}

function syncOptionalKeepFile(file: string): boolean {
	const stat = statEntry(file);
	if (!stat) return false;
	if (!stat.isFile()) throw new Error(`Invalid subagent keep payload: ${file}`);
	const fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r");
	try { fs.fsyncSync(fd); }
	finally { releaseKeepReader(fd); }
	return true;
}

/** Flush payload bytes before the metadata barrier seals their names and the original directory. */
export function syncKeepFiles(instance: Instance, fallbackCwd?: string): KeptHistoryPin {
	const { dir, meta } = instance;
	if (!resultSuppressed(meta)) {
		const terminal = readTerminalResult(dir, meta);
		if (terminal) {
			// A checkpoint owns this dispatch, even if its result is empty. Loose
			// files are only a legacy fallback and need not be made durable here.
			if (!syncOptionalKeepFile(path.join(dir, TERMINAL_FILE)) ||
				!isDeepStrictEqual(readTerminalResult(dir, meta), terminal) || terminal.output !== (instance.finalOutput || undefined)) {
				throw new Error(`The recorded terminal result for "${meta.id}" changed.`);
			}
		} else {
			const savedResult = syncOptionalKeepFile(path.join(dir, RESULT_FILE));
			if (meta.hasStructuredOutput) syncOptionalKeepFile(path.join(dir, OUTPUT_FILE));
			if (!savedResult && instance.finalOutput && readResult(dir, meta) !== instance.finalOutput) {
				throw new Error(`The recorded result for "${meta.id}" is missing.`);
			}
		}
	}
	return pinKeptHistory(dir, meta.sessionId, meta.cwd, fallbackCwd, meta.startupDirectory);
}

export function metaText(meta: InstanceMeta): string {
	return `${JSON.stringify(meta, null, 2)}\n`;
}

/** Never mkdir here: a late callback must not bring a deleted instance back. */
export function writeAtomic(dir: string, file: string, text: string): void {
	const temporary = path.join(dir, `.${file}.${randomUUID()}.tmp`);
	const fd = fs.openSync(temporary, "wx", 0o600);
	try {
		try { fs.writeFileSync(fd, text, "utf8"); }
		finally { fs.closeSync(fd); }
		fs.renameSync(temporary, path.join(dir, file));
	} finally {
		try { fs.unlinkSync(temporary); } catch { /* Never touch another writer's name. */ }
	}
}

/** The witness protects unread until a check, not keep or retirement, commits the read. */
export class KeptReads {
	private readonly pending = new WeakSet<Instance>();
	private readonly sealed = new WeakMap<Instance, string>();

	has(instance: Instance): boolean { return this.pending.has(instance); }
	add(instance: Instance): void { this.pending.add(instance); }
	delete(instance: Instance): void {
		this.pending.delete(instance);
		this.sealed.delete(instance);
	}

	commit(instance: Instance, lease: InstanceLease, mailbox: string, stamp: (meta: InstanceMeta) => InstanceMeta): void {
		const file = path.join(instance.dir, KEPT_READ_FILE);
		const metaFile = path.join(instance.dir, META_FILE);
		try {
			if (!statEntry(metaFile)?.isFile()) throw new Error(`Invalid subagent storage record: ${metaFile}`);
			const saved = readStoredMeta(instance.dir);
			if (!saved || saved.meta.status !== "kept" || !sameDispatch(instance.meta, saved.meta) ||
				recoveryMailbox(saved.meta) !== mailbox) throw new Error("The kept mailbox changed before the read could commit.");
			const { meta, bytes } = saved;
			const intent = readKeptReadIntent(instance.dir, meta);
			const digest = intent?.readMetaSha256;
			let committed: InstanceMeta;
			if (digest && meta.unread === false && meta.readMailbox === mailbox &&
				createHash("sha256").update(bytes).digest("hex") === digest) {
				this.pending.add(instance);
				if (this.sealed.get(instance) !== digest) {
					// Matching bytes prove publication, not its barrier. Seal the
					// existing record rather than replacing a proven candidate.
					lease.assertDirectory(instance.dir);
					syncFile(metaFile);
					syncCacheDirectories(instance.dir);
					finishRecordBarrier(metaFile);
					this.sealed.set(instance, digest);
				}
				committed = meta;
			} else {
				this.sealed.delete(instance);
				committed = stamp({ ...meta, unread: false, readMailbox: mailbox });
				const text = metaText(committed);
				const readMetaSha256 = createHash("sha256").update(text).digest("hex");
				const witness: KeptReadIntent = {
					version: 1, sessionId: meta.sessionId, mailbox,
					previousReadMailbox: intent ? intent.previousReadMailbox : meta.readMailbox,
					readMetaSha256,
				};
				publishDurable(file, `${JSON.stringify(witness)}\n`, () => this.pending.add(instance));
				this.pending.add(instance);
				lease.assertDirectory(instance.dir);
				publishDurable(metaFile, text);
				this.sealed.set(instance, readMetaSha256);
			}
			fs.unlinkSync(file);
			instance.meta = committed;
			this.delete(instance);
		} catch (error) {
			throw new Error(`Could not mark "${instance.meta.id}" as read; retry subagent_check. ${String(error)}`, { cause: error });
		}
		// Unlink is the local commit point: metadata is already durable. A
		// lost unlink after power loss may conservatively replay the unread mark.
		try { syncCacheDirectories(instance.dir); } catch { /* Do not report a failure after commit. */ }
	}
}
