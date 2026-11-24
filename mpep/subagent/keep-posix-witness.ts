import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { KeptHistoryPin } from "./spawn-policy.ts";

type Held = NonNullable<KeptHistoryPin["held"]>;
type Inode = Pick<fs.BigIntStats, "dev" | "ino">;
type Phase = "building" | "sealed" | "legacy";
type Directory = { name: string; inode: Inode; fd: number; check: () => void };

const PREFIX = {
	building: ".keep-posix-witness-building-",
	sealed: ".keep-posix-witness-sealed-",
	legacy: ".keep-posix-witness-",
};
const SEED = "seed";
const LINKS = ["original", "anchor"] as const;
const WITNESS_LEAVES = [SEED, ...LINKS];
const STAT = { bigint: true, throwIfNoEntry: false } as const;
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY;
const reservations = new WeakMap<Held, { proof: string; inode: Inode }>();

/** A successful inspection proved a missing or different binding. A failed
 * syscall (even ENOENT after an earlier successful stat) is not that proof. */
export class KeepPosixIdentityChanged extends Error {}

function unverified(): Error {
	return new KeepPosixIdentityChanged("Cannot verify the original POSIX keep history. Restore the original and its witness, or choose explicit drop to discard the mailbox.");
}

function sameInode(a: Inode, b: Inode): boolean {
	return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function privateDirectory(entry?: fs.BigIntStats): entry is fs.BigIntStats {
	return !!entry?.isDirectory() && entry.uid === BigInt(process.geteuid!()) && (entry.mode & 0o077n) === 0n;
}

function checkPrivateName(name: string, inode: Inode): void {
	const entry = fs.lstatSync(name, STAT);
	if (!privateDirectory(entry) || !sameInode(entry, inode)) throw unverified();
}

function withPrivateDirectory<T>(name: string, use: (directory: Directory) => T): T {
	const entry = fs.lstatSync(name, STAT);
	if (!privateDirectory(entry)) throw unverified();
	const fd = fs.openSync(name, DIRECTORY_FLAGS | fs.constants.O_NOFOLLOW);
	try {
		const inode = fs.fstatSync(fd, { bigint: true });
		if (!privateDirectory(inode) || !sameInode(entry, inode)) throw unverified();
		const check = () => checkPrivateName(name, inode);
		check();
		return use({ name, inode, fd, check });
	} finally { fs.closeSync(fd); }
}

function syncMailbox(dir: string): void {
	const fd = fs.openSync(dir, DIRECTORY_FLAGS);
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function leaf(held: Held): Buffer {
	const file = held.selection.file;
	return Buffer.isBuffer(file) ? file.subarray(file.lastIndexOf(0x2f) + 1) : Buffer.from(path.basename(file));
}

function original(dir: string, held: Held): Buffer {
	return Buffer.concat([Buffer.from(`${path.resolve(dir)}/`), leaf(held)]);
}

function reader(held: Held): fs.BigIntStats {
	if (held.fd === undefined) throw unverified();
	const pinned = fs.fstatSync(held.fd, { bigint: true });
	if (!pinned.isFile() || !sameInode(pinned, held.selection.identity)) throw unverified();
	return pinned;
}

function assertLink(entry: fs.BigIntStats | undefined, pinned: Inode): void {
	if (!entry?.isFile() || !sameInode(entry, pinned)) throw unverified();
}

function binding(nonce: string, phase: Phase, root: Inode, pinned: Inode, held: Held): string {
	// Keep the existing 64-hex journal field. The nonce locates a namespace;
	// the digest binds its inode and the original leaf/header, but it cannot
	// prove inode continuity. A durable private hard link provides that proof.
	const digest = createHash("sha256").update(JSON.stringify([
		phase === "legacy" ? "keep-posix-witness-v1" : "keep-posix-witness-v2", nonce,
		String(root.dev), String(root.ino), String(pinned.dev), String(pinned.ino),
		leaf(held).toString("base64"), held.selection.header,
	])).digest("hex");
	return nonce + digest.slice(0, 32);
}

function witnessName(dir: string, nonce: string, phase: Phase): string {
	return path.join(dir, PREFIX[phase] + nonce);
}

function withWitness<T>(
	dir: string, proof: string, held: Held,
	use: (directory: Directory, pinned: Inode, phase: Phase, nonce: string) => T,
): T {
	if (!/^[0-9a-f]{64}$/.test(proof)) throw unverified();
	const nonce = proof.slice(0, 32);
	const building = fs.lstatSync(witnessName(dir, nonce, "building"), STAT);
	const sealed = fs.lstatSync(witnessName(dir, nonce, "sealed"), STAT);
	if (building && sealed) throw unverified();
	const phase = sealed ? "sealed" : building ? "building" : "legacy";
	const name = witnessName(dir, nonce, phase);
	return withPrivateDirectory(name, directory => {
		const pinned = reader(held);
		if (binding(nonce, phase, directory.inode, pinned, held) !== proof) throw unverified();
		return use(directory, pinned, phase, nonce);
	});
}

function assertLinks(directory: Directory, pinned: Inode, names: readonly string[]): void {
	for (const name of names) assertLink(fs.lstatSync(path.join(directory.name, name), STAT), pinned);
	directory.check();
}

function ensureLink(directory: Directory, name: string, source: fs.PathLike, pinned: Inode): void {
	const destination = path.join(directory.name, name);
	if (fs.lstatSync(destination, STAT) === undefined) {
		directory.check();
		assertLink(fs.lstatSync(source, STAT), pinned);
		// link() cannot replace a destination. If the source changes during the
		// syscall, the result is not authority until it matches the live reader.
		fs.linkSync(source, destination);
	}
	assertLink(fs.lstatSync(destination, STAT), pinned);
	directory.check();
}

function quarantineWitness(
	dir: string, directory: Directory, pinned: Inode, names: readonly string[], allowMissing: boolean,
): void {
	const quarantine = fs.mkdtempSync(path.join(dir, ".keep-posix-ack-"));
	withPrivateDirectory(quarantine, isolated => {
		// Rename EACH leaf into a fresh namespace before verifying and unlinking.
		// Moving just the directory would leave its old fds able to replace a
		// leaf between a check and unlink. A foreign moved object stays here.
		for (const name of names) {
			const target = path.join(isolated.name, name);
			directory.check();
			isolated.check();
			try { fs.renameSync(path.join(directory.name, name), target); }
			catch (error) {
				if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") continue;
				throw error;
			}
			assertLink(fs.lstatSync(target, STAT), pinned);
			isolated.check();
			fs.unlinkSync(target);
		}
		// Do not rmdir by the exposed source name either. An unexpected
		// namespace or any leftover entry is preserved, never removed recursively.
		const target = path.join(isolated.name, "namespace");
		directory.check();
		isolated.check();
		fs.renameSync(directory.name, target);
		checkPrivateName(target, directory.inode);
		isolated.check();
		fs.rmdirSync(target);
		isolated.check();
		fs.rmdirSync(isolated.name);
	});
}

/** Reserve a durable inode anchor before making a nonempty proof available. */
export function reserveKeepPosixWitness(dir: string, held: Held): string {
	const pinned = reader(held);
	const nonce = randomBytes(16).toString("hex");
	const name = witnessName(dir, nonce, "building");
	fs.mkdirSync(name, { mode: 0o700 });
	return withPrivateDirectory(name, directory => {
		const source = original(dir, held);
		try {
			ensureLink(directory, SEED, source, pinned);
			fs.fsyncSync(held.fd!);
			fs.fsyncSync(directory.fd);
			syncMailbox(dir);
			assertLinks(directory, pinned, [SEED]);
			assertLink(fs.lstatSync(source, STAT), pinned);
			const proof = binding(nonce, "building", directory.inode, pinned, held);
			reservations.set(held, { proof, inode: directory.inode });
			return proof;
		} catch (error) {
			// No proof escaped. Reclaim only the objects that this attempt can
			// still prove it owns; cleanup must not mask the publication error.
			try {
				quarantineWitness(dir, directory, pinned, WITNESS_LEAVES, true);
				syncMailbox(dir);
			} catch { /* Unsafe or unflushable debris is never proof. */ }
			throw error;
		}
	});
}

/** Complete or recover the witness while the required original leaf is present. */
export function sealKeepPosixWitness(dir: string, proof: string, held: Held): void {
	withWitness(dir, proof, held, (directory, pinned, phase, nonce) => {
		const source = original(dir, held);
		assertLink(fs.lstatSync(source, STAT), pinned);
		if (phase !== "building") {
			assertLinks(directory, pinned, phase === "legacy" ? LINKS : WITNESS_LEAVES);
			// The previous process may have exited after the phase rename but
			// before flushing the mailbox. Do not treat that as a completed barrier.
			fs.fsyncSync(directory.fd);
			syncMailbox(dir);
			return;
		}
		assertLinks(directory, pinned, [SEED]);
		const seed = path.join(directory.name, SEED);
		for (const name of LINKS) ensureLink(directory, name, seed, pinned);
		fs.fsyncSync(directory.fd);
		assertLinks(directory, pinned, WITNESS_LEAVES);
		assertLink(fs.lstatSync(source, STAT), pinned);
		// The directory name is the durable phase. Losing a leaf of a sealed
		// witness cannot turn it back into a partially constructed witness.
		const sealed = witnessName(dir, nonce, "sealed");
		if (fs.lstatSync(sealed, STAT)) throw unverified();
		fs.renameSync(directory.name, sealed);
		syncMailbox(dir);
		checkPrivateName(sealed, directory.inode);
	});
	verifyKeepPosixWitness(dir, proof, held, true);
}

/** Check a completed witness only; optionally allow the original name to be parked. */
export function verifyKeepPosixWitness(dir: string, proof: string, held: Held, requireOriginal: boolean): void {
	withWitness(dir, proof, held, (directory, pinned, phase) => {
		if (phase === "building") throw unverified();
		assertLinks(directory, pinned, phase === "legacy" ? LINKS : WITNESS_LEAVES);
		if (requireOriginal) assertLink(fs.lstatSync(original(dir, held), STAT), pinned);
	});
}

/** Roll back a local reservation ONLY when its journal was never renamed. */
export function rollbackKeepPosixWitness(dir: string, proof: string, held: Held): void {
	const reservation = reservations.get(held);
	if (reservation?.proof !== proof) throw unverified();
	withWitness(dir, proof, held, (directory, pinned, phase) => {
		if (phase === "legacy" || !sameInode(reservation.inode, directory.inode)) throw unverified();
		quarantineWitness(dir, directory, pinned, WITNESS_LEAVES, true);
	});
	reservations.delete(held);
	syncMailbox(dir);
}

/** Cleanup after the journal removal barrier; not part of acknowledging keep. */
export function clearKeepPosixWitness(dir: string, proof: string, held: Held): void {
	withWitness(dir, proof, held, (directory, pinned, phase) => {
		if (phase === "building") throw unverified();
		const names = phase === "legacy" ? LINKS : WITNESS_LEAVES;
		assertLinks(directory, pinned, names);
		quarantineWitness(dir, directory, pinned, names, false);
	});
	reservations.delete(held);
}
