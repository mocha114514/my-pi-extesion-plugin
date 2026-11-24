import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DropStorage, finishRecordBarrier, renameCacheEntry, syncCacheDirectories } from "./durable-storage.ts";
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

/** The live-name rename is the commit point. With the old writer lease held,
 * undo only a preparation still attached to this live directory. The caller
 * must durably publish its migration ticket before moving the directory. */
export function rollbackPreparedDrop(dir: string, leaseDir: string): void {
	const marker = readMarker(dir);
	if (!marker || !rootMatches(dir, marker.record)) return;
	const { nonce } = marker.record;
	const parent = path.dirname(dir);
	const key = path.basename(dir);
	const proofPath = proofName(leaseDir, nonce);
	const hasCommittedName = () => entry(path.join(parent, shortDrop(key, nonce))) || legacyDropExists(parent, key, nonce) ||
		entry(`${proofPath}.drained`);
	if (hasCommittedName()) return;
	const proof = readAnchor(proofPath);
	if (proof ? !sameWitness(proof, marker) || proof.stat.nlink !== 2n : marker.stat.nlink !== 1n) return;
	if (proof) fs.unlinkSync(proofPath);
	// Seal the proof unlink first. An interruption now leaves an authentic
	// marker with one link, not an orphan proof that would block migration.
	syncCacheDirectories(leaseDir);
	const markerPath = path.join(dir, ANCHOR);
	finishRecordBarrier(markerPath);
	const current = readMarker(dir);
	if (current?.stat.nlink === 1n && sameWitness(current, marker) && rootMatches(dir, marker.record) && !hasCommittedName()) {
		fs.unlinkSync(markerPath);
	}
}

const ISOLATED_ROOT = "retired";

function isolationPrefix(nonce: string): string {
	return `.retired-isolation-${nonce}-`;
}

function findIsolation(leaseDir: string, nonce: string): string | undefined {
	const prefix = isolationPrefix(nonce);
	let hold: string | undefined;
	for (const name of fs.readdirSync(leaseDir)) {
		if (!name.startsWith(prefix) || !NONCE.test(name.slice(prefix.length))) continue;
		const candidate = path.join(leaseDir, name);
		if (!entry(candidate)?.isDirectory() || !entry(path.join(candidate, ISOLATED_ROOT))) continue;
		if (hold) throw new Error(`Ambiguous subagent drop isolation: ${nonce}`);
		hold = candidate;
	}
	return hold;
}

function dropLeasePath(leaseDir: string): string {
	// Windows lease keys can be junctions. Only operate under their selected
	// physical lease directory, whose ACL must protect the lease and proofs.
	// POSIX barriers use the configured cache path, which may have symlink ancestors.
	return process.platform === "win32" && entry(leaseDir) ? fs.realpathSync.native(leaseDir) : path.resolve(leaseDir);
}

function openDropDirectory(dir: string): number {
	return fs.openSync(dir, process.platform === "win32" ? "r" : fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
}

function sameDirectory(a: fs.BigIntStats | undefined, b: fs.BigIntStats): a is fs.BigIntStats {
	return a?.isDirectory() === true && b.isDirectory() && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

/** The lease namespace, unlike the retired session name, is reserved for cleanup. */
async function finishIsolatedDrop(
	dir: string, nonce: string, leaseDir: string, storage: DropStorage, proof: Witness,
	location: { retired: string } | { hold: string },
): Promise<void> {
	const parent = path.dirname(dir);
	const pending = proofName(leaseDir, nonce);
	const done = `${pending}.drained`;
	const leaseId = entry(leaseDir);
	if (!leaseId?.isDirectory() || (process.platform !== "win32" &&
		(leaseId.uid !== BigInt(process.geteuid!()) || (leaseId.mode & 0o022n) !== 0n))) {
		throw new Error(`Unsafe subagent drop lease directory: ${leaseDir}`);
	}
	const checkLease = () => {
		const current = entry(leaseDir);
		if (!sameDirectory(current, leaseId) || current.mode !== leaseId.mode || current.uid !== leaseId.uid) {
			throw new Error(`Subagent drop lease directory changed: ${leaseDir}`);
		}
	};
	const pendingProof = readAnchor(pending);
	if (pendingProof && !sameWitness(pendingProof, proof)) throw new Error(`Pending subagent drop proof changed: ${pending}`);
	const requireProofs = () => {
		if (!sameWitness(readAnchor(done), proof) || (pendingProof && !sameWitness(readAnchor(pending), proof))) {
			throw new Error(`Subagent drop proofs changed: ${done}`);
		}
	};

	// Establish a durable recovery ticket before moving the public name. Both
	// proof links mean payload is still eligible for cleanup; .drained alone
	// means only the original marker and an otherwise empty directory may go.
	await storage.syncSurviving(parent);
	checkLease();
	if (!entry(done) && pendingProof) fs.linkSync(pending, done);
	requireProofs();
	await storage.sync(leaseDir);
	checkLease();
	requireProofs();
	finishRecordBarrier(done);

	const fresh = "retired" in location;
	const hold = fresh ? path.join(leaseDir, isolationPrefix(nonce) + randomUUID()) : location.hold;
	if (fresh) fs.mkdirSync(hold, { mode: 0o700 });
	const isolated = path.join(hold, ISOLATED_ROOT);
	const holdFd = openDropDirectory(hold);
	try {
		const holdId = fs.fstatSync(holdFd, { bigint: true });
		const checkHold = () => {
			checkLease();
			const named = entry(hold);
			if (!sameDirectory(named, holdId) || (process.platform !== "win32" &&
				(named.uid !== BigInt(process.geteuid!()) || (named.mode & 0o077n) !== 0n))) {
				throw new Error(`Subagent drop isolation directory changed: ${hold}`);
			}
		};
		checkHold();
		const source = fresh ? location.retired : isolated;
		if (!isAnchored(source, proof)) throw new Error(`Subagent drop lost its anchor: ${source}`);
		const fd = openDropDirectory(source);
		try {
			if (!identityMatches(fs.fstatSync(fd, { bigint: true }), proof.record)) {
				throw new Error(`Subagent drop directory changed: ${source}`);
			}
			const checkIsolated = () => {
				checkHold();
				if (!isAnchored(isolated, proof)) throw new Error(`Subagent drop lost its isolated anchor: ${isolated}`);
			};
			if (source !== isolated) {
				// Make the receiving namespace durable before the same-volume move.
				// The source can change during rename: the result grants no authority
				// until reauthenticated. Never restore over a public replacement.
				await storage.sync(hold);
				checkHold();
				if (entry(isolated) || !isAnchored(source, proof)) throw new Error(`Subagent drop isolation paths changed: ${source}`);
				fs.renameSync(source, isolated);
			}
			checkIsolated();
			await storage.sync(hold);
			await storage.syncSurviving(parent);
			requireProofs();
			checkIsolated();

			if (pendingProof) {
				const prefix = Buffer.from(`${isolated}/`);
				for (const name of payloadNames(isolated)) {
					if (isAnchorName(name)) continue;
					checkIsolated();
					// Preserve the original POSIX name bytes, including invalid UTF-8.
					const payload = typeof name === "string" ? path.join(isolated, name) : Buffer.concat([prefix, name]);
					fs.rmSync(payload, { recursive: true, force: true });
				}
				await storage.sync(isolated);
				requireProofs();
				checkIsolated();
				fs.unlinkSync(pending);
				await storage.sync(leaseDir);
			}
			if (!sameWitness(readAnchor(done), proof)) throw new Error(`Drained subagent drop proof changed: ${done}`);
			finishRecordBarrier(done);
			checkIsolated();
			const names = payloadNames(isolated);
			if (names.length !== 1 || !isAnchorName(names[0])) {
				throw new Error(`Drained subagent directory acquired new contents: ${isolated}`);
			}
			checkIsolated();
			const marker = path.join(isolated, ANCHOR);
			fs.unlinkSync(marker);
			try {
				checkHold();
				if (!rootMatches(isolated, proof.record)) throw new Error(`Isolated subagent drop directory changed: ${isolated}`);
				fs.rmdirSync(isolated);
			} catch (error) {
				// Keep the root pinned while restoring the witness after an ordinary
				// failure. A crash without the marker leaves an unprovable shell.
				checkHold();
				if (rootMatches(isolated, proof.record) && sameWitness(readAnchor(done), proof)) {
					try { fs.linkSync(done, marker); } catch { /* Preserve an unproven shell instead. */ }
				}
				throw error;
			}
		} finally { fs.closeSync(fd); }
		checkHold();
		fs.rmdirSync(hold);
	} finally { fs.closeSync(holdFd); }
	await storage.sync(leaseDir);
}

/** Recover isolated drops through the existing drained-proof discovery path. */
export async function reapOrphanDrop(dir: string, nonce: string, leaseDir: string, storage: DropStorage): Promise<void> {
	if (!NONCE.test(nonce)) return;
	leaseDir = dropLeasePath(leaseDir);
	const parent = path.dirname(dir);
	const key = path.basename(dir);
	const done = `${proofName(leaseDir, nonce)}.drained`;
	const proof = readAnchor(done);
	if (proof?.record.nonce !== nonce) return;
	const hold = findIsolation(leaseDir, nonce);
	if (hold) await finishIsolatedDrop(dir, nonce, leaseDir, storage, proof, { hold });
	const canReap = () => !entry(path.join(parent, shortDrop(key, nonce))) &&
		!legacyDropExists(parent, key, nonce) && !rootMatches(dir, proof.record);
	if (!canReap()) return;
	await storage.syncSurviving(parent);
	// A failure after rmdir can leave a replayable removal in the lease tree.
	await storage.sync(leaseDir);
	const current = readAnchor(done);
	if (current?.stat.nlink === 1n && sameWitness(current, proof) && canReap() && !findIsolation(leaseDir, nonce)) {
		finishRecordBarrier(done);
		fs.unlinkSync(done);
	}
}

/** Never destructively traverse the public retirement name. */
export async function finishDrop(dir: string, drop: Drop, leaseDir: string, storage: DropStorage): Promise<void> {
	const { retired, nonce } = drop;
	if (!NONCE.test(nonce)) throw new Error(`Invalid subagent drop nonce: ${nonce}`);
	leaseDir = dropLeasePath(leaseDir);
	const pending = proofName(leaseDir, nonce);
	const drained = readAnchor(`${pending}.drained`);
	if (!entry(retired) || (drained && findIsolation(leaseDir, nonce))) return reapOrphanDrop(dir, nonce, leaseDir, storage);
	const proof = drained ?? readAnchor(pending);
	if (proof?.record.nonce !== nonce || !isAnchored(retired, proof)) {
		throw new Error(`No matching proof for retired subagent directory: ${retired}`);
	}
	await finishIsolatedDrop(dir, nonce, leaseDir, storage, proof, { retired });
	await reapOrphanDrop(dir, nonce, leaseDir, storage);
}
