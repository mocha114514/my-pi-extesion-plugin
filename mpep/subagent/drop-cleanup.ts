import { claimInstanceLease, LeaseLostError, type InstanceLease } from "./lease.ts";
import { enqueueRetiredPool, retryRetiredLeaseReleases } from "./retired-pools.ts";

const slot = Symbol.for("mpep.subagent.temporary-drop-cleanups.v1");
const host = globalThis as typeof globalThis & { [slot]?: Map<string, TemporaryDropCleanup> };
// Neither a pool switch nor a module reload can relinquish a lease on disk.
const active = host[slot] ??= new Map();

class TemporaryDropCleanup {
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

	async run(work: (lease: InstanceLease) => Promise<void>): Promise<void> {
		try { await work(this.lease); }
		finally {
			// Storage (including helper shutdown) is no longer in flight. The
			// retirement queue now retries only this handle's release, even on exit.
			if (!this.tryRelease()) enqueueRetiredPool(this);
		}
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

export async function cleanWithTemporaryDropLease(
	sessionKey: string, leaseDir: string, work: (lease: InstanceLease) => Promise<void>,
): Promise<void> {
	if (active.has(leaseDir)) return;
	const claim = claimInstanceLease(leaseDir);
	if ("foreignOwner" in claim) return;
	const cleanup = new TemporaryDropCleanup(sessionKey, leaseDir, claim.lease);
	active.set(leaseDir, cleanup);
	await cleanup.run(work);
}

export function pendingTemporaryDropCleanup(leaseDir: string, signal?: AbortSignal): Promise<void> | undefined {
	return active.get(leaseDir)?.wait(signal);
}

export function deferDropHandoff(leaseDir: string): boolean {
	const cleanup = active.get(leaseDir);
	if (!cleanup) return false;
	cleanup.deferHandoff();
	return true;
}
