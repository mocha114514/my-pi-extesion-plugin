import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { InstanceMeta } from "./mailbox-meta.ts";

export const RESULT_FILE = "result.md";
export const OUTPUT_FILE = "output.json";
export const ABORT_FILE = ".abort.json";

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

/** A foreign writer can advance between any two reads. commitDispatch retires
 * the old result files before assigning a fresh dispatch ID. Bracket the body
 * with the complete, effective metadata (including read and abort journals):
 * comparing timestamps alone would miss two dispatches in the same clock tick.
 * Retry one transition; never take a lease or answer with cached output here. */
export function readForeignResult(
	dir: string,
	readMeta: () => { meta: InstanceMeta } | undefined,
): { meta: InstanceMeta; result: string | undefined } | undefined {
	const observe = (): InstanceMeta | undefined => {
		const meta = readMeta()?.meta;
		if (meta) recoverAbortedRun(dir, meta, false);
		return meta;
	};
	let before = observe();
	for (let attempt = 0; before && attempt < 2; attempt++) {
		const result = readResult(dir, before);
		const after = observe();
		if (after && isDeepStrictEqual(before, after)) return { meta: after, result };
		before = after;
	}
	return undefined;
}
