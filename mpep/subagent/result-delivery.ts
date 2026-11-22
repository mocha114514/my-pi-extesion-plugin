import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Instance, InstancePool } from "./pool.ts";

type Submission = { state: "missing" | "invalid" } | { state: "submitted"; output: string };

/** Only ENOENT proves absence. An unreadable mailbox has not been classified yet. */
export function readSubmission(instance: Instance): Submission {
	let text: string;
	try {
		text = fs.readFileSync(path.join(instance.dir, "output.json"), "utf8");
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

/**
 * Keep the completed run's payload in its original closure during a storage outage.
 * Every attempt rechecks the in-memory dispatch generation and on-disk ownership.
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
