import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { subagentRoot } from "./paths.ts";
import { fullSyncDarwinFile } from "./posix-process-supervisor.ts";

// Node cannot flush Windows directory handles. Use the same system PowerShell
// as the process supervisor to call Win32 directly, without shell interpolation.
const windowsStorage = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AgentStorage {
    private const int AccessDenied = 5, SharingViolation = 32, LockViolation = 33;
    private const uint DeleteAccess = 0x10000, ShareNone = 0, ShareAll = 7;
    private const uint OpenExisting = 3, BackupSemantics = 0x02000000;
    private const uint ReadOnly = 1, Directory = 0x10, InvalidAttributes = 0xffffffff;

    public sealed class Failure {
        public string operation { get; private set; }
        public int win32Errno { get; private set; }
        public int? contentionErrno { get; private set; }
        public bool? replace { get; private set; }

        public Failure(string operation, int errno, int? contention = null, bool? replace = null) {
            this.operation = operation;
            win32Errno = errno;
            contentionErrno = contention;
            this.replace = replace;
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool MoveFileExW(string from, string to, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr attributes,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFileAttributesW(string path);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(SafeFileHandle file);

    private static int ProbeDeleteOpen(string path, uint share) {
        // Request DELETE access to trigger the sharing check, without deleting
        // or modifying the entry. Close even a successful probe immediately.
        using (var handle = CreateFileW(path, DeleteAccess, share, IntPtr.Zero, OpenExisting, BackupSemantics, IntPtr.Zero)) {
            int errno = Marshal.GetLastWin32Error();
            return handle.IsInvalid ? errno : 0;
        }
    }

    private static bool IsContention(int errno) {
        return errno == SharingViolation || errno == LockViolation;
    }

    private static int? ProbeMoveContention(string from, string to, bool replace) {
        int source = ProbeDeleteOpen(from, ShareAll);
        if (IsContention(source)) return source;
        if (!replace) return null;

        int destination = ProbeDeleteOpen(to, ShareAll);
        if (IsContention(destination)) return destination;
        if (source != 0 || destination != 0) return null;

        // Legacy overwrite can fail even if existing handles share DELETE.
        // The compatible opens above check DELETE access first. Withhold all
        // sharing on a second open to detect existing read, write, or DELETE
        // access, including a DELETE-only holder that shares everything.
        // An existing read-only file or directory is not replaceable anyway.
        uint attributes = GetFileAttributesW(to);
        if (attributes == InvalidAttributes || (attributes & (ReadOnly | Directory)) != 0) return null;
        int exclusive = ProbeDeleteOpen(to, ShareNone);
        return IsContention(exclusive) ? exclusive : (int?)null;
    }

    public static Failure Move(string from, string to, bool replace) {
        // MOVEFILE_WRITE_THROUGH; never permit a cross-volume copy/delete.
        if (MoveFileExW(from, to, replace ? 9U : 8U)) return null;
        int errno = Marshal.GetLastWin32Error();
        // ACCESS_DENIED alone is not evidence of contention. Preserve the move
        // flags even if the holder has already disappeared when we probe.
        return new Failure("MoveFileExW", errno, errno == AccessDenied ? ProbeMoveContention(from, to, replace) : null, replace);
    }

    public static Failure FlushDirectory(string path) {
        // GENERIC_WRITE, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
        // Directory flush support is filesystem dependent; errors fail closed.
        using (var dir = CreateFileW(path, 0x40000000U, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            int errno = Marshal.GetLastWin32Error();
            if (dir.IsInvalid) return new Failure("CreateFileW", errno);
            if (!FlushFileBuffers(dir)) return new Failure("FlushFileBuffers", Marshal.GetLastWin32Error());
            return null;
        }
    }
}
'@
function Invoke-Storage($op) {
    foreach ($dir in $op.before) {
        $failure = [AgentStorage]::FlushDirectory($dir)
        if ($null -ne $failure) { return $failure }
    }
    if ($op.from) {
        $failure = [AgentStorage]::Move($op.from, $op.to, $op.replace)
        if ($null -ne $failure) { return $failure }
    }
    foreach ($dir in $op.dirs) {
        $failure = [AgentStorage]::FlushDirectory($dir)
        if ($null -ne $failure) { return $failure }
    }
}
function Write-StorageReceipt($line) {
    try {
        $failure = Invoke-Storage (ConvertFrom-Json -InputObject $line)
        if ($null -eq $failure) { [Console]::WriteLine('null') }
        else { [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $failure)) }
    } catch {
        [Console]::WriteLine((ConvertTo-Json -Compress -InputObject @{ message = $_.Exception.Message }))
    }
}
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
`;

const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
function storageCommand(script: string): string[] {
	return ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(windowsStorage + script, "utf16le").toString("base64")];
}
const oneShot = storageCommand("\nWrite-StorageReceipt $env:MPEP_SUBAGENT_STORAGE_OP\n");
const interactive = storageCommand(String.raw`
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
while ($null -ne ($line = [Console]::ReadLine())) {
    Write-StorageReceipt $line
}
`);

type Move = { from: string; to: string; replace: boolean };

function windowsOperation(dirs: string[], move?: Move, before: string[] = []): string {
	return JSON.stringify({
		before: before.map(p => path.toNamespacedPath(p)),
		dirs: dirs.map(p => path.toNamespacedPath(p)),
		...(move && { from: path.toNamespacedPath(move.from), to: path.toNamespacedPath(move.to), replace: move.replace }),
	});
}

// Map only documented native storage conditions to the errno vocabulary used by
// discovery. ACCESS_DENIED alone is ambiguous; the helper probes sharing.
const windowsStorageCodes = new Map<number, string>([
	[4, "EMFILE"],
	[32, "EBUSY"], [33, "EBUSY"], [170, "EBUSY"],
	[39, "ENOSPC"], [112, "ENOSPC"],
	[121, "ETIMEDOUT"], [1460, "ETIMEDOUT"],
	[1117, "EIO"],
]);

/** Decode the same receipt for both helpers; only validated native codes drive retries. */
function readWindowsReceipt(line: string): Error | undefined {
	const receipt: unknown = JSON.parse(line);
	if (receipt === null) return;
	if (typeof receipt === "object") {
		if ("operation" in receipt && "win32Errno" in receipt && "contentionErrno" in receipt && "replace" in receipt) {
			const { operation, win32Errno, contentionErrno, replace } = receipt;
			const move = operation === "MoveFileExW";
			if ((move ? typeof replace === "boolean" : (operation === "CreateFileW" || operation === "FlushFileBuffers") && replace === null) &&
				typeof win32Errno === "number" && Number.isInteger(win32Errno) &&
				(contentionErrno === null || (move && win32Errno === 5 && (contentionErrno === 32 || contentionErrno === 33)))) {
				const code = windowsStorageCodes.get(contentionErrno ?? win32Errno);
				const cause = new Error(`${operation} failed with Win32 error ${win32Errno}` +
					(contentionErrno === null ? "." : ` (sharing probe: ${contentionErrno}).`));
				return Object.assign(cause, { operation, win32Errno, contentionErrno, replace, code });
			}
		}
		if ("message" in receipt && typeof receipt.message === "string") return new Error(receipt.message);
	}
	throw new Error("Invalid response from the storage helper.");
}

function windowsBarrierFailure(cause: Error, diagnostic = cause.message): Error {
	return new Error(`Windows subagent storage barrier failed: ${diagnostic}`, { cause });
}

function runWindowsStorage(dirs: string[], move?: Move): void {
	let receipt: string;
	try {
		receipt = execFileSync(powershell, oneShot, {
			env: { ...process.env, MPEP_SUBAGENT_STORAGE_OP: windowsOperation(dirs, move) },
			stdio: "pipe",
			encoding: "utf8",
			windowsHide: true,
			timeout: 15_000,
		});
	} catch (error) {
		const failure = error as Error & { stderr?: string };
		throw windowsBarrierFailure(failure, failure.stderr?.trim() || failure.message);
	}
	let failure: Error | undefined;
	try { failure = readWindowsReceipt(receipt); }
	catch (error) { throw windowsBarrierFailure(error as Error, "Invalid response from the storage helper."); }
	if (failure) throw windowsBarrierFailure(failure);
}

function syncPosixDirectory(dir: string): void {
	const fd = fs.openSync(dir, "r");
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atOrBelow(root: string, dir: string): boolean {
	return dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

function ancestorChain(dir: string, root: string): string[] {
	const dirs = [dir];
	while (dir !== root) {
		dir = path.dirname(dir);
		dirs.push(dir);
	}
	return dirs;
}

function windowsCacheDirectories(dir: string, root: string, allowMissing: boolean): string[] {
	const physicalRoot = fs.realpathSync.native(root);
	let current = dir;
	let physical: string;
	for (;;) {
		try {
			physical = fs.realpathSync.native(current);
			break;
		} catch (error) {
			const parent = path.dirname(current);
			if (!allowMissing || parent === current || current === root || current === physicalRoot ||
				(error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			current = parent;
		}
	}
	// Do not use win32.relative for the boundary: NTFS directories can opt
	// into case sensitivity. The native paths name the actual directories.
	if (!atOrBelow(physicalRoot, physical)) {
		throw new Error(`Subagent storage is outside the physical Pi agent directory: ${dir}`);
	}
	const dirs = ancestorChain(physical, physicalRoot);
	if (atOrBelow(root, current)) {
		// A logical lease-key junction can be hosted in a separate ancestor
		// from its target. Include both sides, but never flush outside Pi.
		for (const logical of ancestorChain(current, root).slice(1)) {
			const real = fs.realpathSync.native(logical);
			if (!atOrBelow(physicalRoot, real)) throw new Error(`Subagent storage ancestor is outside Pi: ${logical}`);
			if (!dirs.includes(real)) dirs.push(real);
		}
	}
	return dirs.sort((a, b) => b.length - a.length);
}

/** Flush cache ancestors bottom-up, through the pre-existing Pi agent directory. */
function cacheDirectories(dir: string, allowMissing = false): string[] {
	const root = path.dirname(path.dirname(subagentRoot()));
	dir = path.resolve(dir);
	if (process.platform === "win32") return windowsCacheDirectories(dir, root, allowMissing);
	if (!atOrBelow(root, dir)) throw new Error(`Subagent storage is outside the Pi agent directory: ${dir}`);
	return ancestorChain(dir, root);
}

export function syncCacheDirectories(dir: string, allowMissing = false): void {
	let dirs = cacheDirectories(dir, allowMissing);
	for (;;) {
		try {
			if (process.platform === "win32") runWindowsStorage(dirs);
			else dirs.forEach(syncPosixDirectory);
			return;
		} catch (error) {
			// A sibling may have removed an empty session directory meanwhile.
			// Still flush its surviving parent to seal the namespace change.
			if (!allowMissing || dirs.length === 1 || fs.lstatSync(dirs[0], { throwIfNoEntry: false })) throw error;
			dirs = dirs.slice(1);
		}
	}
}

/** Rename within one directory. Callers with a multi-step transaction own its barrier. */
export function renameCacheEntry(from: string, to: string, replace = false): void {
	if (path.dirname(from) !== path.dirname(to)) throw new Error("Expected a same-directory subagent rename.");
	if (process.platform === "win32") runWindowsStorage([], { from, to, replace });
	else fs.renameSync(from, to);
}

export function syncFile(file: string): void {
	const fd = fs.openSync(file, process.platform === "win32" ? "r+" : "r");
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Directories have already been synced. Now also flush the device write cache on Darwin. */
export function finishRecordBarrier(file: string): void {
	if (process.platform !== "darwin") return;
	const fd = fs.openSync(file, "r+");
	try { fullSyncDarwinFile(fd); } finally { fs.closeSync(fd); }
}

/** Reuse one native helper for the asynchronous barriers in a drop transaction. */
class WindowsDropStorage {
	private readonly child = spawn(powershell, interactive, { windowsHide: true });
	private readonly closed: Promise<void>;
	private pending?: (error?: Error) => void;
	private failure?: Error;
	private closing = false;

	constructor() {
		let stderr = "";
		const child = this.child;
		child.stderr.setEncoding("utf8").on("data", text => { stderr = (stderr + text).slice(-4096); });
		child.on("error", error => { this.failure ??= error; });
		child.stdin.on("error", error => this.terminate(error));
		const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
		output.on("line", line => {
			if (this.failure) return;
			try {
				if (!this.pending) throw new Error("Unexpected storage helper receipt.");
				this.pending(readWindowsReceipt(line));
			} catch (error) {
				this.terminate(new Error("Invalid response from the storage helper.", { cause: error }));
			}
		});
		this.closed = new Promise(resolve => child.once("close", (code, signal) => {
			this.failure ??= new Error(stderr.trim() || `Storage helper exited (${code ?? signal}).`);
			this.pending?.(this.failure);
			resolve();
		}));
	}

	private terminate(reason: Error): void {
		this.failure ??= reason;
		// Until close, a timed-out native call could still be finishing a move.
		this.child.kill();
	}

	run(dirs: string[], move?: Move, before?: string[]): Promise<void> {
		if (this.failure) return Promise.reject(windowsBarrierFailure(this.failure));
		if (this.pending) throw new Error("Overlapping subagent storage barriers.");
		return new Promise((resolve, reject) => {
			const timeout = setTimeout(() => this.terminate(
				Object.assign(new Error("Storage helper timed out."), { code: "ETIMEDOUT" }),
			), 15_000);
			this.pending = error => {
				clearTimeout(timeout);
				this.pending = undefined;
				if (error) reject(windowsBarrierFailure(error));
				else resolve();
			};
			this.child.stdin.write(`${windowsOperation(dirs, move, before)}\n`);
		});
	}

	async close(): Promise<void> {
		if (!this.closing) {
			this.closing = true;
			const timeout = setTimeout(() => this.terminate(
				Object.assign(new Error("Storage helper did not exit."), { code: "ETIMEDOUT" }),
			), 15_000);
			void this.closed.then(() => clearTimeout(timeout));
			this.child.stdin.end();
		}
		await this.closed;
	}
}

/** Each call is a barrier; identity checks and live-name moves stay with the lease owner. */
export class DropStorage {
	private helper?: WindowsDropStorage;

	private windows(): WindowsDropStorage {
		return this.helper ??= new WindowsDropStorage();
	}

	async sync(...roots: string[]): Promise<void> {
		const dirs = [...new Set(roots.flatMap(root => cacheDirectories(root)))]
			.sort((a, b) => b.length - a.length);
		if (process.platform === "win32") await this.windows().run(dirs);
		else dirs.forEach(syncPosixDirectory);
	}

	async syncSurviving(dir: string): Promise<void> {
		if (process.platform !== "win32") return syncCacheDirectories(dir, true);
		const dirs = cacheDirectories(dir, true);
		for (let i = 0; ; i++) {
			try { return await this.windows().run(dirs.slice(i)); }
			catch (error) {
				if (i === dirs.length - 1 || fs.lstatSync(dirs[i], { throwIfNoEntry: false })) throw error;
			}
		}
	}

	async publishAnchor(file: string, text: string): Promise<void> {
		if (process.platform !== "win32") return publishDurable(file, text);
		const dir = path.dirname(file);
		const dirs = cacheDirectories(dir);
		const temp = path.join(dir, `.storage-${randomUUID()}.tmp`);
		const fd = fs.openSync(temp, "wx", 0o600);
		try {
			try {
				fs.writeFileSync(fd, text, "utf8");
				fs.fsyncSync(fd);
			} finally { fs.closeSync(fd); }
			// The private source and non-replacing move cannot overwrite an anchor
			// published by a later lease owner if Pi is killed during the call.
			await this.windows().run(dirs, { from: temp, to: file, replace: false });
		} finally {
			try { fs.unlinkSync(temp); } catch { /* Only our private staging path. */ }
		}
	}

	async drain(retired: string, pending: string, done: string): Promise<void> {
		const before = cacheDirectories(retired);
		const after = cacheDirectories(path.dirname(done));
		if (process.platform === "win32") {
			await this.windows().run(after, { from: pending, to: done, replace: false }, before);
		} else {
			before.forEach(syncPosixDirectory);
			renameCacheEntry(pending, done);
			after.forEach(syncPosixDirectory);
		}
	}

	async close(): Promise<void> {
		await this.helper?.close();
	}
}

export type UnsealedPublication = "published" | "unknown";

function readStorageRecord(file: string): string | undefined {
	const existing = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!existing) return undefined;
	if (!existing.isFile()) throw new Error(`Invalid subagent storage record: ${file}`);
	return fs.readFileSync(file, "utf8");
}

function observeFailedMove(file: string, previous: string | undefined, text: string): UnsealedPublication | undefined {
	try {
		const current = readStorageRecord(file);
		if (current === text) return "published";
		if (current === previous) return undefined;
	} catch { /* An unreadable target does not prove the rename failed. */ }
	return "unknown";
}

/** Retry a failed post-rename barrier without rewriting an already published record. */
export function publishDurable(
	file: string, text: string, onUnsealed?: (state: UnsealedPublication) => void,
): void {
	const dir = path.dirname(file);
	const dirs = cacheDirectories(dir);
	const previous = readStorageRecord(file);
	if (previous === text) {
		try {
			syncFile(file);
			syncCacheDirectories(dir);
			finishRecordBarrier(file);
		} catch (error) {
			onUnsealed?.("published");
			throw error;
		}
		return;
	}
	const temp = path.join(dir, `.storage-${randomUUID()}.tmp`);
	const fd = fs.openSync(temp, "wx", 0o600);
	try {
		try {
			fs.writeFileSync(fd, text, "utf8");
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		let renamed = false;
		try {
			if (process.platform === "win32") runWindowsStorage(dirs, { from: temp, to: file, replace: true });
			else {
				fs.renameSync(temp, file);
				renamed = true;
				dirs.forEach(syncPosixDirectory);
				finishRecordBarrier(file);
			}
		} catch (error) {
			if (onUnsealed) {
				// The synchronous Windows helper can fail after MoveFileExW, including
				// if its final receipt is lost. Inspect the target while still leased.
				const state = renamed ? "published" : observeFailedMove(file, previous, text);
				if (state) onUnsealed(state);
			}
			throw error;
		}
	} finally {
		try { fs.unlinkSync(temp); } catch { /* Only our private staging path. */ }
	}
}
