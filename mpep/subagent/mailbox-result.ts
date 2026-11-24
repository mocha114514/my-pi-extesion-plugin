import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { observeDispatch } from "./dispatch.ts";
import type { InstanceMeta } from "./mailbox-meta.ts";
import { finishRunTiming } from "./timing.ts";

export const RESULT_FILE = "result.md";
export const OUTPUT_FILE = "output.json";
export const ABORT_FILE = ".abort.json";
export const TERMINAL_FILE = ".terminal.json";

export interface TerminalResult {
	output?: string;
	lastError?: string;
	outputTruncated?: true;
	runEndedAt?: number;
}

/** Publish the decision and body together before exposing result.md or terminal metadata. */
export function terminalResultText(meta: InstanceMeta, result: TerminalResult): string {
	return JSON.stringify({ version: 1, sessionId: meta.sessionId, dispatchId: meta.dispatchId, ...result });
}

export function readTerminalResult(dir: string, meta: InstanceMeta): TerminalResult | undefined {
	if (!meta.dispatchId || resultSuppressed(meta)) return undefined;
	let result: (TerminalResult & { version?: number; sessionId?: string; dispatchId?: string }) | null;
	const file = path.join(dir, TERMINAL_FILE);
	try {
		const entry = fs.lstatSync(file, { throwIfNoEntry: false });
		if (!entry) return undefined;
		if (!entry.isFile()) throw new Error("Invalid terminal result entry.");
		result = JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
	// A successful warm dispatch can leave the previous decision on disk until
	// this one finishes; a rolled-back dispatch still uses its original decision.
	if (!result || result.version !== 1 || result.sessionId !== meta.sessionId || result.dispatchId !== meta.dispatchId) return undefined;
	if ((result.output !== undefined && (typeof result.output !== "string" || !result.output.trim())) ||
		(result.lastError !== undefined && typeof result.lastError !== "string") ||
		(result.outputTruncated !== undefined && result.outputTruncated !== true) ||
		(result.runEndedAt !== undefined && (!Number.isSafeInteger(result.runEndedAt) || result.runEndedAt > 8.64e15 ||
			meta.runStartedAt === undefined || result.runEndedAt < meta.runStartedAt))) {
		throw new Error("Invalid terminal result for the current dispatch.");
	}
	return result;
}

export function terminalResultMeta(meta: InstanceMeta, result: TerminalResult): InstanceMeta {
	const terminal: InstanceMeta = {
		...meta,
		status: result.output === undefined ? "recovered" : "awaiting_decision",
		unread: true,
		lastError: result.lastError,
		outputTruncated: result.outputTruncated,
	};
	finishRunTiming(terminal, result.runEndedAt);
	return terminal;
}

export function recoverAbortedRun(dir: string, meta: InstanceMeta, owned: boolean): void {
	if (meta.resultSuppressed) return;
	let record: Partial<InstanceMeta> | null;
	try {
		record = JSON.parse(fs.readFileSync(path.join(dir, ABORT_FILE), "utf8"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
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

export function resultSuppressed(meta: InstanceMeta): boolean {
	return meta.resultSuppressed === true || meta.lastError === "Run aborted by the main agent; no result was produced.";
}

export function readResult(dir: string, meta: InstanceMeta): string | undefined {
	if (resultSuppressed(meta)) return undefined;
	// A current terminal decision also proves there was no output. Neither a
	// leftover result.md nor a child's output.json may override that decision.
	const terminal = readTerminalResult(dir, meta);
	if (terminal) return terminal.output;
	try {
		return fs.readFileSync(path.join(dir, RESULT_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	if (!meta.hasStructuredOutput) return undefined;
	try {
		return JSON.stringify(JSON.parse(fs.readFileSync(path.join(dir, OUTPUT_FILE), "utf8")), null, 2);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
		return undefined;
	}
}

type ForeignResult =
	| { state: "readable"; meta: InstanceMeta; result: string | undefined }
	| { state: "unavailable"; meta: InstanceMeta | undefined };

/** Bracket the body with effective metadata and the dispatch fence. A staging
 * writer can move a result without touching metadata, and a rollback can put
 * the result back without leaving a journal. Never use a prior check's body. */
export function readForeignResult(
	dir: string,
	readMeta: () => { meta: InstanceMeta; pendingKeptRead: boolean } | undefined,
): ForeignResult {
	const observe = () => {
		const saved = readMeta();
		if (!saved) return undefined;
		recoverAbortedRun(dir, saved.meta, false);
		return { ...saved, ...observeDispatch(dir, saved.meta) };
	};
	let before = observe();
	// An inconclusive metadata read may already spend an empty-slot retry.
	// Leave the next discovery opportunity to the pool, not this body check.
	if (!before) return { state: "unavailable", meta: undefined };
	let missingBody: typeof before | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		// A child may have written output.json, or the owner may have staged
		// result.md, before publishing the terminal metadata for this run.
		const bodyMeta = !before.pending && before.meta.status !== "running" && !resultSuppressed(before.meta)
			? before.meta : undefined;
		const result = bodyMeta && readResult(dir, bodyMeta);
		const after = observe();
		if (!after) return { state: "unavailable", meta: before.meta };
		if (!before.pending && isDeepStrictEqual(before, after)) {
			// A legacy writer (including a downgrade) may not advance the
			// fence. Confirm apparent absence in a second observation.
			if (!bodyMeta || result !== undefined || isDeepStrictEqual(missingBody, after)) {
				return { state: "readable", meta: after.meta, result };
			}
			missingBody = after;
		}
		before = after;
	}
	return { state: "unavailable", meta: before.meta };
}
