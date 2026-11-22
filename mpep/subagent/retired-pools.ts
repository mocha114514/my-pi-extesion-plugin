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
	/** Missing only on a release reported by the previous installation. */
	readonly mailbox?: string;
}

type ReleaseListener = (release: ReleasedRetiredLease) => "done" | "retry";
const retryDelay = 5_000;

/** One queue per host process. A slow stop must not delay another pool's attempt. */
class RetirementQueue {
	private readonly pending = new Map<RetiredPool, NodeJS.Timeout | undefined>();
	private readonly listeners = new Map<string, Set<ReleaseListener>>();
	private readonly projected = new Map<string, Map<string, string>>();
	// Lazily initialized so an existing v2 queue can keep its in-flight reapers.
	private releases?: Map<string, Map<string, ReleasedRetiredLease>>;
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
		if (this.releases?.has(sessionKey)) queueMicrotask(() => this.retryReleases(sessionKey));
		return () => {
			listeners.delete(listener);
			if (!listeners.size && this.listeners.get(sessionKey) === listeners) this.listeners.delete(sessionKey);
		};
	}

	publish(release: ReleasedRetiredLease): void {
		if (this.exiting) return;
		const { sessionKey, instanceId, childSessionId, mailbox } = release;
		const releases = this.releases ??= new Map();
		let session = releases.get(sessionKey);
		if (!session) releases.set(sessionKey, session = new Map());
		const key = JSON.stringify([instanceId, childSessionId, mailbox]);
		if (session.has(key)) return;
		session.set(key, release);
		// Resolve the listener at delivery time: it may have been replaced or
		// removed during reload. Unobserved events remain available on reattach.
		queueMicrotask(() => this.deliverRelease(sessionKey, session, key, release));
	}

	private deliverRelease(
		sessionKey: string, session: Map<string, ReleasedRetiredLease>, key: string, release: ReleasedRetiredLease,
	): void {
		if (this.exiting || session.get(key) !== release) return;
		for (const listener of this.listeners.get(sessionKey) ?? []) {
			try {
				if (listener(release) !== "done") continue;
				session.delete(key);
				if (!session.size && this.releases?.get(sessionKey) === session) this.releases.delete(sessionKey);
				return;
			} catch { /* Retry the exact event on the next context or reattach. */ }
		}
	}

	retryReleases(sessionKey: string): void {
		const session = this.releases?.get(sessionKey);
		if (!session) return;
		for (const [key, release] of session) this.deliverRelease(sessionKey, session, key, release);
	}

	markProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
		let mailboxes = this.projected.get(sessionKey);
		if (!mailboxes) this.projected.set(sessionKey, mailboxes = new Map());
		if (mailboxes.get(childSessionId) === mailbox) return false;
		mailboxes.set(childSessionId, mailbox);
		return true;
	}

	forgetProjection(sessionKey: string, childSessionId: string): void {
		const mailboxes = this.projected.get(sessionKey);
		mailboxes?.delete(childSessionId);
		if (mailboxes && !mailboxes.size) this.projected.delete(sessionKey);
		const releases = this.releases?.get(sessionKey);
		if (!releases) return;
		for (const [key, release] of releases) {
			if (release.childSessionId === childSessionId) releases.delete(key);
		}
		if (!releases.size) this.releases?.delete(sessionKey);
	}

	/** No promise continuation is guaranteed to execute in a Node exit listener. */
	beforeExit(): void {
		if (this.exiting) return;
		this.exiting = true;
		this.listeners.clear();
		this.releases?.clear();
		this.projected.clear();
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
	hasConfirmedExit(): boolean;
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

// The previous installation's timers and reporters hold this object. Keep its
// state but give them the current projection methods before handing pools off.
if (host[slot]) Object.setPrototypeOf(host[slot], RetirementQueue.prototype);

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

interface LegacyStopPolicy {
	readonly uncontained: boolean;
	restoreExitForce?(): void;
}

function prepareLegacyClient(client: RpcSubprocess): LegacyStopPolicy {
	const { startup, reaper } = client as unknown as { startup?: AbortController; reaper?: LegacyUnixReaper };
	const uncontained = !!reaper && !reaper.posixSupervisor && (process.platform === "linux" || process.platform === "darwin");
	if (uncontained) {
		// An empty legacy snapshot (or a previous successful scan) cannot rule
		// out a detached descendant. This also fences an old graceful stop
		// already paused inside its poll loop.
		reaper.hasConfirmedExit = () => false;
	}
	const revokeStartup = () => startup?.abort(new Error("pi RPC startup was retired"));
	if (process.platform === "win32" || !reaper || reaper.posixSupervisor || typeof reaper.inspectUnix !== "function") {
		revokeStartup();
		return { uncontained };
	}
	const force = reaper.force;
	const signalKnown = (live: LegacyUnixProcess[]): unknown => {
		let failure: unknown;
		for (const child of live) {
			try { reaper.signalUnix(child, "SIGKILL"); } catch (error) { failure = error; }
		}
		return failure;
	};
	const unconfirmed = (cause?: unknown) => new Error("Cannot confirm exit of the retired Unix RPC process tree", { cause });
	reaper.force = () => {
		// Even at host exit, signal only identity-verified processes; never
		// restore the old scan-based confirmation on a native POSIX host.
		if (uncontained) throw unconfirmed(signalKnown(reaper.inspectUnix().live));
		throw new Error("Retired Unix RPC cleanup will retry asynchronously");
	};
	reaper.stop = async () => {
		if (!uncontained && reaper.confirmed) return;
		const deadline = performance.now() + 1_000;
		let signalError: unknown;
		for (;;) {
			const { live, unverified } = reaper.inspectUnix();
			if (!uncontained && !live.length && !unverified) {
				reaper.confirmed = true;
				return;
			}
			if (!live.length || performance.now() >= deadline) throw unconfirmed(signalError);
			signalError = signalKnown(live) ?? signalError;
			await delay(50);
		}
	};
	revokeStartup();
	return { uncontained, restoreExitForce: uncontained ? undefined : () => { reaper.force = force; } };
}

function adoptLegacyPool(pool: LegacyPool): void {
	// If v1 was already awaiting stopAndConfirm, prevent it from committing
	// that lease after the await. Its client shares the in-flight stop with us.
	pool.finalizingExit = true;
	const policies = new WeakMap<RpcSubprocess, LegacyStopPolicy>();
	const policyFor = (client: RpcSubprocess): LegacyStopPolicy => {
		let policy = policies.get(client);
		if (!policy) policies.set(client, policy = prepareLegacyClient(client));
		return policy;
	};
	for (const instance of pool.leases.keys()) {
		const client = legacyClient(pool, instance);
		if (client) policyFor(client);
	}
	let exiting = false;
	const finish = (instance: Instance, lease: InstanceLease, client?: RpcSubprocess) => {
		if (client) {
			// A stop already in flight can resolve using pre-adoption evidence.
			// Neither that resolution nor a legacy killSync can authorize release.
			if (policyFor(client).uncontained) throw new Error("Retired RPC writer has no native supervision evidence");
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
					if (client) policyFor(client).restoreExitForce?.();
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

export function recoveryMailbox(meta: Pick<InstanceMeta, "dispatchId" | "runStartedAt" | "createdAt">): string {
	return meta.dispatchId ?? `legacy:${meta.runStartedAt ?? meta.createdAt}`;
}

export function reportRetiredLeaseRelease(sessionKey: string, meta: InstanceMeta): void {
	const mailbox = recoveryMailbox(meta);
	// A clean, already-read result cannot become unread just because its owner retired.
	// Do not retain idle releases from past sessions that have no listener anymore.
	if (meta.readMailbox === mailbox || (meta.unread === false && meta.status !== "running")) return;
	queue().publish({ sessionKey, instanceId: meta.id, childSessionId: meta.sessionId, mailbox });
}

export function onRetiredLeaseRelease(sessionKey: string, listener: ReleaseListener): () => void {
	return queue().observe(sessionKey, listener);
}

export function retryRetiredLeaseReleases(sessionKey: string): void {
	host[slot]?.retryReleases(sessionKey);
}

export function markRecoveryReminderProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().markProjected(sessionKey, childSessionId, mailbox);
}

export function forgetRecoveryReminderProjection(sessionKey: string, childSessionId: string): void {
	host[slot]?.forgetProjection(sessionKey, childSessionId);
}

export function flushRetiredPoolsBeforeExit(): void {
	host[slot]?.beforeExit();
}
