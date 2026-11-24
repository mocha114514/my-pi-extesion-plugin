import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { matchesStartupDirectory, stampStartupDirectory, type StartupDirectoryStamp } from "./startup-directory.ts";

interface Mailbox { readonly dir: string }
export interface StartupFileRecord {
	readonly identity: StartupDirectoryStamp;
	readonly size: bigint;
	readonly sha256: string;
}

const statOptions = { bigint: true, throwIfNoEntry: false } as const;
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
type ArtifactCheck = () => boolean;
const artifacts = new WeakMap<Mailbox, Map<string, ArtifactCheck>>();
const fresh = new WeakSet<Mailbox>();

/** An existing name must not become a rollback credential just because startup reused it. */
export function trackStartupArtifacts(mailbox: Mailbox): void { fresh.add(mailbox); }
export function isTrackingStartupArtifacts(mailbox: Mailbox | undefined): boolean { return !!mailbox && fresh.has(mailbox); }
export function finishStartupArtifacts(mailbox: Mailbox): void {
	fresh.delete(mailbox);
	artifacts.delete(mailbox);
}

export function startupDirectoryAt(file: string): StartupDirectoryStamp | undefined {
	const stat = fs.lstatSync(file, statOptions);
	return stat?.isDirectory() ? stampStartupDirectory(stat) : undefined;
}

function fileRecord(stat: fs.BigIntStats, bytes: Buffer): StartupFileRecord {
	const identity = stat.isFile() && stampStartupDirectory(stat);
	if (!identity || BigInt(bytes.length) !== stat.size) throw new Error("Cannot identify a complete startup file.");
	return { identity, size: stat.size, sha256: digest(bytes) };
}

/** Read one stable regular entry, not a link or a replacement opened after lstat. */
export function inspectStartupFile(file: string, expectedSize?: bigint): StartupFileRecord | undefined {
	const entry = fs.lstatSync(file, statOptions);
	if (!entry?.isFile() || (expectedSize !== undefined && entry.size !== expectedSize)) return undefined;
	const identity = stampStartupDirectory(entry);
	if (!identity) return undefined;
	const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
	const fd = fs.openSync(file, process.platform === "win32" ? O_RDONLY : O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		const stable = (stat: fs.BigIntStats | undefined) => stat?.isFile() && matchesStartupDirectory(identity, stat) &&
			entry.size === stat.size && entry.mtimeNs === stat.mtimeNs && entry.ctimeNs === stat.ctimeNs;
		if (!stable(fs.fstatSync(fd, { bigint: true }))) return undefined;
		const bytes = fs.readFileSync(fd);
		if (!stable(fs.fstatSync(fd, { bigint: true })) || !stable(fs.lstatSync(file, statOptions))) return undefined;
		return fileRecord(entry, bytes);
	} finally { fs.closeSync(fd); }
}

export function matchesStartupFile(file: string, expected: StartupFileRecord): boolean {
	try {
		const stat = fs.lstatSync(file, statOptions);
		if (!stat?.isFile() || !matchesStartupDirectory(expected.identity, stat)) return false;
		const actual = inspectStartupFile(file, expected.size);
		const current = fs.lstatSync(file, statOptions);
		return !!actual && actual.sha256 === expected.sha256 && actual.identity.ino === expected.identity.ino &&
			actual.identity.dev === expected.identity.dev && !!current?.isFile() && matchesStartupDirectory(expected.identity, current);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ELOOP" || code === "ENOTDIR") return false;
		throw error;
	}
}

/** NTFS can give a renamed file the previous basename's creation time.
 * Rebind only when the file index and bytes still identify our staged file. */
export function recordMovedStartupFile(file: string, original: StartupFileRecord): StartupFileRecord {
	const current = inspectStartupFile(file, original.size);
	if (!current || current.identity.dev !== original.identity.dev || current.identity.ino !== original.identity.ino ||
		current.sha256 !== original.sha256) throw new Error(`Cannot authenticate the published startup file: ${file}`);
	return current;
}

/** Capture identity from the exclusively opened descriptor, not from a later scan. */
export function createStartupFile(file: string, content: string | Buffer): StartupFileRecord {
	const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
	const fd = fs.openSync(file, "wx", 0o600);
	try {
		fs.writeFileSync(fd, bytes);
		return fileRecord(fs.fstatSync(fd, { bigint: true }), bytes);
	} finally { fs.closeSync(fd); }
}

function remember(mailbox: Mailbox, file: string, verify: ArtifactCheck): void {
	const name = path.basename(file);
	let checks = artifacts.get(mailbox);
	if (!checks) artifacts.set(mailbox, checks = new Map());
	checks.set(name, verify);
}

export function isOwnedStartupArtifact(mailbox: Mailbox, name: string): boolean {
	return artifacts.get(mailbox)?.get(name)?.() === true;
}

export function recordStartupFile(mailbox: Mailbox | undefined, file: string, record: StartupFileRecord): void {
	if (mailbox && fresh.has(mailbox)) remember(mailbox, file, () => matchesStartupFile(path.join(mailbox.dir, path.basename(file)), record));
}

export function matchesStartupArtifactDirectory(
	dir: string, identity: StartupDirectoryStamp, files: ReadonlyMap<string, StartupFileRecord>,
): boolean {
	const matches = () => {
		const stat = fs.lstatSync(dir, statOptions);
		return !!stat?.isDirectory() && matchesStartupDirectory(identity, stat);
	};
	if (!matches()) return false;
	const names = fs.readdirSync(dir);
	return names.length === files.size && names.every(name => {
		const expected = files.get(name);
		return !!expected && matchesStartupFile(path.join(dir, name), expected);
	}) && matches();
}

/** Register only an exclusively created projection and its actual published leaves. */
export function recordStartupDirectory(
	mailbox: Mailbox | undefined, dir: string, identity: StartupDirectoryStamp, files: ReadonlyMap<string, StartupFileRecord>,
): void {
	if (mailbox && fresh.has(mailbox)) {
		remember(mailbox, dir, () => matchesStartupArtifactDirectory(path.join(mailbox.dir, path.basename(dir)), identity, files));
	}
}

export function writeStartupPrompt(mailbox: Mailbox, file: string, body: string): () => void {
	const assertPrompt = (record: StartupFileRecord) => () => {
		if (!matchesStartupFile(file, record)) throw new Error(`Subagent startup prompt changed: ${file}`);
	};
	const current = fs.lstatSync(file, statOptions);
	if (!current) {
		const record = createStartupFile(file, body);
		recordStartupFile(mailbox, file, record);
		return assertPrompt(record);
	}
	const owned = isOwnedStartupArtifact(mailbox, path.basename(file));
	if (!current.isFile() || (fresh.has(mailbox) && !owned)) throw new Error(`Conflicting subagent startup prompt: ${file}`);
	// Replace a regular prompt on continuation without following it. An old
	// untracked file is not promoted into a fresh-reservation credential.
	const temporary = path.join(path.dirname(file), `.prompt-${randomUUID()}.tmp`);
	const record = createStartupFile(temporary, body);
	try {
		if (fresh.has(mailbox) && !isOwnedStartupArtifact(mailbox, path.basename(file))) {
			throw new Error(`Conflicting subagent startup prompt: ${file}`);
		}
		fs.renameSync(temporary, file);
		const published = recordMovedStartupFile(file, record);
		if (owned) recordStartupFile(mailbox, file, published);
		return assertPrompt(published);
	} finally {
		if (matchesStartupFile(temporary, record)) fs.unlinkSync(temporary);
	}
}
