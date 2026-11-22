import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { publishDurable, renameCacheEntry, syncCacheDirectories } from "./durable-storage.ts";

// V1 tombstones have only a birthtime-based proof, which may actually be ctime.
// Never authorize removal of one with the stronger V2 recovery rules.
const DROP_NAME = /^\.drop-([a-z0-9_-]+)\.([a-f0-9-]{36})$/;
const ANCHOR = ".drop-anchor";
const NONCE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

interface Anchor {
	version: 2;
	nonce: string;
	dev: string;
	ino: string;
}

interface Drop {
	retired: string;
	nonce: string;
}

export function retiredDrop(parent: string, name: string): (Drop & { key: string }) | undefined {
	const match = DROP_NAME.exec(name);
	if (match && NONCE.test(match[2])) return { retired: path.join(parent, name), key: match[1], nonce: match[2] };
}

function entry(file: string): fs.BigIntStats | undefined {
	return fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function isAnchorName(name: string): boolean {
	return (process.platform === "win32" ? name.toLowerCase() : name) === ANCHOR;
}

function readAnchor(file: string): { stat: fs.BigIntStats; record: Anchor } | undefined {
	const stat = entry(file);
	if (!stat) return undefined;
	if (!stat.isFile() || stat.ino <= 0n) throw new Error(`Invalid subagent drop anchor: ${file}`);
	const record: Anchor | null = JSON.parse(fs.readFileSync(file, "utf8"));
	if (record?.version !== 2 || !NONCE.test(record.nonce) ||
		typeof record.dev !== "string" || !/^\d+$/.test(record.dev) ||
		typeof record.ino !== "string" || !/^[1-9]\d*$/.test(record.ino)) {
		throw new Error(`Invalid subagent drop anchor: ${file}`);
	}
	return { stat, record };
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

function isAnchored(dir: string, proof: NonNullable<ReturnType<typeof readAnchor>>): boolean {
	if (!rootMatches(dir, proof.record)) return false;
	const anchor = readAnchor(path.join(dir, ANCHOR));
	return anchor?.record.nonce === proof.record.nonce && anchor.stat.dev === proof.stat.dev && anchor.stat.ino === proof.stat.ino;
}

/** Establish a durable hard-link witness outside the directory before retiring it. */
export function prepareDrop(dir: string, leaseDir: string): Drop {
	const root = entry(dir);
	if (!root?.isDirectory() || root.ino <= 0n) throw new Error(`Cannot establish subagent drop identity: ${dir}`);
	const marker = path.join(dir, ANCHOR);
	let anchor = readAnchor(marker);
	if (!anchor) {
		const record: Anchor = { version: 2, nonce: randomUUID(), dev: String(root.dev), ino: String(root.ino) };
		publishDurable(marker, JSON.stringify(record));
		anchor = readAnchor(marker);
	}
	if (!anchor || !rootMatches(dir, anchor.record)) throw new Error(`Subagent drop directory changed: ${dir}`);
	const { nonce } = anchor.record;
	const proofPath = proofName(leaseDir, nonce);
	if (!entry(proofPath)) fs.linkSync(marker, proofPath);
	const proof = readAnchor(proofPath);
	if (proof?.record.nonce !== nonce || !isAnchored(dir, proof)) throw new Error(`No matching subagent drop anchor: ${dir}`);
	// A previous attempt may have published the marker but failed its barrier.
	syncCacheDirectories(dir);
	syncCacheDirectories(leaseDir);
	return { retired: path.join(path.dirname(dir), `.drop-${path.basename(dir)}.${nonce}`), nonce };
}

export function retireDrop(dir: string, drop: Drop, leaseDir: string): void {
	const proof = readAnchor(proofName(leaseDir, drop.nonce));
	if (proof?.record.nonce !== drop.nonce || !isAnchored(dir, proof) || entry(drop.retired)) {
		throw new Error(`Subagent drop paths changed before retirement: ${dir}`);
	}
	renameCacheEntry(dir, drop.retired);
}

/** Only remove payload while both links still identify this exact incarnation. */
export function finishDrop(drop: Drop, leaseDir: string): void {
	const { retired, nonce } = drop;
	const pending = proofName(leaseDir, nonce);
	const done = `${pending}.drained`;
	const drained = readAnchor(done);
	const proof = drained ?? readAnchor(pending);
	const parent = path.dirname(retired);
	if (entry(retired)) {
		if (proof?.record.nonce !== nonce) throw new Error(`No matching proof for retired subagent directory: ${retired}`);
		if (!drained) {
			// Make the retirement durable before deleting anything. Otherwise a crash
			// could put a partially removed payload back at the live name.
			syncCacheDirectories(parent);
			if (!isAnchored(retired, proof)) throw new Error(`Retired subagent directory lost its anchor: ${retired}`);
			for (const name of fs.readdirSync(retired)) {
				if (isAnchorName(name)) continue;
				if (!isAnchored(retired, proof)) throw new Error(`Retired subagent directory changed during cleanup: ${retired}`);
				fs.rmSync(path.join(retired, name), { recursive: true, force: true });
			}
			syncCacheDirectories(retired);
			renameCacheEntry(pending, done);
		}
		// Sync the terminal state before consuming the last witness in the payload.
		syncCacheDirectories(leaseDir);
		if (isAnchored(retired, proof)) {
			const fd = fs.openSync(retired, "r");
			try {
				// Pin the directory ID until after the final empty-only rmdir. A
				// replacement cannot recycle it after we consume the marker.
				if (!identityMatches(fs.fstatSync(fd, { bigint: true }), proof.record) || !isAnchored(retired, proof)) {
					throw new Error(`Drained subagent directory changed: ${retired}`);
				}
				const entries = fs.readdirSync(retired);
				if (entries.length !== 1 || !isAnchorName(entries[0])) {
					throw new Error(`Drained subagent directory acquired new contents: ${retired}`);
				}
				const marker = path.join(retired, ANCHOR);
				fs.unlinkSync(marker);
				if (rootMatches(retired, proof.record)) {
					try { fs.rmdirSync(retired); }
					catch (error) {
						// Most rmdir failures are retryable. Restore the link only
						// while the original, pinned directory still owns the name.
						if (rootMatches(retired, proof.record)) {
							try { fs.linkSync(done, marker); } catch { /* Preserve an unproven shell instead. */ }
						}
						throw error;
					}
				}
			} finally { fs.closeSync(fd); }
		}
		// If interrupted between unlink and rmdir, the payload is already durably
		// gone. Leave any now-unprovable shell/replacement untouched. Its nonce
		// path cannot obstruct a new instance or a subsequent drop of the same ID.
	}
	if (proof) {
		syncCacheDirectories(parent, true);
		fs.unlinkSync(drained || entry(done) ? done : pending);
	}
}
