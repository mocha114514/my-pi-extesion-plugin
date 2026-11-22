import { setTimeout as delay } from "node:timers/promises";
import type { RpcSubprocess } from "./client.ts";
import type { InstanceLease } from "./lease.ts";
import type { Instance, InstanceMeta } from "./pool.ts";
import { finishRunTiming } from "./timing.ts";

/** Only the original pool may stop its clients and release their writer leases. */
export interface RetiredPool {
	reapInBackground(): Promise<boolean>;
	reapBeforeExit(): void;
}

export interface ReleasedRetiredLease {
	readonly sessionKey: string;
	readonly instanceId: string;
	readonly childSessionId: string;
}

type ReleaseListener = (release: ReleasedRetiredLease) => void;
const retryDelay = 5_000;

/** One queue per host process. A slow stop must not delay another pool's attempt. */
class RetirementQueue {
	private readonly pending = new Map<RetiredPool, NodeJS.Timeout | undefined>();
	private readonly listeners = new Map<string, Set<ReleaseListener>>();
	private readonly projected = new Map<string, Map<string, string>>();
	private exiting = false;

	add(pool: RetiredPool): void {
		if (this.exiting) {
			pool.reapBeforeExit();
			return;
		}
		if (!this.pending.has(pool)) this.schedule(pool, 0);
	}

	private schedule(pool: RetiredPool, ms: number): void {
		this.pending.set(pool, setTimeout(() => void this.reap(pool), ms).unref());
	}

	private async reap(pool: RetiredPool): Promise<void> {
		if (this.exiting) return;
		this.pending.set(pool, undefined);
		try {
			if (await pool.reapInBackground()) this.pending.delete(pool);
		} catch { /* Keep the actual handles for a later attempt. */ }
		if (!this.exiting && this.pending.has(pool)) this.schedule(pool, retryDelay);
	}

	observe(sessionKey: string, listener: ReleaseListener): () => void {
		let listeners = this.listeners.get(sessionKey);
		if (!listeners) this.listeners.set(sessionKey, listeners = new Set());
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (!listeners.size && this.listeners.get(sessionKey) === listeners) this.listeners.delete(sessionKey);
		};
	}

	publish(release: ReleasedRetiredLease): void {
		// Resolve the subscriber at delivery time, not at enqueue time. A reload
		// can replace it and a session switch can remove it altogether.
		queueMicrotask(() => {
			if (this.exiting) return;
			for (const listener of this.listeners.get(release.sessionKey) ?? []) {
				try { listener(release); } catch { /* A projection cannot undo release. */ }
			}
		});
	}

	markProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
		let mailboxes = this.projected.get(sessionKey);
		if (!mailboxes) this.projected.set(sessionKey, mailboxes = new Map());
		if (mailboxes.get(childSessionId) === mailbox) return false;
		mailboxes.set(childSessionId, mailbox);
		return true;
	}

	/** No promise continuation is guaranteed to execute in a Node exit listener. */
	beforeExit(): void {
		if (this.exiting) return;
		this.exiting = true;
		this.listeners.clear();
		for (const [pool, timer] of this.pending) {
			clearTimeout(timer);
			try { pool.reapBeforeExit(); } catch { /* Other pools still need their exit fallback. */ }
		}
		this.pending.clear();
	}
}

const slot = Symbol.for("mpep.subagent.retirement-queue.v2");
const v1 = Symbol.for("mpep.subagent.retirement-queue.v1");
const pendingReaps = Symbol.for("mpep.subagent.pending-pool-reaps");

// This is the runtime shape of the two preceding releases, not an InstancePool
// structurally upgraded in place. Its clients, leases and methods stay paired.
interface LegacyPool {
	readonly sessionKey: string;
	readonly leases: Map<Instance, InstanceLease>;
	readonly guardedClients: Map<Instance, RpcSubprocess>;
	finalizingExit?: boolean;
	persistMeta(instance: Instance, lease: InstanceLease, meta: InstanceMeta): InstanceMeta;
	release(instance: Instance, lease: InstanceLease): void;
}

interface LegacyQueue {
	readonly pending: Set<LegacyPool>;
	timer?: NodeJS.Timeout;
	exiting: boolean;
}

interface LegacyUnixProcess {
	readonly pid: number;
}

interface LegacyUnixReaper {
	readonly posixSupervisor?: unknown;
	confirmed: boolean;
	inspectUnix(): { live: LegacyUnixProcess[]; unverified: boolean };
	signalUnix(child: LegacyUnixProcess, signal: "SIGKILL"): void;
	stop(): Promise<void>;
	force(): void;
}

const host = globalThis as typeof globalThis & {
	[slot]?: RetirementQueue;
	[v1]?: LegacyQueue;
	[pendingReaps]?: Set<LegacyPool>;
};

function queue(): RetirementQueue {
	if (!host[slot]) {
		const created = new RetirementQueue();
		host[slot] = created;
		// Keep the exit fallback even if the extension is disposed or disabled.
		process.once("exit", () => created.beforeExit());
	}
	return host[slot];
}

function legacyClient(pool: LegacyPool, instance: Instance): RpcSubprocess | undefined {
	return pool.guardedClients.get(instance) ?? instance.client;
}

function prepareLegacyClient(client: RpcSubprocess): (() => void) | undefined {
	const { startup, reaper } = client as unknown as { startup?: AbortController; reaper?: LegacyUnixReaper };
	startup?.abort(new Error("pi RPC startup was retired"));
	if (process.platform === "win32" || !reaper || reaper.posixSupervisor || typeof reaper.inspectUnix !== "function") return;
	// A v1 stop may already be awaiting the graceful timeout. Prevent its
	// continuation from entering the blocking fallback; the queue will retry.
	const force = reaper.force;
	reaper.force = () => { throw new Error("Retired Unix RPC cleanup will retry asynchronously"); };
	// Keep the original PID identity checks, but yield between force probes.
	reaper.stop = async () => {
		if (reaper.confirmed) return;
		const deadline = performance.now() + 1_000;
		let signalError: unknown;
		for (;;) {
			const { live, unverified } = reaper.inspectUnix();
			if (!live.length && !unverified) {
				reaper.confirmed = true;
				return;
			}
			if (!live.length || performance.now() >= deadline) {
				throw new Error("Cannot confirm exit of the retired Unix RPC process tree", { cause: signalError });
			}
			for (const child of live) {
				try { reaper.signalUnix(child, "SIGKILL"); } catch (error) { signalError = error; }
			}
			await delay(50);
		}
	};
	return () => { reaper.force = force; };
}

function adoptLegacyPool(pool: LegacyPool): void {
	// If v1 was already awaiting stopAndConfirm, prevent it from committing
	// that lease after the await. Its client shares the in-flight stop with us.
	pool.finalizingExit = true;
	const restoreExitForce = new WeakMap<RpcSubprocess, () => void>();
	for (const instance of pool.leases.keys()) {
		const client = legacyClient(pool, instance);
		if (!client || restoreExitForce.has(client)) continue;
		const restore = prepareLegacyClient(client);
		if (restore) restoreExitForce.set(client, restore);
	}
	let exiting = false;
	const finish = (instance: Instance, lease: InstanceLease, client?: RpcSubprocess) => {
		if (client) {
			lease.recordWriterStopped();
			instance.client = undefined;
			pool.guardedClients.delete(instance);
		}
		if (instance.meta.status === "running" && instance.meta.runStartedAt !== undefined) {
			try {
				const meta = { ...instance.meta };
				finishRunTiming(meta);
				instance.meta = pool.persistMeta(instance, lease, meta);
			} catch { /* Optional timing must not prevent release. */ }
		}
		pool.release(instance, lease);
		if (!exiting) reportRetiredLeaseRelease(pool.sessionKey, instance.meta);
	};
	queue().add({
		async reapInBackground() {
			for (const [instance, lease] of pool.leases) {
				if (exiting) return false;
				try {
					const client = legacyClient(pool, instance);
					await client?.stopAndConfirm();
					if (exiting) return false;
					finish(instance, lease, client);
				} catch { /* Unconfirmed stop or release: retain the original lease. */ }
			}
			return !pool.leases.size;
		},
		reapBeforeExit() {
			exiting = true;
			for (const [instance, lease] of pool.leases) {
				try {
					const client = legacyClient(pool, instance);
					if (client) restoreExitForce.get(client)?.();
					if (!client?.killSync()) finish(instance, lease, client);
				} catch { /* Leave the lease for crash recovery. */ }
			}
		},
	});
}

/** The old disposer closes over this Set, so empty it before calling the disposer. */
export function adoptLegacyPendingReaps(): void {
	const legacy = host[pendingReaps];
	if (!legacy) return;
	for (const pool of legacy) {
		adoptLegacyPool(pool);
		legacy.delete(pool);
	}
}

/** Take v1's state only after its disposer has enqueued the final active pool. */
export function adoptV1Retirements(): void {
	const legacy = host[v1];
	if (!legacy || legacy.exiting) return;
	legacy.exiting = true;
	clearTimeout(legacy.timer);
	for (const pool of legacy.pending) adoptLegacyPool(pool);
	legacy.pending.clear();
}

export function enqueueRetiredPool(pool: RetiredPool): void {
	queue().add(pool);
}

export function reportRetiredLeaseRelease(sessionKey: string, meta: Pick<InstanceMeta, "id" | "sessionId">): void {
	queue().publish({ sessionKey, instanceId: meta.id, childSessionId: meta.sessionId });
}

export function onRetiredLeaseRelease(sessionKey: string, listener: ReleaseListener): () => void {
	return queue().observe(sessionKey, listener);
}

export function markRecoveryReminderProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().markProjected(sessionKey, childSessionId, mailbox);
}

export function flushRetiredPoolsBeforeExit(): void {
	host[slot]?.beforeExit();
}
