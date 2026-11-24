import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DropStorage, finishRecordBarrier, renameCacheEntry } from "./durable-storage.ts";
import { assertDropRecoveryRoot, windowsDropRecoveryRoot, type DropRecoveryRoot } from "./lease.ts";
import { WITNESS_PROOF } from "./windows-drop-history-witness.ts";

const LEGACY_DROP = /^\.drop-([a-z0-9_-]+)\.([a-f0-9-]{36})$/;
const SHORT_DROP = /^\.drop\.([a-f0-9]{64})\.([a-f0-9-]{36})$/;
const KEY = /^[a-z0-9_-]+$/;
const ANCHOR = ".drop-anchor";
const ANCHOR_BYTES = Buffer.from(ANCHOR);
const NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DRAINED = /^\.drop-proof-([a-f0-9-]{36})\.drained$/;

interface Anchor {
	version: 2;
	nonce: string;
	dev: string;
	ino: string;
}

interface Witness {
	stat: fs.BigIntStats;
	record: Anchor;
}

export interface Drop {
	retired: string;
	nonce: string;
}

export interface DropRecovery {
	key: string;
	retired: Drop[];
	drained: string[];
	/** A fixed proof name was observed; the lease owner must verify it. */
	witness?: true;
	root?: DropRecoveryRoot;
}

function keyDigest(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

function shortDrop(key: string, nonce: string): string {
	return `.drop.${keyDigest(key)}.${nonce}`;
}

async function* directoryEntries(dir: string): AsyncGenerator<fs.Dirent> {
	try { yield* await fs.promises.opendir(dir); }
	catch { /* Unavailable directories are not evidence of an orphan. */ }
}

/** Stream history off the foreground list path, retaining only keys with matching candidates. */
export async function* discoverDrops(
	parent: string, leaseParent: string, active: () => boolean,
): AsyncGenerator<DropRecovery> {
	const legacy = new Map<string, Drop[]>();
	const hashed = new Map<string, { retired: Drop[]; matches: DropRecovery[] }>();
	for await (const entry of directoryEntries(parent)) {
		if (!active()) return;
		if (!entry.isDirectory()) continue;
		const short = SHORT_DROP.exec(entry.name);
		const match = short ?? LEGACY_DROP.exec(entry.name);
		if (!match || !NONCE.test(match[2])) continue;
		const [, name, nonce] = match;
		const drop = { retired: path.join(parent, entry.name), nonce };
		if (short) {
			let candidates = hashed.get(name);
			if (!candidates) hashed.set(name, candidates = { retired: [], matches: [] });
			candidates.retired.push(drop);
		} else {
			let candidates = legacy.get(name);
			if (!candidates) legacy.set(name, candidates = []);
			candidates.push(drop);
		}
	}

	// Old installations left drained proofs only under the individual lease key,
	// including after the session directory itself was removed.
	for await (const lease of directoryEntries(leaseParent)) {
		if (!active()) return;
		const windows = process.platform === "win32";
		if ((!lease.isDirectory() && !(windows && lease.isSymbolicLink())) || !KEY.test(lease.name)) continue;
		const key = lease.name;
		const group: DropRecovery = { key, retired: legacy.get(key) ?? [], drained: [] };
		try {
			if (windows) {
				group.root = windowsDropRecoveryRoot(leaseParent, key);
				if (!group.root) continue;
			}
			for await (const entry of directoryEntries(group.root?.physical ?? path.join(leaseParent, key))) {
				if (!active()) return;
				if (windows && entry.name.toLowerCase() === WITNESS_PROOF) group.witness = true;
				const match = DRAINED.exec(entry.name);
				if (match && NONCE.test(match[1])) group.drained.push(match[1]);
			}
			if (group.root) assertDropRecoveryRoot(group.root);
		} catch { continue; /* A substituted or unreadable root grants no cleanup authority. */ }
		const candidates = hashed.size ? hashed.get(keyDigest(key)) : undefined;
		if (candidates) candidates.matches.push(group);
		else if (group.retired.length || group.drained.length || group.witness) yield group;
	}
	for (const { retired, matches } of hashed.values()) {
		// An ambiguous digest must not select a key. Even an unambiguous name
		// only discovers a candidate: finishDrop still requires its hard link.
		if (matches.length === 1) matches[0].retired = matches[0].retired.concat(retired);
		for (const group of matches) {
			if (!active()) return;
			if (group.retired.length || group.drained.length || group.witness) yield group;
		}
	}
}

function entry(file: string): fs.BigIntStats | undefined {
	return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function payloadNames(dir: string): string[] | Buffer[] {
	return process.platform === "win32" ? fs.readdirSync(dir) : fs.readdirSync(dir, { encoding: "buffer" });
}

function isAnchorName(name: string | Buffer): boolean {
	// NTFS can store a case-variant payload alongside the actual marker.
	return typeof name === "string" ? name === ANCHOR : name.equals(ANCHOR_BYTES);
}

function readAnchor(file: string, marker = false): Witness | undefined {
	const stat = entry(file);
	if (!stat) return undefined;
	if (!stat.isFile() || stat.ino === 0n) throw new Error(`Invalid subagent drop anchor: ${file}`);
	if (marker && process.platform === "win32" && path.basename(fs.realpathSync.native(file)) !== ANCHOR) {
		throw new Error(`Noncanonical subagent drop anchor: ${file}`);
	}
	const record: Anchor | null = JSON.parse(fs.readFileSync(file, "utf8"));
	// V1 proofs cannot authorize deletion; their birthtime may actually be ctime.
	if (record?.version !== 2 || typeof record.nonce !== "string" || !NONCE.test(record.nonce) ||
		typeof record.dev !== "string" || !/^\d+$/.test(record.dev) ||
		typeof record.ino !== "string" || !/^-?[1-9]\d*$/.test(record.ino)) {
		throw new Error(`Invalid subagent drop anchor: ${file}`);
	}
	return { stat, record };
}

function sameWitness(a: Witness | undefined, b: Witness): boolean {
	return a?.stat.dev === b.stat.dev && a.stat.ino === b.stat.ino && a.record.nonce === b.record.nonce &&
		a.record.dev === b.record.dev && a.record.ino === b.record.ino;
}

function identityMatches(root: fs.BigIntStats | undefined, record: Anchor): boolean {
	return root?.isDirectory() === true && String(root.dev) === record.dev && String(root.ino) === record.ino;
}

function rootMatches(dir: string, record: Anchor): boolean {
	return identityMatches(entry(dir), record);
}

function proofName(leaseDir: string, nonce: string): string {
	return path.join(leaseDir, `.drop-proof-${nonce}`);
}

function readMarker(dir: string): Witness | undefined {
	return readAnchor(path.join(dir, ANCHOR), true);
}

function isAnchored(dir: string, proof: Witness): boolean {
	return rootMatches(dir, proof.record) && sameWitness(readMarker(dir), proof);
}

/** Establish a durable hard-link witness outside the directory before retiring it. */
export async function prepareDrop(dir: string, leaseDir: string, storage: DropStorage): Promise<Drop> {
	const root = entry(dir);
	if (!root?.isDirectory() || root.ino === 0n) throw new Error(`Cannot establish subagent drop identity: ${dir}`);
	const marker = path.join(dir, ANCHOR);
	let anchor = readMarker(dir);
	if (!anchor) {
		const record: Anchor = { version: 2, nonce: randomUUID(), dev: String(root.dev), ino: String(root.ino) };
		await storage.publishAnchor(marker, JSON.stringify(record));
		anchor = readMarker(dir);
	}
	if (!anchor || !rootMatches(dir, anchor.record)) throw new Error(`Subagent drop directory changed: ${dir}`);
	const { nonce } = anchor.record;
	const proofPath = proofName(leaseDir, nonce);
	if (!entry(proofPath)) fs.linkSync(marker, proofPath);
	const proof = readAnchor(proofPath);
	if (proof?.record.nonce !== nonce || !isAnchored(dir, proof)) throw new Error(`No matching subagent drop anchor: ${dir}`);
	await storage.sync(dir, leaseDir);
	if (!isAnchored(dir, proof) || !sameWitness(readAnchor(proofPath), proof)) {
		throw new Error(`Subagent drop anchor changed: ${dir}`);
	}
	// The external hard link was created after the marker publication barrier.
	finishRecordBarrier(marker);
	return { retired: path.join(path.dirname(dir), shortDrop(path.basename(dir), nonce)), nonce };
}

export function retireDrop(dir: string, drop: Drop, leaseDir: string): void {
	const proof = readAnchor(proofName(leaseDir, drop.nonce));
	if (proof?.record.nonce !== drop.nonce || !isAnchored(dir, proof) || entry(drop.retired)) {
		throw new Error(`Subagent drop paths changed before retirement: ${dir}`);
	}
	// Keep the native write-through move of the live name synchronous. Unlike
	// the private/nonce-specific moves, it must not outlive its lease owner.
	renameCacheEntry(dir, drop.retired);
}

/** Determine the result of an interrupted live-name move without trusting a pathname alone. */
export function resolveDropMove(dir: string, drop: Drop, leaseDir: string): "live" | "retired" {
	const proof = readAnchor(proofName(leaseDir, drop.nonce));
	if (proof?.record.nonce === drop.nonce) {
		if (!entry(dir) && isAnchored(drop.retired, proof)) return "retired";
		if (!entry(drop.retired) && isAnchored(dir, proof)) return "live";
	}
	throw new Error(`Cannot confirm the subagent drop move for ${dir}; the lease is still held.`);
}

function legacyDropExists(parent: string, key: string, nonce: string): boolean {
	try { return entry(path.join(parent, `.drop-${key}.${nonce}`)) !== undefined; }
	catch (error) {
		// A legal live key can be longer than the old tombstone format allowed.
		if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return false;
		throw error;
	}
}

/** A drained proof without either tombstone is useful only until the parent is durable. */
export async function reapOrphanDrop(dir: string, nonce: string, leaseDir: string, storage: DropStorage): Promise<void> {
	const parent = path.dirname(dir);
	const key = path.basename(dir);
	const done = `${proofName(leaseDir, nonce)}.drained`;
	const proof = readAnchor(done);
	if (proof?.record.nonce !== nonce || proof.stat.nlink !== 1n) return;
	const tombstonesAbsent = () => !entry(path.join(parent, shortDrop(key, nonce))) && !legacyDropExists(parent, key, nonce);
	if (!tombstonesAbsent() || rootMatches(dir, proof.record)) return;
	await storage.syncSurviving(parent);
	const current = readAnchor(done);
	if (current?.stat.nlink === 1n && sameWitness(current, proof) && tombstonesAbsent() && !rootMatches(dir, proof.record)) {
		// This surviving same-device proof seals the tombstone's removal before
		// the proof itself is discarded. Replaying the proof unlink is harmless.
		finishRecordBarrier(done);
		fs.unlinkSync(done);
	}
}

/** Only remove payload while both links still identify this exact incarnation. */
export async function finishDrop(dir: string, drop: Drop, leaseDir: string, storage: DropStorage): Promise<void> {
	const { retired, nonce } = drop;
	const pending = proofName(leaseDir, nonce);
	const done = `${pending}.drained`;
	const drained = readAnchor(done);
	const proof = drained ?? readAnchor(pending);
	const parent = path.dirname(retired);
	if (!entry(retired)) return reapOrphanDrop(dir, nonce, leaseDir, storage);
	if (proof?.record.nonce !== nonce) throw new Error(`No matching proof for retired subagent directory: ${retired}`);
	if (!drained) {
		// Make the retirement durable before deleting anything. Otherwise a crash
		// could put a partially removed payload back at the live name.
		await storage.sync(parent);
		if (!sameWitness(readAnchor(pending), proof) || !isAnchored(retired, proof)) {
			throw new Error(`Retired subagent directory lost its anchor: ${retired}`);
		}
		finishRecordBarrier(pending);
		const prefix = Buffer.from(`${retired}/`);
		for (const name of payloadNames(retired)) {
			if (isAnchorName(name)) continue;
			if (!isAnchored(retired, proof)) throw new Error(`Retired subagent directory changed during cleanup: ${retired}`);
			// Pass the original bytes to Node's recursive removal so a raw POSIX
			// name can never be redirected to its UTF-8 replacement-character lookalike.
			const payload = typeof name === "string" ? path.join(retired, name) : Buffer.concat([prefix, name]);
			fs.rmSync(payload, { recursive: true, force: true });
		}
		await storage.drain(retired, pending, done);
	} else {
		// A previous drain can fail after moving the proof but before sealing it.
		// Repeat the terminal barrier before consuming the marker in the payload.
		await storage.sync(leaseDir);
	}
	if (!sameWitness(readAnchor(done), proof)) throw new Error(`Drained subagent drop proof changed: ${done}`);
	finishRecordBarrier(done);
	if (isAnchored(retired, proof)) {
		const fd = fs.openSync(retired, "r");
		try {
			// Pin the directory ID until after the final empty-only rmdir. A
			// replacement cannot recycle it after we consume the marker.
			if (!identityMatches(fs.fstatSync(fd, { bigint: true }), proof.record) || !isAnchored(retired, proof)) {
				throw new Error(`Drained subagent directory changed: ${retired}`);
			}
			const entries = payloadNames(retired);
			if (entries.length !== 1 || !isAnchorName(entries[0])) {
				throw new Error(`Drained subagent directory acquired new contents: ${retired}`);
			}
			const marker = path.join(retired, ANCHOR);
			fs.unlinkSync(marker);
			if (rootMatches(retired, proof.record)) {
				try { fs.rmdirSync(retired); }
				catch (error) {
					// Restore the link only while the pinned directory still owns the name.
					if (rootMatches(retired, proof.record)) {
						try { fs.linkSync(done, marker); } catch { /* Preserve an unproven shell instead. */ }
					}
					throw error;
				}
			}
		} finally { fs.closeSync(fd); }
	}
	// If interrupted between unlink and rmdir, any unprovable shell/replacement
	// stays untouched. A second link means the witness is still in use elsewhere.
	await storage.syncSurviving(parent);
	const current = readAnchor(done);
	if (current?.stat.nlink === 1n && sameWitness(current, proof) && !rootMatches(dir, proof.record)) {
		finishRecordBarrier(done);
		fs.unlinkSync(done);
	}
}
