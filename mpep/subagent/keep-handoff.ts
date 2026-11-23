import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { publishDurable, syncCacheDirectories } from "./durable-storage.ts";
import { clearKeepPosixWitness, reserveKeepPosixWitness, sealKeepPosixWitness, verifyKeepPosixWitness } from "./keep-posix-witness.ts";
import { isValidMeta, type InstanceMeta } from "./mailbox-meta.ts";
import { restoreKeptHistoryReader, type KeptHistoryPin } from "./spawn-policy.ts";

/** This journal transfers an unfinished receipt, never permission to use a path.
 * Its presence fences every successor until an explicit keep seals the same
 * history (including a fresh file fsync) or explicit drop moves the mailbox. */
const HANDOFF = ".keep-handoff.json";
type Held = NonNullable<KeptHistoryPin["held"]>;
type Working = NonNullable<KeptHistoryPin["working"]>;

export interface PendingKeep {
	readonly meta: InstanceMeta;
	readonly text: string;
	readonly historyPin: KeptHistoryPin;
	/** A recovered pin may not yet have a usable descriptor (A may be parked). */
	proof?: string;
	handedOff?: true;
}

// Only this live reservation, not a recovered journal or a directory name,
// can finish creating a witness from the same original reader.
const unsealedPosix = new WeakMap<PendingKeep, Held>();

function historyProof(held: Held): string {
	const { file, identity, header } = held.selection;
	// Windows retains its existing evidence. A different spelling of the
	// leased mailbox (e.g. a junction) must not change the proof.
	const name = Buffer.isBuffer(file)
		? file.subarray(file.lastIndexOf(0x2f) + 1)
		: Buffer.from(path.basename(file));
	return createHash("sha256").update(JSON.stringify([
		name.toString("base64"), identity.dev.toString(), identity.ino.toString(),
		identity.birthtimeNs.toString(), header,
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

/** Called under the original directory lease, before releasing any live pin.
 * An already recovered transaction must preserve its proof even when B (or no
 * file at all) occupies A's original name through several consecutive reloads. */
export function handOffKeep(dir: string, pending: PendingKeep): void {
	const held = pending.historyPin.held;
	let proof = pending.proof;
	if (process.platform === "win32") {
		proof = held ? historyProof(held) : proof;
		if (pending.proof && proof !== pending.proof) throw new Error("The pending keep history binding changed.");
	} else if (held) {
		if (!proof) {
			proof = reserveKeepPosixWitness(dir, held);
			unsealedPosix.set(pending, held);
		} else if (unsealedPosix.get(pending) !== held) {
			verifyKeepPosixWitness(dir, proof, held, false);
		}
	}
	const record = { version: 1, meta: pending.meta, working: encodeWorking(pending.historyPin.working), history: proof ?? null };
	// Publish the non-null intent before linking. In particular an interrupted
	// late claim must not leave a recoverable `history: null` beside its link.
	// The journal's rename may succeed even if its barrier throws.
	pending.proof = proof;
	pending.handedOff = true;
	publishDurable(path.join(dir, HANDOFF), `${JSON.stringify(record)}\n`);
	if (proof && held && unsealedPosix.get(pending) === held) {
		sealKeepPosixWitness(dir, proof, held);
		unsealedPosix.delete(pending);
	}
}

/** Read only after acquiring the lease and revalidating the mailbox. Never
 * install an old transaction against another dispatch, nor guess that an
 * invalid or unreadable record means ordinary, resumable `kept` metadata. */
export function recoverKeepHandoff(dir: string, live: InstanceMeta): PendingKeep | undefined {
	const file = path.join(dir, HANDOFF);
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!entry) return undefined;
	if (!entry.isFile()) throw new Error(`Invalid keep handoff entry: ${file}`);
	const saved = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown> | null;
	const meta = saved?.meta;
	if (saved?.version !== 1 || !isValidMeta(meta) || meta.status !== "kept" ||
		meta.sessionId !== live.sessionId || meta.id !== live.id || meta.dispatchId !== live.dispatchId ||
		meta.createdAt !== live.createdAt || meta.runStartedAt !== live.runStartedAt ||
		(saved.history !== null && (typeof saved.history !== "string" || !/^[0-9a-f]{64}$/.test(saved.history)))) {
		throw new Error(`Invalid or unrelated keep handoff: ${file}`);
	}
	// Retirement can commit an observed prompt end after handing off the
	// receipt. Do not restore the older estimate from this same dispatch.
	const resumed = live.status === "kept" && live.runEndedAt !== undefined
		? { ...meta, runEndedAt: live.runEndedAt }
		: meta;
	return {
		meta: resumed, text: `${JSON.stringify(resumed, null, 2)}\n`, handedOff: true,
		proof: saved.history ?? undefined,
		historyPin: { working: decodeWorking(saved.working), startupCwd: meta.cwd, startupDirectory: meta.startupDirectory },
	};
}

export function restoreKeepReader(dir: string, pending: PendingKeep): void {
	const { proof, historyPin } = pending;
	if (!proof) return;
	if (historyPin.held) {
		if (unsealedPosix.get(pending) === historyPin.held) handOffKeep(dir, pending);
		return;
	}
	restoreKeptHistoryReader(dir, pending.meta.sessionId, historyPin, candidate => {
		if (process.platform === "win32") return historyProof(candidate) === proof;
		verifyKeepPosixWitness(dir, proof, candidate, true);
		return true;
	});
}

/** Metadata, transcript and final name have all been verified and flushed.
 * If removal or its barrier fails, the live pool keeps fencing this instance. */
export function acknowledgeKeepHandoff(dir: string, pending: PendingKeep): void {
	if (!pending.handedOff) return;
	const { proof, historyPin: { held } } = pending;
	const posix = process.platform !== "win32";
	if (posix) {
		if (Boolean(proof) !== Boolean(held)) throw new Error("The pending keep history lacks a verified POSIX witness.");
		if (proof && held) verifyKeepPosixWitness(dir, proof, held, true);
	}
	const file = path.join(dir, HANDOFF);
	const entry = fs.lstatSync(file, { throwIfNoEntry: false });
	if (entry) {
		if (posix && !entry.isFile()) throw new Error(`Invalid keep handoff entry: ${file}`);
		fs.unlinkSync(file);
	}
	syncCacheDirectories(dir);
	// An ACK barrier failure must leave the witness intact for retry. Once
	// the journal removal is durable, cleanup must never reopen the receipt.
	if (posix && proof && held) {
		try {
			clearKeepPosixWitness(dir, proof, held);
			syncCacheDirectories(dir);
		} catch (error) {
			try { process.emitWarning(`Could not clean the acknowledged POSIX keep witness: ${String(error)}`, { code: "MPEP_KEEP_WITNESS_CLEANUP" }); }
			catch { /* A diagnostic hook cannot invalidate an acknowledged keep. */ }
		}
	}
}
