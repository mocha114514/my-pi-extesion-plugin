import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { subagentRoot } from "./paths.ts";
import { fullSyncDarwinFile } from "./posix-process-supervisor.ts";

// Node cannot flush Windows directory handles. Use the same system PowerShell
// as the process supervisor to call Win32 directly, without shell interpolation.
const windowsStorage = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class AgentStorage {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool MoveFileExW(string from, string to, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr attributes,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(SafeFileHandle file);
    public static void Move(string from, string to, bool replace) {
        // MOVEFILE_WRITE_THROUGH; never permit a cross-volume copy/delete.
        if (!MoveFileExW(from, to, replace ? 9U : 8U)) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    public static void FlushDirectory(string path) {
        // GENERIC_WRITE, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS.
        // Directory flush support is filesystem dependent; errors fail closed.
        using (var dir = CreateFileW(path, 0x40000000U, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero)) {
            if (dir.IsInvalid || !FlushFileBuffers(dir)) throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }
}
'@
$op = ConvertFrom-Json -InputObject $env:MPEP_SUBAGENT_STORAGE_OP
if ($op.from) { [AgentStorage]::Move($op.from, $op.to, $op.replace) }
foreach ($dir in $op.dirs) { [AgentStorage]::FlushDirectory($dir) }
`, "utf16le").toString("base64");

function runWindowsStorage(dirs: string[], move?: { from: string; to: string; replace: boolean }): void {
	const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	const op = {
		dirs: dirs.map(p => path.toNamespacedPath(p)),
		...(move && { from: path.toNamespacedPath(move.from), to: path.toNamespacedPath(move.to), replace: move.replace }),
	};
	try {
		execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", windowsStorage], {
			env: { ...process.env, MPEP_SUBAGENT_STORAGE_OP: JSON.stringify(op) },
			stdio: "pipe",
			windowsHide: true,
			timeout: 15_000,
		});
	} catch (error) {
		const failure = error as Error & { stderr?: Buffer };
		throw new Error(`Windows subagent storage barrier failed: ${failure.stderr?.toString().trim() || failure.message}`, { cause: error });
	}
}

function syncPosixDirectory(dir: string): void {
	const fd = fs.openSync(dir, "r");
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/** Flush cache ancestors bottom-up, through the pre-existing Pi agent directory. */
function cacheDirectories(dir: string): string[] {
	const root = path.dirname(path.dirname(subagentRoot()));
	const relative = path.relative(root, dir);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
		throw new Error(`Subagent storage is outside the Pi agent directory: ${dir}`);
	}
	const dirs = [dir];
	for (let current = dir; path.relative(root, current); ) {
		current = path.dirname(current);
		dirs.push(current);
	}
	return dirs;
}

export function syncCacheDirectories(dir: string, allowMissing = false): void {
	let dirs = cacheDirectories(dir);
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
function finishRecordBarrier(file: string): void {
	if (process.platform !== "darwin") return;
	const fd = fs.openSync(file, "r+");
	try { fullSyncDarwinFile(fd); } finally { fs.closeSync(fd); }
}

/** Retry a failed post-rename barrier without rewriting an already published record. */
export function publishDurable(file: string, text: string): void {
	const dir = path.dirname(file);
	const dirs = cacheDirectories(dir);
	const existing = fs.lstatSync(file, { throwIfNoEntry: false });
	if (existing && !existing.isFile()) throw new Error(`Invalid subagent storage record: ${file}`);
	if (existing && fs.readFileSync(file, "utf8") === text) {
		syncFile(file);
		syncCacheDirectories(dir);
		finishRecordBarrier(file);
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
		if (process.platform === "win32") runWindowsStorage(dirs, { from: temp, to: file, replace: true });
		else {
			fs.renameSync(temp, file);
			dirs.forEach(syncPosixDirectory);
			finishRecordBarrier(file);
		}
	} finally {
		try { fs.unlinkSync(temp); } catch { /* Only our private staging path. */ }
	}
}
