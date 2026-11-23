import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { KeptHistoryPin } from "./spawn-policy.ts";

type Held = NonNullable<KeptHistoryPin["held"]>;
type Inode = Pick<fs.BigIntStats, "dev" | "ino">;

const PREFIX = ".keep-posix-witness-";
const LINKS = ["original", "anchor"] as const;
const STAT = { bigint: true, throwIfNoEntry: false } as const;
const DIRECTORY_FLAGS = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;

function unverified(): Error {
	return new Error("Cannot verify the original POSIX keep history. Restore the original and its witness, or choose explicit drop to discard the mailbox.");
}

function sameInode(a: Inode, b: Inode): boolean {
	return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function privateDirectory(entry?: fs.BigIntStats): entry is fs.BigIntStats {
	return !!entry?.isDirectory() && entry.uid === BigInt(process.geteuid!()) && (entry.mode & 0o077n) === 0n;
}

function withDirectory<T>(dir: string, use: (root: fs.BigIntStats, fd: number, checkName: () => void) => T): T {
	const entry = fs.lstatSync(dir, STAT);
	if (!privateDirectory(entry)) throw unverified();
	const fd = fs.openSync(dir, DIRECTORY_FLAGS);
	try {
		const root = fs.fstatSync(fd, { bigint: true });
		if (!privateDirectory(root) || !sameInode(entry, root)) throw unverified();
		const checkName = () => {
			const current = fs.lstatSync(dir, STAT);
			if (!privateDirectory(current) || !sameInode(root, current)) throw unverified();
		};
		checkName();
		return use(root, fd, checkName);
	} finally { fs.closeSync(fd); }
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

function binding(nonce: string, root: Inode, pinned: Inode, held: Held): string {
	// Keep the journal's existing 64-hex field: 128 bits locate the private
	// namespace, 128 bind the original leaf and header to the witnessed inode.
	// Neither inode nor this digest is standalone evidence. The hard link is
	// what keeps the inode allocated through later leases. Do not hash times:
	// on some POSIX filesystems Node reports ctime as birthtime, even for dirs.
	const digest = createHash("sha256").update(JSON.stringify([
		"keep-posix-witness-v1", nonce, String(root.dev), String(root.ino),
		String(pinned.dev), String(pinned.ino), leaf(held).toString("base64"), held.selection.header,
	])).digest("hex");
	return nonce + digest.slice(0, 32);
}

function witnessPath(dir: string, proof: string): string {
	if (!/^[0-9a-f]{64}$/.test(proof)) throw unverified();
	return path.join(dir, PREFIX + proof.slice(0, 32));
}

function withWitness<T>(
	dir: string, proof: string, held: Held,
	use: (aliases: string[], pinned: fs.BigIntStats, fd: number, checkName: () => void) => T,
): T {
	return withDirectory(dir, (root, fd, checkName) => {
		const pinned = reader(held);
		if (binding(proof.slice(0, 32), root, pinned, held) !== proof) throw unverified();
		return use(LINKS.map(name => path.join(dir, name)), pinned, fd, checkName);
	});
}

/** Reserve a new namespace, but do not link a file until its intent is durable. */
export function reserveKeepPosixWitness(dir: string, held: Held): string {
	const pinned = reader(held);
	const nonce = randomBytes(16).toString("hex");
	const witness = path.join(dir, PREFIX + nonce);
	fs.mkdirSync(witness, { mode: 0o700 });
	return withDirectory(witness, root => binding(nonce, root, pinned, held));
}

/** Only the lease that reserved the intent, with the original live reader,
 * can create the link. Never complete a recovered intent from its path alone. */
export function sealKeepPosixWitness(dir: string, proof: string, held: Held): void {
	withWitness(witnessPath(dir, proof), proof, held, (aliases, pinned, fd, checkName) => {
		const source = original(dir, held);
		// Either private link alone prevents inode reuse if the other name is
		// lost or substituted; verification still requires both to be intact.
		for (const alias of aliases) {
			const entry = fs.lstatSync(alias, STAT);
			assertLink(fs.lstatSync(source, STAT), pinned);
			if (entry === undefined) {
				checkName();
				// link() never replaces the destination. The source may change;
				// the same live reader must still match it and the new link.
				fs.linkSync(source, alias);
			}
			assertLink(fs.lstatSync(alias, STAT), pinned);
		}
		const verify = () => {
			assertLink(fs.lstatSync(source, STAT), reader(held));
			for (const alias of aliases) assertLink(fs.lstatSync(alias, STAT), pinned);
			checkName();
		};
		verify();
		fs.fsyncSync(fd);
		verify();
	});
}

/** Recovery and ACK require the original name as well as the private alias.
 * A transfer of an already seated witness can preserve it while A is parked. */
export function verifyKeepPosixWitness(dir: string, proof: string, held: Held, requireOriginal: boolean): void {
	withWitness(witnessPath(dir, proof), proof, held, (aliases, pinned, _fd, checkName) => {
		for (const alias of aliases) assertLink(fs.lstatSync(alias, STAT), pinned);
		if (requireOriginal) assertLink(fs.lstatSync(original(dir, held), STAT), pinned);
		checkName();
	});
}

/** Called only once the journal removal is durable. Quarantine into a fresh
 * private directory before unlinking: a substituted name is not authority to
 * delete anything. An interrupted or unsafe cleanup can leave hidden debris;
 * it is never consulted as a receipt and explicit drop can retire it. */
export function clearKeepPosixWitness(dir: string, proof: string, held: Held): void {
	verifyKeepPosixWitness(dir, proof, held, false);
	const quarantine = fs.mkdtempSync(path.join(dir, ".keep-posix-ack-"));
	withDirectory(quarantine, (_root, _fd, checkQuarantine) => {
		const quarantined = path.join(quarantine, "witness");
		fs.renameSync(witnessPath(dir, proof), quarantined);
		withWitness(quarantined, proof, held, (aliases, pinned, _fd, checkName) => {
			for (const alias of aliases) assertLink(fs.lstatSync(alias, STAT), pinned);
			for (const alias of aliases) {
				checkName();
				assertLink(fs.lstatSync(alias, STAT), pinned);
				fs.unlinkSync(alias);
			}
			checkName();
			// Never recursively remove an unrecognized entry.
			fs.rmdirSync(quarantined);
		});
		checkQuarantine();
		fs.rmdirSync(quarantine);
	});
}
