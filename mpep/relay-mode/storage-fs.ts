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
