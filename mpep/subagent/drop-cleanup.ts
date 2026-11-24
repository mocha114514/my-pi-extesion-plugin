import * as path from "node:path";
import { claimInstanceLease, LeaseLostError, windowsDropRecoveryRoot, type InstanceLease } from "./lease.ts";
import { enqueueRetiredPool, retryRetiredLeaseReleases } from "./retired-pools.ts";

const slot = Symbol.for("mpep.subagent.temporary-drop-cleanups.v1");
const host = globalThis as typeof globalThis & { [slot]?: Map<string, TemporaryLeaseCleanup> };
// Keep the same slot and waiter contract for in-flight drop handles from an older module.
const active = host[slot] ??= new Map();

class TemporaryLeaseCleanup {
	private readonly waiters = new Set<() => void>();
	private handoffDeferred = false;
	private readonly sessionKey: string;
	private readonly leaseKey: string;
	private readonly lease: InstanceLease;

	constructor(sessionKey: string, leaseKey: string, lease: InstanceLease) {
		this.sessionKey = sessionKey;
		this.leaseKey = leaseKey;
		this.lease = lease;
	}

	releaseOrDefer(): void {
		// Storage work is over. Keep only this handle's release retryable, even on exit.
		if (!this.tryRelease()) enqueueRetiredPool(this);
	}

	private tryRelease(): boolean {
		if (active.get(this.leaseKey) !== this) return true;
		try { this.lease.release(); }
		catch (error) {
			// A release may have published the marker before reporting failure.
			if (!(error instanceof LeaseLostError)) return false;
		}
		active.delete(this.leaseKey);
		for (const finish of this.waiters) finish();
		if (this.handoffDeferred) queueMicrotask(() => retryRetiredLeaseReleases(this.sessionKey));
		return true;
	}

	async reapInBackground(): Promise<boolean> {
		return this.tryRelease();
	}

	reapBeforeExit(): void {
		this.tryRelease();
	}

	deferHandoff(): void {
		this.handoffDeferred = true;
	}

	wait(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.resolve();
		return new Promise<void>(resolve => {
			const finish = () => {
				signal?.removeEventListener("abort", finish);
				this.waiters.delete(finish);
				resolve();
			};
			this.waiters.add(finish);
			signal?.addEventListener("abort", finish, { once: true });
		});
	}
}

function trackLease(sessionKey: string, leaseKey: string, lease: InstanceLease): TemporaryLeaseCleanup {
	const cleanup = new TemporaryLeaseCleanup(sessionKey, leaseKey, lease);
	active.set(leaseKey, cleanup);
	return cleanup;
}

function findCleanup(leaseKey: string): TemporaryLeaseCleanup | undefined {
	const cleanup = active.get(leaseKey);
	if (cleanup || process.platform !== "win32" || active.size === 0) return cleanup;
	// Older in-flight scans keyed the shared table by the election path.
	// An alternate lookup is only a wait, never authority to elect or delete.
	try {
		const root = windowsDropRecoveryRoot(path.dirname(leaseKey), path.basename(leaseKey));
		return root && active.get(root.physical);
	} catch { return undefined; }
}

export function hasTemporaryLeaseCleanup(leaseKey: string): boolean {
	return findCleanup(leaseKey) !== undefined;
}

/** Registration never transferred this lease to a pool; retain it if releasing fails. */
export function releaseUnregisteredLease(sessionKey: string, leaseDir: string, lease: InstanceLease): void {
	trackLease(sessionKey, leaseDir, lease).releaseOrDefer();
}

/** Share the canonical logical key with foreground waiters; elect on the verified scan path. */
export async function cleanWithTemporaryDropLease(
	sessionKey: string, electionDir: string, work: (lease: InstanceLease) => Promise<void>, leaseKey = electionDir,
): Promise<void> {
	if (active.has(leaseKey) || active.has(electionDir)) return;
	const claim = claimInstanceLease(electionDir);
	if ("foreignOwner" in claim) return;
	const cleanup = trackLease(sessionKey, leaseKey, claim.lease);
	try { await work(claim.lease); }
	finally { cleanup.releaseOrDefer(); }
}

async function waitForCleanup(
	cleanup: TemporaryLeaseCleanup, id: string, deadline: number, signal?: AbortSignal,
): Promise<void> {
	const cancelled = () => new Error("Subagent dispatch was cancelled.");
	const timedOut = () => new Error(`Timed out waiting for subagent "${id}" lease cleanup. Retry the dispatch.`);
	if (signal?.aborted) throw cancelled();
	const remaining = deadline - performance.now();
	if (remaining <= 0) throw timedOut();

	const timeout = new AbortController();
	// Only a foreground dispatch keeps Node alive; the retirement queue stays unref'ed.
	const timer = setTimeout(() => timeout.abort(), Math.ceil(remaining));
	try {
		await cleanup.wait(signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal);
		if (signal?.aborted) throw cancelled();
		if (timeout.signal.aborted || performance.now() >= deadline) throw timedOut();
	} finally {
		clearTimeout(timer);
	}
}

export function pendingTemporaryLeaseCleanup(
	leaseDir: string, id: string, deadline: number, signal?: AbortSignal,
): Promise<void> | undefined {
	const cleanup = findCleanup(leaseDir);
	return cleanup && waitForCleanup(cleanup, id, deadline, signal);
}

export function deferDropHandoff(leaseDir: string): boolean {
	const cleanup = findCleanup(leaseDir);
	if (!cleanup) return false;
	cleanup.deferHandoff();
	return true;
}
