import * as fs from "node:fs";
import { dirname, join, toNamespacedPath } from "node:path";
import { hasTemporaryLeaseCleanup, releaseUnregisteredLease } from "./drop-cleanup.ts";
import { rollbackPreparedDrop } from "./drop-storage.ts";
import { finishRecordBarrier, publishDurable, syncCacheDirectories, syncFile } from "./durable-storage.ts";
import { claimInstanceLease, confirmMigrationFence, type InstanceLease } from "./lease.ts";
import { isValidMeta, META_FILE, SAFE_ID, type InstanceMeta } from "./mailbox-meta.ts";
import {
	canonicalId, instanceDir, instanceLeaseDir, legacySessionIdDirectory, legacyV2MainSessionKey, mainSessionDir,
	mainSessionStorageKey, sanitizeId, type MainSessionIdentity,
} from "./paths.ts";

const MOVE_PENDING = ".main-session-migration.json";

export type LegacyMigrationState = "migrated" | "unproven" | "unfenced" | "pending" | "busy" | "conflict" | "unavailable";

export interface LegacyMigrationResult {
	readonly layout: "session-id" | "v2";
	/** Canonical instance key; absent if the source parent could not be read. */
	readonly key?: string;
	readonly state: LegacyMigrationState;
}

export interface VerifiedLegacyMailbox extends LegacyMigrationResult {
	readonly id: string;
	readonly key: string;
	readonly name: string;
	readonly state: Exclude<LegacyMigrationState, "unproven">;
}

export class PendingLegacyMoveError extends Error {
	constructor(readonly state: "busy" | "unavailable", cause?: unknown) {
		super(`Subagent migration is ${state}.`, { cause });
	}
}

interface LegacyProbeOptions {
	readonly onVerified?: (mailbox: VerifiedLegacyMailbox) => void;
	readonly onAbsent?: (layout: LegacyMigrationResult["layout"], name: string) => void;
	/** Enumerate candidates anew but check their identities only, never migrate them. */
	readonly suffix?: string;
	/** Creation reserves the canonical slot without importing a different raw ID. */
	readonly reserveCanonical?: boolean;
	/** Previously verified spellings supplement the two historical point paths. */
	readonly known?: readonly VerifiedLegacyMailbox[];
}

/** Embed this binding as `mainSession` in meta.json when creating a mailbox.
 * Never infer it later from a directory, a child session, or the open session. */
export function matchesMainSessionIdentity(value: unknown, expected: MainSessionIdentity): boolean {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const record = value as Partial<MainSessionIdentity>;
	return record.kind === expected.kind && record.sessionId === expected.sessionId && record.path === expected.path;
}

function readBoundMeta(dir: string, key: string, expected: MainSessionIdentity): InstanceMeta | undefined {
	const file = join(dir, META_FILE);
	if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
	let value: unknown;
	try { value = JSON.parse(fs.readFileSync(file, "utf8")); }
	catch (error) { if (error instanceof SyntaxError) return undefined; else throw error; }
	if (isValidMeta(value) && canonicalId(value.id) === key &&
		matchesMainSessionIdentity((value as InstanceMeta & { mainSession?: unknown }).mainSession, expected)) return value;
}

interface Move {
	readonly from: string;
	readonly to: string;
	readonly oldKey: string;
	readonly newKey: string;
	readonly key: string;
	readonly meta: InstanceMeta;
	readonly expected: MainSessionIdentity;
}

function plainDirectory(dir: string): boolean {
	const entry = fs.lstatSync(dir, { throwIfNoEntry: false });
	if (!entry) return false;
	if (!entry.isDirectory()) throw new Error(`Invalid subagent migration directory: ${dir}`);
	return true;
}

function verifyLeaseTree(dir: string): void {
	if (plainDirectory(dirname(dir)) && plainDirectory(dir)) plainDirectory(join(dir, ".rolling"));
}

function sameMailbox(a: InstanceMeta, b: InstanceMeta): boolean {
	return a.id === b.id && a.sessionId === b.sessionId && a.createdAt === b.createdAt;
}

function migrationTicket({ oldKey, newKey, meta }: Move): string {
	return JSON.stringify([oldKey, newKey, meta.id, meta.sessionId, meta.createdAt]);
}

function finishMove(move: Move, destination: InstanceLease): void {
	const { from, to, key, expected, meta } = move;
	destination.assertHeld();
	const current = plainDirectory(to) && readBoundMeta(to, key, expected);
	const ticket = join(to, MOVE_PENDING);
	if (!current || !sameMailbox(current, meta) || !fs.lstatSync(ticket, { throwIfNoEntry: false })?.isFile() ||
		fs.readFileSync(ticket, "utf8") !== migrationTicket(move) || fs.lstatSync(from, { throwIfNoEntry: false })) {
		throw new Error("Cannot verify the subagent mailbox migration.");
	}
	// The ticket moves with the payload, so even a lost rename reply leaves a
	// retryable transaction. Both parents must be durable before it is removed.
	const metaFile = join(to, META_FILE);
	syncFile(metaFile);
	syncCacheDirectories(dirname(from), true);
	syncCacheDirectories(to);
	finishRecordBarrier(metaFile);
	fs.unlinkSync(ticket); // A resurrected ticket only repeats these barriers.
}

/** A pending destination is not readable/claimable by the pool until its move is sealed. */
export function resumeLegacyMainSessionMove(identity: MainSessionIdentity, meta: InstanceMeta): boolean {
	const key = canonicalId(meta.id);
	const newKey = mainSessionStorageKey(identity);
	const to = instanceDir(newKey, key);
	if (!fs.lstatSync(join(to, MOVE_PENDING), { throwIfNoEntry: false })) return false;
	const oldKey = legacyV2MainSessionKey(identity);
	const from = instanceDir(oldKey, key);
	const oldLeaseDir = instanceLeaseDir(oldKey, key);
	const newLeaseDir = instanceLeaseDir(newKey, key);
	let destination: InstanceLease | undefined;
	try {
		if (!plainDirectory(dirname(to))) throw new Error("Subagent migration destination is missing.");
		verifyLeaseTree(oldLeaseDir);
		verifyLeaseTree(newLeaseDir);
		if (hasTemporaryLeaseCleanup(newLeaseDir)) throw new PendingLegacyMoveError("busy");
		const claim = claimInstanceLease(newLeaseDir);
		if ("foreignOwner" in claim) throw new PendingLegacyMoveError("busy");
		destination = claim.lease;
		// A competing mover may have completed between the point probe and election.
		if (!fs.lstatSync(join(to, MOVE_PENDING), { throwIfNoEntry: false })) return true;
		plainDirectory(dirname(from));
		confirmMigrationFence(oldLeaseDir, newKey);
		finishMove({ from, to, oldKey, newKey, key, expected: identity, meta }, destination);
		return true;
	} catch (error) {
		if (error instanceof PendingLegacyMoveError) throw error;
		throw new PendingLegacyMoveError("unavailable", error);
	} finally {
		if (destination) releaseUnregisteredLease(newKey, newLeaseDir, destination);
	}
}

/** Committed deletion proofs authorize housekeeping, not adoption of a live mailbox. */
export function canRecoverLegacyDrops(identity: MainSessionIdentity, key: string): boolean {
	const dir = instanceDir(legacyV2MainSessionKey(identity), key);
	return !plainDirectory(dirname(dir)) || !plainDirectory(dir) || readBoundMeta(dir, key, identity) !== undefined;
}

function moveV2(move: Move, matchesRelease?: (meta: InstanceMeta) => boolean): LegacyMigrationState {
	const { from, to, oldKey, newKey, key, meta, expected } = move;
	const oldLeaseDir = instanceLeaseDir(oldKey, key);
	const newLeaseDir = instanceLeaseDir(newKey, key);
	if (fs.lstatSync(to, { throwIfNoEntry: false })) return "conflict";
	verifyLeaseTree(oldLeaseDir);
	verifyLeaseTree(newLeaseDir);
	if (hasTemporaryLeaseCleanup(oldLeaseDir) || hasTemporaryLeaseCleanup(newLeaseDir)) return "busy";
	// Take the destination first so a new dispatch or a second mover cannot
	// publish over this mailbox while we fence the old writer.
	const destination = claimInstanceLease(newLeaseDir);
	if ("foreignOwner" in destination) return "busy";
	let source: InstanceLease | undefined;
	try {
		if (fs.lstatSync(to, { throwIfNoEntry: false })) return "conflict";
		const claim = claimInstanceLease(oldLeaseDir);
		if ("foreignOwner" in claim) {
			if (claim.foreignOwner.migrationTarget !== newKey) return "busy";
		} else {
			source = claim.lease;
		}
		if (!plainDirectory(dirname(from)) || !plainDirectory(from)) return "unavailable";
		const current = readBoundMeta(from, key, expected);
		if (!current || !sameMailbox(current, meta) || (matchesRelease && !matchesRelease(current))) return "unavailable";
		// A prepared drop did not commit: the authenticated mailbox is still at
		// its live name. Roll back only that preparation under the old writer
		// lease. Unresolved receipts still belong to the old layout.
		if (source && fs.lstatSync(join(from, ".drop-anchor"), { throwIfNoEntry: false })) {
			source.assertHeld();
			rollbackPreparedDrop(from, oldLeaseDir);
		}
		if (fs.lstatSync(join(from, ".drop-anchor"), { throwIfNoEntry: false }) ||
			fs.readdirSync(oldLeaseDir).some(name => name.startsWith(".drop-"))) return "busy";
		const parent = dirname(to);
		fs.mkdirSync(parent, { recursive: true });
		plainDirectory(parent);
		if (fs.statSync(from, { bigint: true }).dev !== fs.statSync(parent, { bigint: true }).dev) return "unavailable";
		publishDurable(join(from, MOVE_PENDING), migrationTicket(move));
		if (source) source.sealForMigration(newKey);
		else confirmMigrationFence(oldLeaseDir, newKey);
		// Move only the payload, leaving the old lease and receipts at the fenced
		// path. Any interruption before or after this rename is distinguishable.
		fs.renameSync(toNamespacedPath(from), toNamespacedPath(to));
		finishMove(move, destination.lease);
		return "migrated";
	} finally {
		if (source) releaseUnregisteredLease(oldKey, oldLeaseDir, source);
		releaseUnregisteredLease(newKey, newLeaseDir, destination.lease);
	}
}

/** Historical releases name a lossy v2 key. Authenticate the main-session binding
 * and the released incarnation before touching either lease. */
export function migrateReleasedV2Mailbox(
	identity: MainSessionIdentity, id: string, matches: (meta: InstanceMeta) => boolean,
): "migrated" | "unrelated" | "retry" {
	const key = canonicalId(id);
	const oldKey = legacyV2MainSessionKey(identity);
	const newKey = mainSessionStorageKey(identity);
	const from = instanceDir(oldKey, key);
	try {
		if (!plainDirectory(dirname(from)) || !plainDirectory(from)) return "unrelated";
		const meta = readBoundMeta(from, key, identity);
		if (!meta || meta.id !== id || !matches(meta)) return "unrelated";
		return moveV2({ from, to: instanceDir(newKey, key), oldKey, newKey, key, meta, expected: identity }, matches) === "migrated"
			? "migrated" : "retry";
	} catch { return "retry"; }
}

/** Probe legacy candidates on startup/list, or just one key for exact access.
 * The candidate spellings locate metadata; they never authorize a move. */
export function migrateLegacyMainSession(
	identity: MainSessionIdentity, instanceId?: string, options: LegacyProbeOptions = {},
): LegacyMigrationResult[] {
	const newKey = mainSessionStorageKey(identity);
	const oldKey = legacyV2MainSessionKey(identity);
	const oldParent = legacySessionIdDirectory(identity);
	const layouts: { layout: LegacyMigrationResult["layout"]; parent: string }[] = [
		{ layout: "v2", parent: mainSessionDir(oldKey) },
	];
	if (oldParent) layouts.push({ layout: "session-id", parent: oldParent });
	const results: LegacyMigrationResult[] = [];
	if (instanceId !== undefined) {
		const key = canonicalId(instanceId);
		const to = instanceDir(newKey, key);
		let meta: InstanceMeta | undefined;
		try {
			if (plainDirectory(dirname(to)) && plainDirectory(to) && fs.lstatSync(join(to, MOVE_PENDING), { throwIfNoEntry: false })) {
				meta = readBoundMeta(to, key, identity);
				if (meta?.id === instanceId && resumeLegacyMainSessionMove(identity, meta)) {
					options.onVerified?.({ layout: "v2", key, name: key, id: instanceId, state: "migrated" });
					results.push({ layout: "v2", key, state: "migrated" });
				}
			}
		} catch (error) {
			if (meta?.id === instanceId) {
				const state = error instanceof PendingLegacyMoveError ? error.state : "unavailable";
				options.onVerified?.({ layout: "v2", key, name: key, id: instanceId, state });
				results.push({ layout: "v2", key, state });
			}
		}
	}
	const refKey = options.suffix === undefined ? undefined : canonicalId(options.suffix);
	const inScope = (key: string) => refKey === undefined || key === refKey || key.endsWith(`-${refKey}`);
	for (const { layout, parent } of layouts) {
		const remembered = options.known?.filter(row => row.layout === layout && inScope(row.key) &&
			(instanceId === undefined || row.key === canonicalId(instanceId))) ?? [];
		let names: string[];
		try {
			if (!plainDirectory(parent)) {
				for (const row of remembered) options.onAbsent?.(layout, row.name);
				continue;
			}
			if (instanceId === undefined) {
				const entries = fs.readdirSync(parent, { withFileTypes: true });
				names = [...new Set([...remembered.map(row => row.name), ...entries.filter(entry => entry.isDirectory()).map(entry => entry.name)])];
			} else {
				const key = canonicalId(instanceId);
				if (layout === "v2") names = [key];
				else {
					// Pre-v2 writers used the original spelling for the directory itself. A late
					// publication on a case-sensitive volume is absent from our prior snapshot;
					// consult this legacy parent, but inspect metadata only for matching keys.
					const aliases = fs.readdirSync(parent).filter(name => SAFE_ID.test(name) && canonicalId(name) === key);
					names = [...new Set([key, sanitizeId(instanceId), ...remembered.map(row => row.name), ...aliases])];
				}
			}
		} catch {
			results.push({ layout, key: instanceId === undefined ? undefined : canonicalId(instanceId), state: "unavailable" });
			continue;
		}
		for (const name of names) {
			if (!SAFE_ID.test(name)) continue;
			const key = canonicalId(name);
			if (!inScope(key) || (layout === "v2" && key !== name)) continue;
			const from = join(parent, name);
			let meta: InstanceMeta | undefined;
			let state: LegacyMigrationState;
			try {
				if (!plainDirectory(from)) {
					options.onAbsent?.(layout, name);
					continue;
				}
				meta = readBoundMeta(from, key, identity);
				if (!meta) state = "unproven";
				else if (instanceId !== undefined && meta.id !== instanceId) {
					if (!options.reserveCanonical) continue;
					state = "conflict";
				// Creating a lease now would not fence a still-open pre-v2 pool.
				} else if (layout === "session-id") state = "unfenced";
				else if (refKey !== undefined) state = "pending";
				else state = moveV2({ from, to: instanceDir(newKey, key), oldKey, newKey, key, meta, expected: identity });
			} catch { state = "unavailable"; }
			if (meta && state !== "unproven") options.onVerified?.({ layout, key, name, state, id: meta.id });
			results.push({ layout, key, state });
		}
	}
	return results;
}
