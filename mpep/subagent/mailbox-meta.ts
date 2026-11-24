/** On-disk mailbox schema and read views. A provisional kept-read record is not an acknowledgement. */
import * as fs from "node:fs";
import * as path from "node:path";
import { canonicalId, type MainSessionIdentity } from "./paths.ts";
import { recoveryMailbox } from "./retired-pools.ts";
import { isStartupDirectoryStamp, type StartupDirectoryStamp } from "./startup-directory.ts";
import type { RunTiming } from "./timing.ts";

export const META_FILE = "meta.json";
export const KEPT_READ_FILE = ".kept-read.json";
export const SAFE_ID = /^[A-Za-z0-9_-]+$/;

export type InstanceStatus = "running" | "awaiting_decision" | "kept" | "recovered";

export interface InstanceMeta extends RunTiming {
	/** Recorded on creation only; old unbound mailboxes cannot acquire this identity by discovery. */
	readonly mainSession?: MainSessionIdentity;
	readonly id: string;
	agent: string;
	/** Absolute working directory, fixed at creation; absent on older metadata. */
	cwd?: string;
	/** Physical cwd from the verified spawn, available on new mailbox records. */
	startupDirectory?: StartupDirectoryStamp;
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
	/** The terminal response hit the provider token limit, including when output.json is intact. */
	outputTruncated?: true;
	/** Identifies the dispatch that committed, even when wall-clock timestamps coincide. */
	dispatchId?: string;
	/** An abort or admitted drop may revoke delivery even if the child left output on disk. */
	resultSuppressed?: true;
	/** Set only after the dispatch retired or its writer was confirmed stopped. */
	abortConfirmed?: true;
}

export interface KeptReadIntent {
	version: 1;
	sessionId: string;
	mailbox: string;
	previousReadMailbox?: string;
	/** Older intents still protect unread, but cannot identify the exact replacement. */
	readMetaSha256?: string;
}

interface StoredInstanceMeta {
	meta: InstanceMeta;
	bytes: Buffer;
}

interface DiskInstanceMeta {
	meta: InstanceMeta;
	pendingKeptRead: boolean;
}

function isTimestamp(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
}

export function isValidMeta(value: unknown): value is InstanceMeta {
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
		(r.startupDirectory === undefined || (r.cwd !== undefined && isStartupDirectoryStamp(r.startupDirectory))) &&
		(r.ownerPid === undefined || (typeof r.ownerPid === "number" && Number.isInteger(r.ownerPid) && r.ownerPid > 0 && r.ownerPid <= 0x7fffffff)) &&
		(r.ownerStartId === undefined || (typeof r.ownerStartId === "string" && r.ownerStartId.length > 0)) &&
		(r.model === undefined || typeof r.model === "string") &&
		(r.thinking === undefined || typeof r.thinking === "string") &&
		(r.unread === undefined || typeof r.unread === "boolean") &&
		(r.readMailbox === undefined || typeof r.readMailbox === "string") &&
		(r.lastError === undefined || typeof r.lastError === "string") &&
		(r.outputTruncated === undefined || r.outputTruncated === true) &&
		(r.hasStructuredOutput === undefined || typeof r.hasStructuredOutput === "boolean") &&
		(r.dispatchId === undefined || (typeof r.dispatchId === "string" && /^[a-f0-9-]{36}$/.test(r.dispatchId))) &&
		(r.resultSuppressed === undefined || r.resultSuppressed === true) &&
		(r.abortConfirmed === undefined || (r.abortConfirmed === true && r.resultSuppressed === true && r.status !== "running"))
	);
}

/** Probe mode returns null only for a malformed journal; undefined means no applicable intent. */
export function readKeptReadIntent(dir: string, meta: InstanceMeta): KeptReadIntent | undefined;
export function readKeptReadIntent(dir: string, meta: InstanceMeta, mode: "probe"): KeptReadIntent | undefined | null;
export function readKeptReadIntent(dir: string, meta: InstanceMeta, mode?: "probe"): KeptReadIntent | undefined | null {
	if (meta.status !== "kept") return undefined;
	const file = path.join(dir, KEPT_READ_FILE);
	// Discovery can isolate a malformed journal after establishing the raw ID.
	// An I/O failure is not corruption and must still reach the retry policy.
	const invalid = (cause?: unknown) => {
		if (mode === "probe") return null;
		throw new Error(`Invalid kept read intent: ${file}`, { cause });
	};
	let text: string;
	try {
		const stat = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!stat) return undefined;
		if (!stat.isFile()) return invalid();
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return undefined;
		if (code === "EISDIR") return invalid(error);
		throw error;
	}
	let intent: Partial<KeptReadIntent> | null;
	try { intent = JSON.parse(text); }
	catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		return invalid(error);
	}
	if (!intent || intent.version !== 1 || typeof intent.sessionId !== "string" || typeof intent.mailbox !== "string" ||
		(intent.previousReadMailbox !== undefined && typeof intent.previousReadMailbox !== "string") ||
		(intent.readMetaSha256 !== undefined &&
			(typeof intent.readMetaSha256 !== "string" || !/^[a-f0-9]{64}$/.test(intent.readMetaSha256)))) {
		return invalid();
	}
	// A journal removal can roll back on power loss. An old intent must never
	// change the read state of a later dispatch or of a replacement instance.
	return intent.sessionId === meta.sessionId && intent.mailbox === recoveryMailbox(meta) ? intent as KeptReadIntent : undefined;
}

type MailboxIdentity =
	| { state: "absent" | "unpublished" | "invalid" }
	| { state: "identified"; record: StoredInstanceMeta };

/** Directory existence, metadata publication, and kept-read reconciliation are
 * distinct observations. Only an ENOENT for the directory itself proves absence. */
export function probeMailboxIdentity(dir: string): MailboxIdentity {
	try {
		if (!fs.lstatSync(dir).isDirectory()) return { state: "invalid" };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "absent" };
		throw error;
	}
	try {
		const bytes = fs.readFileSync(path.join(dir, META_FILE));
		const meta: unknown = JSON.parse(bytes.toString("utf8"));
		if (isValidMeta(meta) && canonicalId(meta.id) === path.basename(dir)) {
			return { state: "identified", record: { meta, bytes } };
		}
	} catch (error) {
		const { code } = error as NodeJS.ErrnoException;
		if (code === "ENOENT") return { state: "unpublished" };
		// A directory in place of meta.json is a malformed mailbox, not a
		// transient read failure. Other I/O errors still propagate to discovery.
		if (code !== "EISDIR" && !(error instanceof SyntaxError)) throw error;
	}
	return { state: "invalid" };
}

export function readStoredMeta(dir: string): StoredInstanceMeta | undefined {
	const identity = probeMailboxIdentity(dir);
	return identity.state === "identified" ? identity.record : undefined;
}

export function readMeta(dir: string): DiskInstanceMeta | undefined {
	const saved = readStoredMeta(dir);
	return saved ? reconcileReadIntent(dir, saved.meta) : undefined;
}

/** Apply the auxiliary read journal only after its base identity has been accepted. */
export function reconcileReadIntent(dir: string, meta: InstanceMeta): DiskInstanceMeta;
export function reconcileReadIntent(dir: string, meta: InstanceMeta, mode: "probe"): DiskInstanceMeta | undefined;
export function reconcileReadIntent(dir: string, meta: InstanceMeta, mode?: "probe"): DiskInstanceMeta | undefined {
	const intent = mode ? readKeptReadIntent(dir, meta, mode) : readKeptReadIntent(dir, meta);
	if (intent === null) return undefined;
	if (intent) {
		// Even a visible read record is provisional until the intent is removed.
		meta.unread = true;
		meta.readMailbox = intent.previousReadMailbox;
	}
	return { meta, pendingKeptRead: intent !== undefined };
}
