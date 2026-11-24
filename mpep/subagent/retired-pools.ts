import { setTimeout as delay } from "node:timers/promises";
import type { RpcSubprocess } from "./client.ts";
import type { InstanceLease } from "./lease.ts";
import { blockForUnknownRetirement, cancelHistoricalStop, isKnownHistoricalAdapter, unknownRetirementBlock } from "./legacy-retirement-latch.ts";
import type { Instance, InstanceMeta } from "./pool.ts";
import { finishRunTiming } from "./timing.ts";

/** Only the original pool may stop its clients and release their writer leases. */
export interface RetiredPool {
	reapInBackground(): Promise<boolean | "quarantine">;
	reapBeforeExit(): void;
}

export interface ReleasedRetiredLease {
	readonly sessionKey: string;
	readonly instanceId: string;
	readonly childSessionId: string;
	/** Missing only on a release reported by the previous installation. */
	readonly mailbox?: string;
}

type ReleaseListener = (release: ReleasedRetiredLease) => "done" | "retry" | "unrelated";
const retryDelay = 5_000;

/** One queue per host process. A slow stop must not delay another pool's attempt. */
class RetirementQueue {
	private readonly pending = new Map<RetiredPool, NodeJS.Timeout | undefined>();
	private readonly listeners = new Map<string, Set<ReleaseListener>>();
	private readonly projected = new Map<string, Map<string, string>>();
	// Lazily initialized so an existing v2 queue can keep its in-flight reapers.
	private releases?: Map<string, Map<string, ReleasedRetiredLease>>;
	// Historical v2 could quarantine an object without recording whether its
	// in-flight callback was fenced. The set alone is not a handoff receipt.
	private quarantined?: Set<RetiredPool> = new Set();
	private retirementHandoffComplete = true;
	private legacyAdapters?: WeakMap<LegacyPool, RetiredPool>;
	private exiting = false;

	adoptHistoricalQueue(): void {
		if (this.retirementHandoffComplete) return;
		this.retirementHandoffComplete = true;
		if (this.quarantined?.size) blockForUnknownRetirement();
		this.quarantined ??= new Set();
		for (const pool of [...this.pending.keys()]) {
			if (!isLegacyPool(pool)) {
				if (!isKnownHistoricalAdapter(pool)) {
					this.isolateUnknown(pool);
					continue;
				}
				if (!requiresNativePosix()) continue;
				// An undefined timer means the old queue already entered the known
				// adapter. Cancelling a queued callback cannot fence an awaited stop.
				if (this.pending.get(pool) === undefined && !cancelHistoricalStop(pool)) this.isolateUnknown(pool);
				else this.quarantine(pool);
			} else if (hasUncontainedWriter(pool)) {
				this.removePending(pool);
				this.adopt(pool);
			}
		}
	}

	adopt(pool: RetiredPool): void {
		if (!isLegacyPool(pool)) {
			this.isolateUnknown(pool);
			return;
		}
		const adapters = this.legacyAdapters ??= new WeakMap();
		let adapter = adapters.get(pool);
		if (!adapter) adapters.set(pool, adapter = adaptLegacyPool(pool));
		this.add(adapter, true);
	}

	add(pool: RetiredPool, current = false): void {
		if (this.quarantined?.has(pool)) return;
		// A historical disposer still calls this method after a prototype swap.
		// Only this module's own publishers opt out of the historical checks.
		if (!current) {
			if (isLegacyPool(pool)) {
				if (hasUncontainedWriter(pool)) return this.adopt(pool);
			} else {
				if (!isKnownHistoricalAdapter(pool)) return this.isolateUnknown(pool);
				if (requiresNativePosix()) return this.quarantine(pool);
			}
		}
		if (this.exiting) {
			pool.reapBeforeExit();
			return;
		}
		if (!this.pending.has(pool)) this.schedule(pool, 0);
	}

	private removePending(pool: RetiredPool): void {
		clearTimeout(this.pending.get(pool));
		this.pending.delete(pool);
	}

	private quarantine(pool: RetiredPool): void {
		this.removePending(pool);
		(this.quarantined ??= new Set()).add(pool);
	}

	private isolateUnknown(pool: RetiredPool): void {
		// Never call methods on, modify, or inspect clients/leases of an unknown
		// historical object. Cancel only this queue's own timer and exit fallback.
		this.quarantine(pool);
		blockForUnknownRetirement();
	}

	private schedule(pool: RetiredPool, ms: number): void {
		this.pending.set(pool, setTimeout(() => void this.reap(pool), ms).unref());
	}

	private async reap(pool: RetiredPool): Promise<void> {
		if (this.exiting || !this.pending.has(pool)) return;
		this.pending.set(pool, undefined);
		try {
			const result = await pool.reapInBackground();
			if (result === "quarantine") this.quarantine(pool);
			else if (result) this.pending.delete(pool);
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
		if (this.exiting || unknownRetirementBlock() || session.get(key) !== release) return;
		const listeners = this.listeners.get(sessionKey);
		let handled = false;
		for (const listener of [...listeners ?? []]) {
			if (!listeners?.has(listener) || session.get(key) !== release) continue;
			try {
				// Broadcast first: a historical listener may return done for a
				// release that actually belongs to a different SDK runner.
				if (listener(release) === "done") handled = true;
			} catch { /* Retry the exact event on the next context or reattach. */ }
		}
		if (!handled || session.get(key) !== release) return;
		session.delete(key);
		if (!session.size && this.releases?.get(sessionKey) === session) this.releases.delete(sessionKey);
	}

	retryReleases(sessionKey: string): void {
		const session = this.releases?.get(sessionKey);
		if (!session) return;
		for (const [key, release] of session) this.deliverRelease(sessionKey, session, key, release);
	}

	hasProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
		return this.projected.get(sessionKey)?.get(childSessionId) === mailbox;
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
	dropStorageInFlight?(instance: Instance): boolean;
	persistMeta(instance: Instance, lease: InstanceLease, meta: InstanceMeta): InstanceMeta;
	release(instance: Instance, lease: InstanceLease): void;
}

interface LegacyQueue {
	readonly pending: Set<RetiredPool>;
	timer?: NodeJS.Timeout;
	exiting: boolean;
	add(pool: RetiredPool): void;
}

const v1Forwarders = new WeakSet<LegacyQueue>();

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
	[pendingReaps]?: Set<RetiredPool>;
};

function existingQueue(): RetirementQueue | undefined {
	const current = host[slot];
	if (current && (typeof current.hasProjected !== "function" || typeof current.adoptHistoricalQueue !== "function")) {
		// A downgraded runner can put its older prototype back even while this
		// module is cached. Repair on access, preserving the queue object held
		// by old timers, reporters and the exit hook, including in-flight stops.
		Object.setPrototypeOf(current, RetirementQueue.prototype);
		current.adoptHistoricalQueue();
	}
	return current;
}

existingQueue();

function queue(): RetirementQueue {
	const current = existingQueue();
	if (current) return current;
	const created = new RetirementQueue();
	host[slot] = created;
	// Keep the exit fallback even if the extension is disposed or disabled.
	process.once("exit", () => existingQueue()?.beforeExit());
	return created;
}

function legacyClient(pool: LegacyPool, instance: Instance): RpcSubprocess | undefined {
	return pool.guardedClients.get(instance) ?? instance.client;
}

function requiresNativePosix(): boolean {
	return process.platform === "linux" || process.platform === "darwin";
}

function isLegacyPool(pool: RetiredPool): pool is RetiredPool & LegacyPool {
	const value = (target: object, key: string) => Object.getOwnPropertyDescriptor(target, key)?.value;
	if (!(value(pool, "leases") instanceof Map) || !(value(pool, "guardedClients") instanceof Map) ||
		typeof value(pool, "finalizingExit") !== "boolean" || typeof value(pool, "sessionKey") !== "string") return false;
	const prototype = Object.getPrototypeOf(pool);
	return ["persistMeta", "release"].every(key => typeof (value(pool, key) ?? (prototype && value(prototype, key))) === "function");
}

interface LegacyClientRuntime {
	readonly proc?: unknown;
	readonly startup?: AbortController;
	readonly reaper?: LegacyUnixReaper;
}

function legacyClientRuntime(client: RpcSubprocess): LegacyClientRuntime {
	return client as unknown as LegacyClientRuntime;
}

function isUncontainedWriter(client: RpcSubprocess): boolean {
	const { proc, reaper } = legacyClientRuntime(client);
	return requiresNativePosix() && !!(proc || reaper) && !reaper?.posixSupervisor;
}

function hasUncontainedWriter(pool: LegacyPool): boolean {
	if (!requiresNativePosix()) return false;
	for (const instance of pool.leases.keys()) {
		const client = legacyClient(pool, instance);
		if (client && isUncontainedWriter(client)) return true;
	}
	return false;
}

interface VerifiedTargets {
	/** Retry when a verified target is live or a previously known identity remains unresolved. */
	reap(isExiting: () => boolean): Promise<boolean>;
	force(): void;
}

interface LegacyStopPolicy {
	readonly verifiedTargets?: VerifiedTargets;
	restoreExitForce?(): void;
}

function signalKnown(reaper: LegacyUnixReaper, live: LegacyUnixProcess[]): unknown {
	let failure: unknown;
	for (const child of live) {
		try { reaper.signalUnix(child, "SIGKILL"); } catch (error) { failure = error; }
	}
	return failure;
}

function prepareVerifiedTargets(reaper?: LegacyUnixReaper): VerifiedTargets {
	let quarantined = false;
	const inspect = (): ReturnType<LegacyUnixReaper["inspectUnix"]> => {
		const empty = { live: [], unverified: false };
		if (quarantined) return empty;
		// A failed read throws. A partial snapshot may instead omit a known PID
		// and explicitly mark it unresolved. Neither is a reason to park forever.
		const snapshot = reaper && typeof reaper.signalUnix === "function" ? reaper.inspectUnix() : empty;
		// This affects scheduling only: even a completely empty scan cannot
		// authorize publishing a stopped writer or releasing its lease.
		if (!snapshot.live.length && !snapshot.unverified) quarantined = true;
		return snapshot;
	};
	if (reaper) {
		const rejectConfirmation = () => { throw new Error("Retired RPC writer has no native supervision evidence"); };
		// The older graceful poll reads these methods again after each await.
		// An already-resolved stop is instead fenced at the pool commit boundary.
		reaper.hasConfirmedExit = () => false;
		reaper.stop = async () => rejectConfirmation();
		reaper.force = rejectConfirmation;
	}
	return {
		async reap(isExiting) {
			const deadline = performance.now() + 1_000;
			while (!isExiting()) {
				const { live, unverified } = inspect();
				if (!live.length || !reaper) return unverified;
				if (performance.now() >= deadline) return true;
				signalKnown(reaper, live);
				await delay(50);
			}
			return false;
		},
		force() {
			if (reaper) signalKnown(reaper, inspect().live);
		},
	};
}

function prepareLegacyClient(client: RpcSubprocess): LegacyStopPolicy {
	const { startup, reaper } = legacyClientRuntime(client);
	const revokeStartup = () => {
		if (typeof client.revokeStartup === "function") client.revokeStartup();
		else startup?.abort(new Error("pi RPC startup was retired"));
	};
	if (isUncontainedWriter(client)) {
		const verifiedTargets = prepareVerifiedTargets(reaper);
		revokeStartup();
		return { verifiedTargets };
	}
	revokeStartup();
	if (process.platform === "win32" || !reaper || reaper.posixSupervisor || typeof reaper.inspectUnix !== "function") return {};

	// Non-native Unix platforms keep the original scan-based retirement policy.
	const force = reaper.force;
	reaper.force = () => { throw new Error("Retired Unix RPC cleanup will retry asynchronously"); };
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
			signalError = signalKnown(reaper, live) ?? signalError;
			await delay(50);
		}
	};
	return { restoreExitForce: () => { reaper.force = force; } };
}

function adaptLegacyPool(pool: LegacyPool): RetiredPool {
	// A reachable old pool checks this flag after stopAndConfirm, including
	// when the promise already resolved before handoff but has not committed.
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
	return {
		async reapInBackground() {
			let retry = false;
			for (const [instance, lease] of pool.leases) {
				if (exiting) return false;
				try {
					if (pool.dropStorageInFlight?.(instance)) {
						retry = true;
						continue;
					}
					const client = legacyClient(pool, instance);
					const verified = client && policyFor(client).verifiedTargets;
					if (verified) {
						if (await verified.reap(() => exiting)) retry = true;
						continue;
					}
					await client?.stopAndConfirm();
					if (exiting) return false;
					if (pool.leases.get(instance) !== lease) continue;
					if (pool.dropStorageInFlight?.(instance)) {
						retry = true;
						continue;
					}
					finish(instance, lease, client);
				} catch { retry = true; /* Unconfirmed stop or release: retain the original lease. */ }
			}
			return pool.leases.size ? (retry ? false : "quarantine") : true;
		},
		reapBeforeExit() {
			exiting = true;
			for (const [instance, lease] of pool.leases) {
				try {
					if (pool.dropStorageInFlight?.(instance)) continue;
					const client = legacyClient(pool, instance);
					const policy = client && policyFor(client);
					if (policy?.verifiedTargets) {
						policy.verifiedTargets.force();
						continue;
					}
					policy?.restoreExitForce?.();
					if (!client?.killSync()) finish(instance, lease, client);
				} catch { /* Leave the lease for crash recovery. */ }
			}
		},
	};
}

/** The old disposer closes over this Set, so empty it before calling the disposer. */
export function adoptLegacyPendingReaps(): void {
	const legacy = host[pendingReaps];
	if (!legacy) return;
	for (const pool of legacy) {
		queue().adopt(pool);
		legacy.delete(pool);
	}
}

/** Take v1's state only after its disposer has enqueued the final active pool. */
export function adoptV1Retirements(): void {
	// If the old disposer created v2 for its first retirement, take it over now,
	// before that installation's first timer can run.
	existingQueue();
	const legacy = host[v1];
	if (!legacy || v1Forwarders.has(legacy)) return;
	// The v1 module keeps this object and calls add() even after takeover. Its
	// original exiting branch would synchronously reap the next retired pool.
	Object.defineProperty(legacy, "add", {
		configurable: true,
		value: (pool: RetiredPool) => queue().adopt(pool),
	});
	v1Forwarders.add(legacy);
	legacy.exiting = true;
	clearTimeout(legacy.timer);
	for (const pool of legacy.pending) queue().adopt(pool);
	legacy.pending.clear();
}

export function retirementBlockReason(): string | undefined {
	// A cached downgrade can install its queue after this module was loaded.
	adoptV1Retirements();
	adoptLegacyPendingReaps();
	return unknownRetirementBlock();
}

export function enqueueRetiredPool(pool: RetiredPool): void {
	queue().add(pool, true);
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
	existingQueue()?.retryReleases(sessionKey);
}

export function hasProjectedRecoveryReminder(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().hasProjected(sessionKey, childSessionId, mailbox);
}

export function markRecoveryReminderProjected(sessionKey: string, childSessionId: string, mailbox: string): boolean {
	return queue().markProjected(sessionKey, childSessionId, mailbox);
}

export function forgetRecoveryReminderProjection(sessionKey: string, childSessionId: string): void {
	existingQueue()?.forgetProjection(sessionKey, childSessionId);
}

export function flushRetiredPoolsBeforeExit(): void {
	existingQueue()?.beforeExit();
}
