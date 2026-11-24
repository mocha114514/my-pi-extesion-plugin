import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { OUTPUT_FILE, type TerminalResult } from "./mailbox-result.ts";
import type { Instance, InstancePool } from "./pool.ts";

export const TOKEN_LIMIT_NOTICE = "[Output truncated at token limit / length]";
export const HANDLED_NOTICE = "Input was handled locally by the child; no model turn started.";

export interface PromptOutcome {
	output: string;
	problem?: string;
	aborted?: true;
	handled?: true;
	ran?: true;
	mayNudge?: true;
	truncated?: true;
}

type Submission = { state: "missing" | "invalid" } | { state: "submitted"; output: string };

/** Only ENOENT proves absence. An unreadable mailbox has not been classified yet. */
export function readSubmission(instance: Instance): Submission {
	let text: string;
	try {
		text = fs.readFileSync(path.join(instance.dir, OUTPUT_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
		throw error;
	}
	try {
		return { state: "submitted", output: JSON.stringify(JSON.parse(text), null, 2) };
	} catch (error) {
		if (error instanceof SyntaxError) return { state: "invalid" };
		throw error;
	}
}

/** The mailbox body is payload only. A completed submission remains valid JSON
 * even if a later turn fails or the run reaches its token limit. */
export function finalizeOutcome(outcome: PromptOutcome, submission?: Submission, runEndedAt?: number): TerminalResult {
	let output = outcome.aborted || !outcome.output.trim() ? undefined : outcome.output;
	let lastError = outcome.problem;
	if (submission?.state === "submitted") {
		output = submission.output;
	} else if (submission?.state === "invalid") {
		const invalid = "The structured result is invalid JSON.";
		lastError = lastError ? `${lastError}\n${invalid}` : invalid;
	} else if (submission?.state === "missing" && output) {
		lastError ??= "The subagent did not submit a structured result; the available output is raw text.";
	}
	if (!output && !lastError && outcome.handled && !outcome.ran && !outcome.truncated) output = HANDLED_NOTICE;
	if (!output) lastError ??= outcome.truncated ? "The run hit the token limit without producing any output."
		: "Run ended without producing any output (likely a provider failure).";
	return { output, lastError, outputTruncated: outcome.truncated, runEndedAt };
}

/**
 * Retry foreground delivery while the current dispatch and lease still permit it.
 * Retirement can finish the observed outcome without replaying a prompt.
 * Only synchronous mailbox I/O may opt into replay. A prompt goes through this
 * gate once to check ownership before sending; its outcome is never retried here.
 */
export async function withDeliveryLease<T>(
	pool: InstancePool,
	instance: Instance,
	isCurrent: () => boolean,
	signal: AbortSignal,
	attempt: () => T,
	onDelayed: () => void,
	retryIo = false,
): Promise<{ value: T } | undefined> {
	let waitMs = 50;
	let warned = false;
	while (!signal.aborted && isCurrent()) {
		const ownership = pool.ownershipState(instance);
		if (ownership === "lost") return undefined;
		if (ownership === "owned") {
			try {
				return { value: attempt() };
			} catch (error) {
				if (!retryIo) throw error;
			}
		}
		if (!warned && waitMs >= 1_000) {
			warned = true;
			onDelayed();
		}
		// A pending retry is not a reason to keep a retiring host process alive.
		try {
			await delay(waitMs, undefined, { ref: false, signal });
		} catch (error) {
			if (signal.aborted) return undefined;
			throw error;
		}
		waitMs = Math.min(waitMs * 2, 1_000);
	}
	return undefined;
}
