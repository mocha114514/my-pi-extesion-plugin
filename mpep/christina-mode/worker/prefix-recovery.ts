import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { copyBytes, fsyncDirectoryBestEffort, sameFsIdentity } from "../storage-fs.ts";

const RECORD = "intent.json";
const STAGED_PREFIX = "prefix";
const COPY_OWNER = "owner.json";
const UUID = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const COPY_UUID = new RegExp(`^${UUID}$`);
const RECOVERED_FILE = new RegExp(`^recovered-${UUID}\\.jsonl$`);
const SHA256 = /^[a-f0-9]{64}$/;

interface PrefixRecovery {
	id: string;
	source: string;
	target: string;
	sourceDigest: string;
	prefixDigest: string;
	prefixBytes: number;
}

function stat(file: string): fs.Stats | undefined {
	try { return fs.lstatSync(file); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

function copyPrefix(id: string): string {
	return `.prefix-copy-${createHash("sha256").update(id).digest("hex")}-`;
}

/** Remove only this session's unpublished private staging files under the slot lease. */
export function recoverUnpublishedPrefixes(dir: string, id: string, source: string): void {
	const prefix = copyPrefix(id);
	const base = path.basename(source);
	let sourceDigest: string | undefined;
	for (const name of fs.readdirSync(dir)) {
		if (!name.startsWith(prefix) || !COPY_UUID.test(name.slice(prefix.length))) continue;
		const stage = path.join(dir, name);
		if (!stat(stage)?.isDirectory()) continue;
		const entries = fs.readdirSync(stage);
		if (!entries.includes(COPY_OWNER) || entries.some(entry => {
			if (entry !== COPY_OWNER && entry !== STAGED_PREFIX && entry !== RECORD) return true;
			const info = stat(path.join(stage, entry));
			return !info?.isFile() || info.nlink !== 1;
		})) continue;
		let owner: { id?: unknown; source?: unknown; sourceDigest?: unknown } | null;
		try { owner = JSON.parse(fs.readFileSync(path.join(stage, COPY_OWNER), "utf8")); }
		catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
			continue; // A missing or torn record cannot prove ownership.
		}
		// The namespace is only a filter. Even the same ID can have a different source.
		if (owner?.id !== id || owner.source !== base ||
			typeof owner.sourceDigest !== "string" || !SHA256.test(owner.sourceDigest)) continue;
		sourceDigest ??= digests(source, 0).full;
		if (sourceDigest !== owner.sourceDigest) continue;
		for (const entry of [STAGED_PREFIX, RECORD, COPY_OWNER]) {
			if (entries.includes(entry)) fs.unlinkSync(path.join(stage, entry));
		}
		fs.rmdirSync(stage);
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync unpublished prefix cleanup.");
	}
}

function transactionPath(dir: string, source: string, id: string): string {
	const key = createHash("sha256").update(JSON.stringify([source, id])).digest("hex");
	return path.join(dir, `.prefix-recovery-${key}`);
}

function digests(file: string, prefixBytes: number): { full: string; prefix: string } {
	const info = stat(file);
	if (!info?.isFile() || info.nlink !== 1 || info.size < prefixBytes) throw new Error(`Unverified prefix recovery file: ${file}`);
	const full = createHash("sha256");
	const prefix = createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let remaining = prefixBytes;
		for (let n = 0; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0;) {
			full.update(chunk.subarray(0, n));
			const count = Math.min(remaining, n);
			if (count) prefix.update(chunk.subarray(0, count));
			remaining -= count;
		}
		if (remaining) throw new Error("Worker transcript changed during prefix recovery.");
		return { full: full.digest("hex"), prefix: prefix.digest("hex") };
	} finally {
		fs.closeSync(fd);
	}
}

function readTransaction(dir: string, source: string, id: string): PrefixRecovery | undefined {
	const transaction = transactionPath(dir, source, id);
	const info = stat(transaction);
	if (!info) return undefined;
	const file = path.join(transaction, RECORD);
	const recordInfo = info.isDirectory() ? stat(file) : undefined;
	if (!recordInfo?.isFile() || recordInfo.nlink !== 1) throw new Error("Unverified worker prefix recovery transaction.");
	const record: PrefixRecovery = JSON.parse(fs.readFileSync(file, "utf8"));
	if (record?.source !== source || record.id !== id || typeof record.target !== "string" ||
		!RECOVERED_FILE.test(record.target) ||
		typeof record.sourceDigest !== "string" || !SHA256.test(record.sourceDigest) ||
		typeof record.prefixDigest !== "string" || !SHA256.test(record.prefixDigest) ||
		!Number.isSafeInteger(record.prefixBytes) || record.prefixBytes < 1) {
		throw new Error("Invalid worker prefix recovery transaction.");
	}
	return record;
}

function verifyTarget(file: string, record: PrefixRecovery): void {
	if (digests(file, record.prefixBytes).full !== record.prefixDigest) throw new Error(`Recovered prefix changed: ${file}`);
}

/** Resolve two visible copies only when a committed, byte-verified transaction joins them. */
export function linkedPrefixSource(dir: string, id: string, files: string[]): string | undefined {
	if (files.length !== 2) return undefined;
	for (const [source, target] of [files, [...files].reverse()]) {
		const record = readTransaction(dir, path.basename(source), id);
		if (!record || record.target !== path.basename(target)) continue;
		const bytes = digests(source, record.prefixBytes);
		if (bytes.full !== record.sourceDigest || bytes.prefix !== record.prefixDigest) {
			throw new Error(`Recovered prefix source changed: ${source}`);
		}
		verifyTarget(target, record);
		return source;
	}
	return undefined;
}

function initializeCopyOwner(stage: string, id: string, source: string, sourceDigest: string): void {
	const readIdentity = (file: string) => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
	const original = readIdentity(stage);
	if (!original?.isDirectory() || original.ino === 0n) throw new Error("Unverified worker prefix staging directory.");
	const owner = path.join(stage, COPY_OWNER);
	let created: fs.BigIntStats | undefined;
	try {
		const fd = fs.openSync(owner, "wx", 0o600);
		try {
			created = fs.fstatSync(fd, { bigint: true });
			fs.writeFileSync(fd, JSON.stringify({ id, source, sourceDigest }), "utf8");
			fs.fsyncSync(fd);
		} finally { fs.closeSync(fd); }
	} catch (error) {
		// A torn first record cannot prove ownership on a later pass. We can
		// still prove both identities here; never recursively remove the stage.
		try {
			if (sameFsIdentity(original, readIdentity(stage))) {
				if (created && sameFsIdentity(created, readIdentity(owner))) fs.unlinkSync(owner);
				if (sameFsIdentity(original, readIdentity(stage))) {
					fs.rmdirSync(stage);
					fsyncDirectoryBestEffort(path.dirname(stage));
				}
			}
		} catch { /* Leave unverified entries untouched and preserve the original error. */ }
		throw error;
	}
}

/** Publish a receipt before moving the verified prefix into the visible archive namespace. */
export function recoverPrefix(dir: string, source: string, id: string, length: number): string {
	const base = path.basename(source);
	const transaction = transactionPath(dir, base, id);
	const expected = digests(source, length);
	let record = readTransaction(dir, base, id);
	if (record) {
		if (record.sourceDigest !== expected.full || record.prefixDigest !== expected.prefix || record.prefixBytes !== length) {
			throw new Error(`Recovered prefix source changed: ${source}`);
		}
	} else {
		record = {
			id, source: base, target: `recovered-${randomUUID()}.jsonl`,
			sourceDigest: expected.full, prefixDigest: expected.prefix, prefixBytes: length,
		};
		const stage = path.join(dir, `${copyPrefix(id)}${randomUUID()}`);
		fs.mkdirSync(stage, { mode: 0o700 });
		// Keep interrupted staging recognizable for the next exclusive recovery pass.
		initializeCopyOwner(stage, id, base, expected.full);
		if (!fsyncDirectoryBestEffort(stage) || !fsyncDirectoryBestEffort(dir)) {
			throw new Error("Could not sync unpublished prefix ownership.");
		}
		const input = fs.openSync(source, "r");
		try {
			const output = fs.openSync(path.join(stage, STAGED_PREFIX), "wx", 0o600);
			try {
				copyBytes(input, output, 0, length);
				fs.fsyncSync(output);
			} finally { fs.closeSync(output); }
		} finally { fs.closeSync(input); }
		verifyTarget(path.join(stage, STAGED_PREFIX), record);
		fs.writeFileSync(path.join(stage, RECORD), JSON.stringify(record), { flag: "wx", flush: true });
		if (!fsyncDirectoryBestEffort(stage)) throw new Error("Could not sync the worker prefix recovery transaction.");
		fs.renameSync(stage, transaction);
	}
	// The receipt must be durable before the top-level copy can become visible.
	if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync the worker prefix recovery receipt.");
	const recovered = path.join(dir, record.target);
	const staged = path.join(transaction, STAGED_PREFIX);
	if (stat(recovered)) {
		verifyTarget(recovered, record);
	} else {
		verifyTarget(staged, record);
		fs.renameSync(staged, recovered);
	}
	if (!fsyncDirectoryBestEffort(dir) || !fsyncDirectoryBestEffort(transaction)) throw new Error("Could not sync the recovered worker transcript.");
	return recovered;
}
