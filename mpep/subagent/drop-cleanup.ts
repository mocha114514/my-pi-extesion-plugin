import { claimInstanceLease, LeaseLostError, type InstanceLease } from "./lease.ts";
import { enqueueRetiredPool, retryRetiredLeaseReleases } from "./retired-pools.ts";

const slot = Symbol.for("mpep.subagent.temporary-drop-cleanups.v1");
const host = globalThis as typeof globalThis & { [slot]?: Map<string, TemporaryLeaseCleanup> };
// Keep the same slot and waiter contract for in-flight drop handles from an older module.
const active = host[slot] ??= new Map();

class TemporaryLeaseCleanup {
	private readonly waiters = new Set<() => void>();
	private handoffDeferred = false;
	private readonly sessionKey: string;
	private readonly leaseDir: string;
	private readonly lease: InstanceLease;

	constructor(sessionKey: string, leaseDir: string, lease: InstanceLease) {
		this.sessionKey = sessionKey;
		this.leaseDir = leaseDir;
		this.lease = lease;
	}

	releaseOrDefer(): void {
		// Storage work is over. Keep only this handle's release retryable, even on exit.
		if (!this.tryRelease()) enqueueRetiredPool(this);
	}

	private tryRelease(): boolean {
		if (active.get(this.leaseDir) !== this) return true;
		try { this.lease.release(); }
		catch (error) {
			// A release may have published the marker before reporting failure.
			if (!(error instanceof LeaseLostError)) return false;
		}
		active.delete(this.leaseDir);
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

function trackLease(sessionKey: string, leaseDir: string, lease: InstanceLease): TemporaryLeaseCleanup {
	const cleanup = new TemporaryLeaseCleanup(sessionKey, leaseDir, lease);
	active.set(leaseDir, cleanup);
	return cleanup;
}

export function hasTemporaryLeaseCleanup(leaseDir: string): boolean {
	return active.has(leaseDir);
}

/** Registration never transferred this lease to a pool; retain it if releasing fails. */
export function releaseUnregisteredLease(sessionKey: string, leaseDir: string, lease: InstanceLease): void {
	trackLease(sessionKey, leaseDir, lease).releaseOrDefer();
}

export async function cleanWithTemporaryDropLease(
	sessionKey: string, leaseDir: string, work: (lease: InstanceLease) => Promise<void>,
): Promise<void> {
	if (active.has(leaseDir)) return;
	const claim = claimInstanceLease(leaseDir);
	if ("foreignOwner" in claim) return;
	const cleanup = trackLease(sessionKey, leaseDir, claim.lease);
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
	const cleanup = active.get(leaseDir);
	return cleanup && waitForCleanup(cleanup, id, deadline, signal);
}

export function deferDropHandoff(leaseDir: string): boolean {
	const cleanup = active.get(leaseDir);
	if (!cleanup) return false;
	cleanup.deferHandoff();
	return true;
}
