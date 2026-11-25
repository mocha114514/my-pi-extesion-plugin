import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

export function fsyncDirectoryBestEffort(dir: string): boolean {
	if (process.platform === "win32") return true;
	let fd: number | undefined;
	try {
		fd = fs.openSync(dir, "r");
		fs.fsyncSync(fd);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// Unsupported directory sync is benign; real writeback errors are not.
		return code === "EINVAL" || code === "ENOTSUP" || code === "EBADF" || code === "EISDIR";
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* The sync result is authoritative. */ }
		}
	}
}

/** Write and sync privately, then publish without replacing a competing path. */
export function linkPrivateArchive(file: string, content: string, prefix: string): () => boolean {
	const staged = path.join(path.dirname(file), `${prefix}${randomUUID()}.tmp`);
	const fd = fs.openSync(staged, "wx", 0o600);
	try {
		let info: fs.BigIntStats;
		try {
			fs.writeFileSync(fd, content, "utf8");
			fs.fsyncSync(fd);
			info = fs.fstatSync(fd, { bigint: true });
		} finally {
			fs.closeSync(fd);
		}
		fs.linkSync(staged, file);
		const unlinkOwn = (target: string): boolean => {
			const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
			if (!current) return true;
			if (!current.isFile() || !info.ino || current.ino !== info.ino || current.dev !== info.dev ||
				current.size !== info.size || current.mtimeNs !== info.mtimeNs) return false;
			fs.unlinkSync(target);
			return true;
		};
		return () => {
			try {
				if (!unlinkOwn(file)) return false;
				try { unlinkOwn(staged); } catch { /* It is private and cannot become a live archive. */ }
				return fsyncDirectoryBestEffort(path.dirname(file));
			} catch {
				return false;
			}
		};
	} finally {
		// Callers must verify nlink === 1 after publication. If cleanup fails,
		// the returned rollback can still remove only our final link.
		try { fs.unlinkSync(staged); } catch { /* Leave the staging artifact alone on failure. */ }
	}
}

export function sameFsIdentity(expected: fs.BigIntStats, current: fs.BigIntStats | undefined): boolean {
	return !!current && expected.ino !== 0n && current.ino === expected.ino && current.dev === expected.dev &&
		current.birthtimeNs === expected.birthtimeNs;
}

interface PublishedSessionHeader {
	type: "session";
	version: number;
	id: string;
	timestamp: string;
	cwd: string;
}

const HEADER_STAGE = /^\.session-header-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\.tmp$/;
const HEADER_ID = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;

function publishedHeader(bytes: Buffer, file: string, version: number): PublishedSessionHeader | undefined {
	try {
		const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
		const header = JSON.parse(raw) as PublishedSessionHeader;
		if (header?.type !== "session" || header.version !== version || typeof header.id !== "string" ||
			!HEADER_ID.test(header.id) || path.basename(file) !== `${header.id}.jsonl` ||
			typeof header.cwd !== "string" || !path.isAbsolute(header.cwd) ||
			typeof header.timestamp !== "string" || new Date(header.timestamp).toISOString() !== header.timestamp) return undefined;
		// Only the exact header-only bytes written by createWorkerSessionFile
		// qualify. This must not adopt a link to a checkpoint or to live history.
		const { type, id, timestamp, cwd } = header;
		return raw === `${JSON.stringify({ type, version, id, timestamp, cwd })}\n` ? header : undefined;
	} catch {
		return undefined;
	}
}

/** Inspect a stranded new-session publication; mutate only under the slot lease. */
export function recoverLinkedSessionHeader(file: string, version: number, allowRecovery = false): PublishedSessionHeader | undefined {
	const stat = (target: string) => fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
	const dir = path.dirname(file);
	if (!stat(dir)?.isDirectory()) return undefined;
	const expected = stat(file);
	if (!expected?.isFile() || expected.nlink !== 2n || expected.ino === 0n ||
		expected.size <= 0n || expected.size > 1048576n) return undefined;
	const matches = (current: fs.BigIntStats | undefined, links = 2n): boolean =>
		!!current?.isFile() && current.nlink === links && sameFsIdentity(expected, current) &&
		current.size === expected.size && current.mtimeNs === expected.mtimeNs;
	const stages = fs.readdirSync(dir).filter(name => HEADER_STAGE.test(name))
		.map(name => path.join(dir, name)).filter(stage => matches(stat(stage)));
	if (stages.length !== 1) return undefined;
	const [stage] = stages;
	const fd = fs.openSync(file, "r");
	let header: PublishedSessionHeader | undefined;
	try {
		if (!matches(fs.fstatSync(fd, { bigint: true }))) return undefined;
		const bytes = Buffer.alloc(Number(expected.size));
		if (fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && matches(fs.fstatSync(fd, { bigint: true }))) {
			header = publishedHeader(bytes, file, version);
		}
	} finally {
		fs.closeSync(fd);
	}
	if (!header || !matches(stat(file)) || !matches(stat(stage))) return undefined;
	if (allowRecovery) {
		// Make the final pathname durable before dropping its only publication
		// witness. A failed sync leaves both links for the next exclusive pass.
		if (!fsyncDirectoryBestEffort(dir)) throw new Error("Could not sync the linked worker header publication.");
		if (!matches(stat(file)) || !matches(stat(stage))) return undefined;
		fs.unlinkSync(stage);
		if (!matches(stat(file), 1n) || !fsyncDirectoryBestEffort(dir)) {
			throw new Error("Could not verify the recovered worker header publication.");
		}
	}
	return header;
}

/** Hash an entire file or an exact byte range without loading the transcript. */
export function hashFileBytes(file: string, start = 0, length = Infinity): string {
	const hash = createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.allocUnsafe(64 * 1024);
		let offset = start;
		for (let remaining = length; remaining > 0;) {
			const n = fs.readSync(fd, chunk, 0, Math.min(remaining, chunk.length), offset);
			if (!n) {
				if (remaining !== Infinity) throw new Error("Archive changed while comparing bytes.");
				break;
			}
			hash.update(chunk.subarray(0, n));
			offset += n;
			remaining -= n;
		}
		return hash.digest("hex");
	} finally {
		fs.closeSync(fd);
	}
}

export function copyBytes(source: number, destination: number, start = 0, length = Infinity): void {
	const chunk = Buffer.allocUnsafe(64 * 1024);
	let offset = start;
	for (let remaining = length; remaining > 0;) {
		const n = fs.readSync(source, chunk, 0, Math.min(remaining, chunk.length), offset);
		if (!n) {
			if (remaining !== Infinity) throw new Error("Archive changed while copying its verified bytes.");
			return;
		}
		fs.writeFileSync(destination, chunk.subarray(0, n));
		offset += n;
		remaining -= n;
	}
}
