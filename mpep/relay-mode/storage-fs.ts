import * as fs from "node:fs";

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
		return code === "EINVAL" || code === "ENOTSUP" || code === "EBADF" || code === "EROFS" || code === "EACCES" || code === "EISDIR";
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* The sync result is authoritative. */ }
		}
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
