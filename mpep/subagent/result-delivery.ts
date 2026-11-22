import { setTimeout as delay } from "node:timers/promises";
import type { Instance, InstancePool } from "./pool.ts";

/**
 * Keep the completed run's payload in its original closure during a storage outage.
 * Every attempt rechecks the in-memory dispatch generation and on-disk ownership.
 * Only synchronous, idempotent mailbox writes may opt into replay: a prompt or a
 * structured-output nudge must never be sent twice by the storage retry loop.
 */
export async function withDeliveryLease<T>(
	pool: InstancePool,
	instance: Instance,
	isCurrent: () => boolean,
	attempt: () => T,
	onDelayed: () => void,
	retryWrite = false,
): Promise<{ value: T } | undefined> {
	let waitMs = 50;
	let warned = false;
	while (isCurrent()) {
		const ownership = pool.ownershipState(instance);
		if (ownership === "lost") return undefined;
		if (ownership === "owned") {
			try {
				return { value: attempt() };
			} catch (error) {
				if (!retryWrite) throw error;
			}
		}
		if (!warned && waitMs >= 1_000) {
			warned = true;
			onDelayed();
		}
		// A pending retry is not a reason to keep a retiring host process alive.
		await delay(waitMs, undefined, { ref: false });
		waitMs = Math.min(waitMs * 2, 1_000);
	}
	return undefined;
}
