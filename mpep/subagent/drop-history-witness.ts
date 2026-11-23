import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { releaseKeepReader, type KeptHistoryPin } from "./spawn-policy.ts";

// An open descendant blocks MoveFileExW even when the handle shares DELETE.
// Open the same file through a disposable link in the lease directory instead.
// The helper inherits the actual descriptor; no transcript pathname is used to
// create the link, even when the original has since been moved or replaced.
const nativeWitness = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class DropHistoryWitness {
    private const int FileLinkInformation = 11, FileIdInfo = 18, FileAttributeTagInfo = 9, FileDispositionInfoEx = 21;
    private const uint ReadAttributes = 0x80, DeleteAccess = 0x10000, ShareAll = 7, OpenExisting = 3;
    private const uint OpenReparsePoint = 0x00200000, BackupSemantics = 0x02000000;
    private const uint Directory = 0x10, ReparsePoint = 0x400;

    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder result, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] byte[] result, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref uint flags, uint length);
    [DllImport("ntdll.dll")]
    private static extern int NtSetInformationFile(SafeFileHandle handle, IntPtr status, IntPtr information, uint length, int kind);

    private static byte[] Query(SafeFileHandle handle, int kind, int size) {
        byte[] result = new byte[size];
        if (!GetFileInformationByHandleEx(handle, kind, result, (uint)size))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return result;
    }

    private static void CheckPath(SafeFileHandle handle, string expected, bool directory) {
        uint attributes = BitConverter.ToUInt32(Query(handle, FileAttributeTagInfo, 8), 0);
        if ((attributes & ReparsePoint) != 0 || ((attributes & Directory) != 0) != directory)
            throw new InvalidOperationException("Unexpected witness entry type.");
        var name = new StringBuilder(32768);
        uint n = GetFinalPathNameByHandleW(handle, name, (uint)name.Capacity, 0);
        if (n == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        if (n >= name.Capacity || !String.Equals(name.ToString(), expected, StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("Witness path resolved elsewhere.");
    }

    private static SafeFileHandle Open(string name, uint access) {
        var handle = CreateFileW(name, access, ShareAll, IntPtr.Zero, OpenExisting, OpenReparsePoint | BackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid) {
            int errno = Marshal.GetLastWin32Error();
            handle.Dispose();
            throw new Win32Exception(errno);
        }
        return handle;
    }

    private static string Identity(SafeFileHandle file) {
        // FILE_ID_INFO includes the volume serial and the full 128-bit file ID.
        return Convert.ToBase64String(Query(file, FileIdInfo, 24));
    }

    public static string Link(string directory, string name) {
        using (var source = new SafeFileHandle(GetStdHandle(-10), false))
        using (var root = Open(directory, ReadAttributes)) {
            CheckPath(root, directory, true);
            byte[] leaf = Encoding.Unicode.GetBytes(name);
            int nameOffset = IntPtr.Size * 2 + sizeof(uint);
            int length = Math.Max(nameOffset + leaf.Length, IntPtr.Size * 3);
            IntPtr args = Marshal.AllocHGlobal(length);
            IntPtr status = Marshal.AllocHGlobal(IntPtr.Size * 2);
            try {
                // FILE_LINK_INFORMATION: do not replace; bind the leaf name to
                // the checked directory handle, not an independently resolved path.
                Marshal.Copy(new byte[length], 0, args, length);
                Marshal.WriteIntPtr(args, IntPtr.Size, root.DangerousGetHandle());
                Marshal.WriteInt32(args, IntPtr.Size * 2, leaf.Length);
                Marshal.Copy(leaf, 0, IntPtr.Add(args, nameOffset), leaf.Length);
                int result = NtSetInformationFile(source, status, args, (uint)length, FileLinkInformation);
                if (result == unchecked((int)0xC0000035)) return "collision";
                if (result != 0) throw new InvalidOperationException("FileLinkInformation: NTSTATUS 0x" + result.ToString("X8"));
                return "ok";
            } finally {
                Marshal.FreeHGlobal(status);
                Marshal.FreeHGlobal(args);
            }
        }
    }

    public static string Unlink(string entry, bool handover) {
        using (var source = new SafeFileHandle(GetStdHandle(-10), false))
        using (var link = Open(entry, ReadAttributes | DeleteAccess)) {
            CheckPath(link, entry, false);
            string original = Identity(source);
            if (Identity(link) != original) return "foreign";
            if (handover) {
                // The descriptor returned to Node must be tied to this outside
                // link, not just to an open of the original descendant name.
                using (var witness = new SafeFileHandle(GetStdHandle(-12), false)) {
                    CheckPath(witness, entry, false);
                    if (Identity(witness) != original) throw new InvalidOperationException("Drop witness failed handover.");
                }
            }
            // Unlink the exact checked link, even while the independent read
            // descriptor is open. Do not delete a path substituted after checking.
            uint flags = 3; // FILE_DISPOSITION_FLAG_DELETE | FILE_DISPOSITION_FLAG_POSIX_SEMANTICS
            if (!SetFileInformationByHandle(link, FileDispositionInfoEx, ref flags, sizeof(uint)))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
        return "ok";
    }
}
'@
try {
    switch ($env:MPEP_DROP_WITNESS_OP) {
        'link' { [Console]::WriteLine([DropHistoryWitness]::Link($env:MPEP_DROP_WITNESS_DIR, $env:MPEP_DROP_WITNESS_NAME)) }
        'unlink' { [Console]::WriteLine([DropHistoryWitness]::Unlink($env:MPEP_DROP_WITNESS_ENTRY, $false)) }
        'handover' { [Console]::WriteLine([DropHistoryWitness]::Unlink($env:MPEP_DROP_WITNESS_ENTRY, $true)) }
    }
} catch { [Console]::WriteLine($_.Exception.Message) }
`;

const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const command = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(nativeWitness, "utf16le").toString("base64")];
const outstanding = new WeakMap<KeptHistoryPin, string>();
const detached = new WeakSet<KeptHistoryPin>();

function native(op: "link" | "unlink" | "handover", entry: string, source: number, witness?: number): "ok" | "collision" | "foreign" {
	const reply = execFileSync(powershell, command, {
		env: {
			...process.env,
			MPEP_DROP_WITNESS_OP: op,
			MPEP_DROP_WITNESS_DIR: path.toNamespacedPath(path.dirname(entry)),
			MPEP_DROP_WITNESS_NAME: path.basename(entry),
			MPEP_DROP_WITNESS_ENTRY: path.toNamespacedPath(entry),
		},
		stdio: [source, "pipe", witness ?? "pipe"],
		encoding: "utf8",
		windowsHide: true,
		timeout: 15_000,
	}).trim();
	if (reply === "ok") return "ok";
	if (op === "link" && reply === "collision") return "collision";
	if (op !== "link" && reply === "foreign") return "foreign";
	throw new Error(`Windows drop history witness (${op}): ${reply || "no receipt"}`);
}

function exists(entry: string): boolean {
	return fs.lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
}

export function hasDropHistoryAlias(pin: KeptHistoryPin): boolean {
	return outstanding.has(pin);
}

/** An interrupted helper may leave a link. Never unlink a replacement by name. */
export function clearDropHistoryAlias(pin: KeptHistoryPin): void {
	const entry = outstanding.get(pin);
	if (!entry) return;
	if (exists(entry)) {
		const source = pin.held?.fd;
		if (source === undefined) throw new Error("Cannot verify the remaining drop history witness.");
		try {
			if (native("unlink", entry, source) === "foreign") {
				outstanding.delete(pin);
				return; // A replacement at this name is not ours to clean.
			}
		}
		catch (error) {
			// An absent name reconciles an uncertain cleanup, but cannot authorize
			// a handover: that also needs the helper's positive identity receipt.
			if (exists(entry)) throw error;
		}
		if (exists(entry)) throw new Error("The drop history witness is still named.");
	}
	outstanding.delete(pin);
}

/** Preserve a continuously live identity before releasing the descendant open. */
export function detachDropHistoryWitness(pin: KeptHistoryPin, leaseDir: string): void {
	const held = pin.held;
	if (process.platform !== "win32" || !held) return;
	const source = held.fd;
	if (source === undefined) throw new Error("The pending keep lost its live history pin before drop.");
	if (detached.has(pin)) return;
	clearDropHistoryAlias(pin);
	// NTFS has already detached a zero-link file from the live namespace. Keep
	// its original descriptor; there is no named descendant open to transfer.
	if (fs.fstatSync(source, { bigint: true }).nlink === 0n) return;

	const entry = path.join(leaseDir, `.drop-history-${randomUUID()}`);
	outstanding.set(pin, entry);
	let witness: number | undefined;
	try {
		if (native("link", entry, source) !== "ok") {
			outstanding.delete(pin);
			throw new Error("A drop history witness already occupies the reserved name.");
		}
		if (!fs.lstatSync(entry).isFile()) throw new Error("The drop history witness is not a regular file.");
		witness = fs.openSync(entry, "r");
		if (native("handover", entry, source, witness) !== "ok") {
			throw new Error("The drop history witness was replaced before handover.");
		}
		if (exists(entry)) throw new Error("The drop history witness is still named.");
		outstanding.delete(pin);
		held.fd = witness;
		detached.add(pin);
		witness = undefined;
		releaseKeepReader(source);
	} catch (error) {
		try { clearDropHistoryAlias(pin); }
		catch (cleanup) { throw new AggregateError([error, cleanup], `Cannot clean the drop history witness: ${String(error)}`); }
		throw error;
	} finally {
		if (witness !== undefined) releaseKeepReader(witness);
	}
}
