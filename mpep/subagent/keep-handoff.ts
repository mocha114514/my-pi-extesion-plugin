import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { finishRecordBarrier, publishDurable, syncCacheDirectories } from "./durable-storage.ts";
import {
	clearKeepPosixWitness, KeepPosixIdentityChanged, reserveKeepPosixWitness, rollbackKeepPosixWitness,
	sealKeepPosixWitness, verifyKeepPosixWitness,
} from "./keep-posix-witness.ts";
import { isValidMeta, META_FILE, type InstanceMeta } from "./mailbox-meta.ts";
import { releaseKeptHistoryPin, restoreKeptHistoryReader, sameHistoryPath, verifyKeptHistory, type KeptHistoryPin } from "./spawn-policy.ts";

const HANDOFF = ".keep-handoff.json";
// This companion remains valid across removal of HANDOFF. It is either an
// early binding for a late claim or a conditional ACK for the same dispatch.
const CLAIM = ".keep-confirm.json";
type Held = NonNullable<KeptHistoryPin["held"]>;
type Working = NonNullable<KeptHistoryPin["working"]>;
type Phase = "pending" | "claim" | "confirm";

export interface PendingKeep {
	readonly meta: InstanceMeta;
	readonly text: string;
	readonly historyPin: KeptHistoryPin;
	proof?: string;
	/** A positively invalidated unanchored reader, not an empty intent or a receipt. */
	historyUnavailable?: true;
	handedOff?: true;
	/** An empty journal recovered from another lease does not prove that the
	 * old process never observed a file while an upgrade was failing. */
	freezeEmpty?: boolean;
	/** A conditional ACK, without an unfinished primary handoff. */
	confirmOnly?: boolean;
}

const reservations = new WeakMap<PendingKeep, Held>();

function historyProof(held: Held, unanchoredPosix = false): string {
	const { file, identity, header } = held.selection;
	const name = Buffer.isBuffer(file) ? file.subarray(file.lastIndexOf(0x2f) + 1) : Buffer.from(path.basename(file));
	return createHash("sha256").update(JSON.stringify([
		name.toString("base64"), identity.dev.toString(), identity.ino.toString(),
		unanchoredPosix ? "unanchored-posix-keep" : identity.birthtimeNs.toString(), header,
	])).digest("hex");
}

function encodeWorking(working?: Working) {
	if (!working) return undefined;
	return { cwd: working.cwd, dev: String(working.dev), ino: String(working.ino), birthtimeNs: String(working.birthtimeNs) };
}

function decodeWorking(value: unknown): Working | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object") throw new Error("Invalid keep handoff cwd.");
	const r = value as Record<string, unknown>;
	if (typeof r.cwd !== "string" || !path.isAbsolute(r.cwd)) throw new Error("Invalid keep handoff cwd path.");
	const integer = (v: unknown): bigint => {
		if (typeof v !== "string" || !/^-?\d{1,30}$/.test(v)) throw new Error("Invalid keep handoff directory identity.");
		return BigInt(v);
	};
	return { cwd: r.cwd, dev: integer(r.dev), ino: integer(r.ino), birthtimeNs: integer(r.birthtimeNs) };
}

function record(pending: PendingKeep, phase: Phase): string {
	return JSON.stringify({
		version: 1, phase, meta: pending.meta, working: encodeWorking(pending.historyPin.working), history: pending.proof ?? null,
		historyUnavailable: pending.historyUnavailable,
	}) + "\n";
}

/** Save the binding (or a non-reselectable empty intent) before publishing
 * kept metadata. Retiring a pool transfers its gate, not a successful keep:
 * a damaged sealed witness must not prevent an explicitly authorized drop. */
export function handOffKeep(dir: string, pending: PendingKeep, transferOnly = false): void {
	const held = pending.historyPin.held;
	const wasEmpty = !pending.proof;
	if (pending.confirmOnly && wasEmpty && !held) {
		// A second handoff must not replace a confirmed empty keep with an
		// unfinished empty intent, which cold recovery can only explicitly drop.
		publishDurable(path.join(dir, CLAIM), record(pending, "confirm"));
		return;
	}
	if (held && process.platform === "win32") {
		const proof = historyProof(held);
		if (pending.proof && pending.proof !== proof) throw new Error("The pending keep history binding changed.");
		pending.proof = proof;
	} else if (held && !pending.proof) {
		try {
			pending.proof = reserveKeepPosixWitness(dir, held);
			reservations.set(pending, held);
		} catch (error) {
			if (!transferOnly || !(error instanceof KeepPosixIdentityChanged)) throw error;
			// The original name was positively invalidated before an anchor was
			// available. Persist a drop-only binding, never an empty transaction
			// or a credential that can authenticate another file after FD release.
			pending.proof = historyProof(held, true);
			pending.historyUnavailable = true;
		}
	}
	pending.confirmOnly = false;
	if (pending.handedOff && held && wasEmpty && pending.proof) {
		// If the primary upgrade fails, the companion still proves A. If
		// writing the companion fails instead, the live retry below the pool's
		// error boundary attempts the primary with the already captured proof.
		publishDurable(path.join(dir, CLAIM), record(pending, "claim"));
	}
	publishDurable(path.join(dir, HANDOFF), record(pending, "pending"), () => { pending.handedOff = true; });
	pending.handedOff = true;
	if (held && process.platform !== "win32" && pending.proof && !pending.historyUnavailable) {
		try {
			if (transferOnly || reservations.get(pending) === held) {
				sealKeepPosixWitness(dir, pending.proof, held);
				reservations.delete(pending);
			} else verifyKeepPosixWitness(dir, pending.proof, held, false);
		} catch (error) {
			// A known broken binding remains a fence, with its original proof.
			// I/O failures instead retain the live reader and lease for another try.
			if (!transferOnly || !(error instanceof KeepPosixIdentityChanged)) throw error;
		}
	}
}

function readRecord(dir: string, name: string, live: InstanceMeta): PendingKeep | undefined {
	const file = path.join(dir, name);
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!entry) return undefined;
	if (!entry.isFile()) throw new Error(`Invalid keep handoff entry: ${file}`);
	const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
	const meta = saved?.meta;
	if (saved?.version !== 1 || !isValidMeta(meta) || meta.status !== "kept" ||
		(name === CLAIM ? saved.phase !== "claim" && saved.phase !== "confirm" : saved.phase !== undefined && saved.phase !== "pending") ||
		(saved.history !== null && (typeof saved.history !== "string" || !/^[0-9a-f]{64}$/.test(saved.history))) ||
		(saved.historyUnavailable !== undefined && (saved.historyUnavailable !== true || saved.history === null || saved.phase === "confirm"))) {
		throw new Error(`Invalid keep handoff: ${file}`);
	}
	if (meta.sessionId !== live.sessionId || meta.id !== live.id || meta.dispatchId !== live.dispatchId ||
		meta.createdAt !== live.createdAt || meta.runStartedAt !== live.runStartedAt) {
		// A committed dispatch revokes its predecessor's conditional ACK.
		if (name === CLAIM && saved.phase === "confirm") return undefined;
		throw new Error(`Unrelated keep handoff: ${file}`);
	}
	// A conditional ACK is not a metadata write. Subsequent reads and late
	// timing corrections for the same kept dispatch must survive recovery.
	const resumed = live.status === "kept" ? live : meta;
	return {
		meta: resumed, text: `${JSON.stringify(resumed, null, 2)}\n`, handedOff: true,
		proof: saved.history ?? undefined, historyUnavailable: saved.historyUnavailable,
		freezeEmpty: saved.history === null, confirmOnly: saved.phase === "confirm",
		historyPin: { working: decodeWorking(saved.working), startupCwd: meta.cwd, startupDirectory: meta.startupDirectory },
	};
}

export function recoverKeepHandoff(dir: string, live: InstanceMeta): PendingKeep | undefined {
	const primary = readRecord(dir, HANDOFF, live);
	const shadow = readRecord(dir, CLAIM, live);
	if (!primary) return shadow;
	if (shadow?.proof) {
		if (primary.proof && primary.proof !== shadow.proof) throw new Error("Conflicting keep history credentials.");
		primary.proof = shadow.proof;
		primary.historyUnavailable ??= shadow.historyUnavailable;
		primary.freezeEmpty = false;
	}
	return primary;
}

export function restoreKeepReader(dir: string, pending: PendingKeep): void {
	if (pending.historyUnavailable) throw new Error("The unfinished keep has no transferable history identity; only explicit drop can abandon it.");
	const { proof, historyPin } = pending;
	if (!proof) {
		if (historyPin.held?.fd !== undefined) {
			// The late reader survived a failure before the witness was reserved.
			// Upgrade the empty intent before retrying either metadata or ACK.
			handOffKeep(dir, pending);
			return;
		}
		// An empty *unfinished* handoff can mean that every attempted write of
		// A's proof failed. Even an empty directory is not a successful retry:
		// that would lift the gate before A (or a different file) reappears.
		if (pending.freezeEmpty && !pending.confirmOnly) throw new Error("The unfinished keep has no durable history identity; only explicit drop can abandon it.");
		return;
	}
	if (historyPin.held) {
		if (process.platform !== "win32") sealKeepPosixWitness(dir, proof, historyPin.held);
		return;
	}
	restoreKeptHistoryReader(dir, pending.meta.sessionId, historyPin, candidate => {
		if (process.platform === "win32") return historyProof(candidate) === proof;
		sealKeepPosixWitness(dir, proof, candidate);
		return true;
	});
}

/** Authenticate the receipt against the same reader used to choose or check
 * the path. This read-only path must not repair or create a witness. */
function withCompletedKeepSource<T>(
	dir: string, pending: PendingKeep, file: string | undefined, use: (held: Held, pin: KeptHistoryPin) => T,
): T {
	const { proof } = pending;
	if (!proof || pending.historyUnavailable) throw new Error("The prior keep cannot authenticate this session history for resume.");
	const pin: KeptHistoryPin = { ...pending.historyPin, held: undefined };
	try {
		restoreKeptHistoryReader(dir, pending.meta.sessionId, pin, candidate => {
			if (file !== undefined && !sameHistoryPath(candidate.selection.file, file)) return false;
			if (process.platform === "win32") return historyProof(candidate) === proof;
			verifyKeepPosixWitness(dir, proof, candidate, true);
			return true;
		});
		return use(pin.held!, pin);
	} finally { releaseKeptHistoryPin(pin); }
}

/** A receipt selects its original filename, not Pi's independent discovery ranking. */
export function completedKeepHistory(dir: string, pending: PendingKeep, fallbackCwd: string): string | undefined {
	if (!pending.proof && pending.freezeEmpty && !pending.historyUnavailable) return undefined;
	return withCompletedKeepSource(dir, pending, undefined, (held, pin) => {
		const file = held.selection.file;
		if (Buffer.isBuffer(file) && !isUtf8(file)) throw new Error("Cannot resume the original history: its path contains non-UTF-8 bytes.");
		if (verifyKeptHistory(dir, pending.meta.sessionId, { fallbackCwd, pin, flush: false, allowClaim: false }) !== "resumable") {
			return undefined;
		}
		return typeof file === "string" ? file : file.toString("utf8");
	});
}

/** Recheck the actual --session or warm RPC path, not just the cold-load snapshot. */
export function assertCompletedKeepSource(dir: string, pending: PendingKeep, file: string): void {
	withCompletedKeepSource(dir, pending, file, () => undefined);
}

/** An ACK cannot certify a POSIX link lost during its own directory flush. */
export function verifyAckWitness(dir: string, pending: PendingKeep): void {
	assertAckHasBinding(pending);
	if (process.platform !== "win32" && pending.proof && pending.historyPin.held) {
		verifyKeepPosixWitness(dir, pending.proof, pending.historyPin.held, true);
	}
}

export function syncKeepAck(dir: string): void {
	syncCacheDirectories(dir);
	// On Darwin a directory fsync alone may downgrade to a weaker operation.
	finishRecordBarrier(path.join(dir, META_FILE));
}

function assertAckHasBinding(pending: PendingKeep): void {
	if (pending.historyUnavailable || (!pending.proof && pending.historyPin.held?.fd !== undefined)) {
		throw new Error("Cannot acknowledge a keep without binding its pinned session history.");
	}
}

/** A recoverable conditional receipt covers the unlink and the final device
 * flush. The caller must check the live history AFTER this function returns. */
export function acknowledgeKeepHandoff(dir: string, pending: PendingKeep): void {
	assertAckHasBinding(pending);
	publishDurable(path.join(dir, CLAIM), record(pending, "confirm"));
	const file = path.join(dir, HANDOFF);
	if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.unlinkSync(file);
	syncKeepAck(dir);
}

/** Called only when kept metadata has definitely not been published. A failed
 * first journal rename is not permission to require two post-publication links. */
export function rollbackKeepHandoff(dir: string, pending: PendingKeep): void {
	const localReservation = reservations.get(pending);
	if (pending.handedOff && localReservation) throw new Error("A published keep reservation cannot be rolled back as unpublished.");
	if (pending.handedOff) {
		const file = path.join(dir, HANDOFF);
		if (fs.lstatSync(file, { throwIfNoEntry: false })) fs.unlinkSync(file);
		syncKeepAck(dir);
	}
	const held = pending.historyPin.held;
	if (process.platform !== "win32" && held && pending.proof) {
		if (localReservation === held) rollbackKeepPosixWitness(dir, pending.proof, held);
		else clearKeepPosixWitness(dir, pending.proof, held);
	}
}

/** A newer dispatch has committed. Clean only the prior transaction's own
 * receipt and authenticated witness. An interrupted cleanup is inert: proof
 * validation never transfers a stale receipt to another dispatch. */
export function discardCompletedKeep(dir: string, pending: PendingKeep): void {
	try {
		if (!readRecord(dir, CLAIM, pending.meta)?.confirmOnly) return;
		if (pending.proof && process.platform !== "win32") restoreKeepReader(dir, pending);
		fs.unlinkSync(path.join(dir, CLAIM));
		syncKeepAck(dir);
		if (pending.proof && pending.historyPin.held && process.platform !== "win32") {
			clearKeepPosixWitness(dir, pending.proof, pending.historyPin.held);
		}
	} catch (error) {
		try { process.emitWarning(`Could not clean prior keep receipt: ${String(error)}`, { code: "MPEP_KEEP_CLEANUP" }); }
		catch { /* Diagnostics never invalidate a committed dispatch. */ }
	} finally { releaseKeptHistoryPin(pending.historyPin); pending.historyPin.held = undefined; }
}
