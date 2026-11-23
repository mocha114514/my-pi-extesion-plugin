import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { gzipSync } from "node:zlib";

export const WITNESS_PROOF = ".drop-history-witness-v1";

// The helper receives an already opened lease directory on stderr. All proof
// and link operations below are relative to that handle, never to a path from
// the environment or journal. The descriptor on stdin is the operation's pin.
const source = String.raw`
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class DropHistoryWitness {
    private const string ProofName = "${WITNESS_PROOF}";
    private const int FileNameInformation = 9, FileRenameInformation = 10, FileLinkInformation = 11, FileStandardLinkInformation = 54;
    private const int FileBasicInfo = 0, FileStandardInfo = 1, FileIdInfo = 18, FileAttributeTagInfo = 9, FileDispositionInfoEx = 21;
    private const int NotFound = unchecked((int)0xC0000034), Collision = unchecked((int)0xC0000035);
    private const int NoSuchFile = unchecked((int)0xC000000F);
    private const uint ReadData = 1, WriteData = 2, ReadAttributes = 0x80, WriteAttributes = 0x100;
    private const uint Delete = 0x10000, Synchronize = 0x100000, ShareAll = 7, Open = 1, Create = 2;
    private const uint OpenReparsePoint = 0x200000, Synchronous = 0x20, WriteThrough = 2, IgnoreCase = 0x40;
    private const uint ReadOnly = 1, Directory = 0x10, ReparsePoint = 0x400;

    [StructLayout(LayoutKind.Sequential)] private struct UnicodeString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }
    [StructLayout(LayoutKind.Sequential)] private struct ObjectAttributes {
        public int Length;
        public IntPtr RootDirectory, ObjectName;
        public uint Attributes;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoStatus {
        public IntPtr Status, Information;
    }
    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int which);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder result, uint length, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern bool GetVolumeInformationByHandleW(SafeFileHandle file, IntPtr volumeName, uint volumeNameLength,
        out uint volumeSerial, out uint maxComponentLength, out uint flags, StringBuilder fileSystem, uint fileSystemLength);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] byte[] result, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref uint flags, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool ReadFile(SafeFileHandle handle, [Out] byte[] bytes, uint length, out uint read, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool WriteFile(SafeFileHandle handle, byte[] bytes, uint length, out uint written, IntPtr overlapped);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool FlushFileBuffers(SafeFileHandle handle);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetFilePointerEx(SafeFileHandle handle, long distance, out long position, uint method);
    [DllImport("ntdll.dll")]
    private static extern int NtCreateFile(out SafeFileHandle handle, uint access, ref ObjectAttributes attributes,
        out IoStatus status, IntPtr allocationSize, uint fileAttributes, uint share, uint disposition, uint options,
        IntPtr ea, uint eaLength);
    [DllImport("ntdll.dll")]
    private static extern int NtSetInformationFile(SafeFileHandle handle, out IoStatus status, IntPtr info, uint length, int kind);
    [DllImport("ntdll.dll")]
    private static extern int NtQueryInformationFile(SafeFileHandle handle, out IoStatus status, [Out] byte[] info, uint length, int kind);
    [DllImport("ntdll.dll")]
    private static extern int RtlNtStatusToDosError(int status);

    private static Exception NtError(string op, int status) {
        return new Win32Exception(RtlNtStatusToDosError(status), op + ": NTSTATUS 0x" + status.ToString("X8"));
    }
    private static Exception WinError() { return new Win32Exception(Marshal.GetLastWin32Error()); }

    private static byte[] Query(SafeFileHandle handle, int kind, int size) {
        byte[] result = new byte[size];
        if (!GetFileInformationByHandleEx(handle, kind, result, (uint)size)) throw WinError();
        return result;
    }
    private static uint Attributes(SafeFileHandle file) {
        return BitConverter.ToUInt32(Query(file, FileAttributeTagInfo, 8), 0);
    }
    private static bool Regular(SafeFileHandle file) { return (Attributes(file) & (Directory | ReparsePoint)) == 0; }
    private static string Identity(SafeFileHandle file) {
        // Include the volume serial, the full file ID, and its creation stamp.
        return Convert.ToBase64String(Query(file, FileIdInfo, 24)) + ":" + BitConverter.ToInt64(Query(file, FileBasicInfo, 40), 0);
    }
    private static string FinalPath(SafeFileHandle file) {
        var name = new StringBuilder(32768);
        uint n = GetFinalPathNameByHandleW(file, name, (uint)name.Capacity, 0);
        if (n == 0) throw WinError();
        if (n >= name.Capacity) throw new InvalidOperationException("Witness path is too long.");
        return name.ToString();
    }
    private static SafeFileHandle Relative(SafeFileHandle root, string leaf, uint access, uint share,
        uint disposition = Open, bool writeThrough = false) {
        IntPtr text = Marshal.StringToHGlobalUni(leaf);
        IntPtr name = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeString)));
        try {
            var unicode = new UnicodeString { Length = (ushort)(leaf.Length * 2), MaximumLength = (ushort)(leaf.Length * 2 + 2), Buffer = text };
            Marshal.StructureToPtr(unicode, name, false);
            var attrs = new ObjectAttributes { Length = Marshal.SizeOf(typeof(ObjectAttributes)),
                RootDirectory = root.DangerousGetHandle(), ObjectName = name, Attributes = IgnoreCase };
            SafeFileHandle file;
            IoStatus status;
            int rc = NtCreateFile(out file, access | Synchronize, ref attrs, out status, IntPtr.Zero, 0, share,
                disposition, OpenReparsePoint | Synchronous | (writeThrough ? WriteThrough : 0), IntPtr.Zero, 0);
            if (rc == 0) return file;
            if (file != null) file.Dispose();
            if (disposition == Open && (rc == NotFound || rc == NoSuchFile)) return null;
            throw NtError("Open witness entry", rc);
        } finally {
            Marshal.FreeHGlobal(name);
            Marshal.FreeHGlobal(text);
        }
    }
    private static int AddName(SafeFileHandle file, SafeFileHandle root, string leaf, int kind) {
        // FILE_LINK_INFORMATION and FILE_RENAME_INFORMATION share this layout.
        byte[] name = Encoding.Unicode.GetBytes(leaf);
        int offset = IntPtr.Size * 2 + sizeof(uint);
        int length = Math.Max(offset + name.Length, IntPtr.Size * 3);
        IntPtr info = Marshal.AllocHGlobal(length);
        try {
            // Do not replace a pre-existing link or journal.
            Marshal.Copy(new byte[length], 0, info, length);
            Marshal.WriteIntPtr(info, IntPtr.Size, root.DangerousGetHandle());
            Marshal.WriteInt32(info, IntPtr.Size * 2, name.Length);
            Marshal.Copy(name, 0, IntPtr.Add(info, offset), name.Length);
            IoStatus status;
            return NtSetInformationFile(file, out status, info, (uint)length, kind);
        } finally { Marshal.FreeHGlobal(info); }
    }
    private static void Unlink(SafeFileHandle file, bool readOnly = false) {
        uint flags = 3; // DELETE | POSIX_SEMANTICS
        if (readOnly) flags |= 0x10; // IGNORE_READONLY_ATTRIBUTE; never change the shared attribute.
        if (!SetFileInformationByHandle(file, FileDispositionInfoEx, ref flags, sizeof(uint))) throw WinError();
    }
    private static void FlushDirectory(SafeFileHandle root) {
        // Windows requires GENERIC_WRITE for a directory barrier. Reopen its
        // physical name and compare the resulting handle before any flush.
        using (var writable = CreateFileW(FinalPath(root), 0x40000000, ShareAll, IntPtr.Zero, 3,
            OpenReparsePoint | 0x02000000, IntPtr.Zero)) {
            if (writable.IsInvalid) throw WinError();
            if ((Attributes(writable) & (Directory | ReparsePoint)) != Directory || Identity(writable) != Identity(root))
                throw new InvalidOperationException("Witness directory changed before its barrier.");
            if (!FlushFileBuffers(writable)) throw WinError();
        }
    }
    private static void Write(SafeFileHandle file, byte[] bytes) {
        uint written;
        if (!WriteFile(file, bytes, (uint)bytes.Length, out written, IntPtr.Zero)) throw WinError();
        if (written != bytes.Length) throw new InvalidOperationException("Incomplete witness proof write.");
        if (!FlushFileBuffers(file)) throw WinError();
    }
    private sealed class Proof {
        public bool Armed;
        public string Transaction, Owner, Source;
        public string Alias { get { return ".drop-history-" + Transaction; } }
    }
    private static bool Nonce(string value) {
        Guid parsed;
        return Guid.TryParseExact(value, "D", out parsed) && parsed.ToString("D") == value;
    }
    private static bool PrivateProof(SafeFileHandle file) {
        return Regular(file) && BitConverter.ToUInt32(Query(file, FileStandardInfo, 24), 16) == 1;
    }
    private static bool FileIdentity(string value) {
        long stamp;
        if (value.Length < 34 || value[32] != ':' || !Int64.TryParse(value.Substring(33), out stamp) ||
            stamp.ToString() != value.Substring(33)) return false;
        string encoded = value.Substring(0, 32);
        try {
            byte[] id = Convert.FromBase64String(encoded);
            return id.Length == 24 && Convert.ToBase64String(id) == encoded;
        } catch (FormatException) { return false; }
    }
    private static Proof ReadProof(SafeFileHandle root, SafeFileHandle file) {
        if (!PrivateProof(file)) return null;
        byte[] bytes = new byte[256];
        uint read;
        if (!ReadFile(file, bytes, (uint)bytes.Length, out read, IntPtr.Zero)) throw WinError();
        string[] parts = Encoding.ASCII.GetString(bytes, 0, (int)read).Split('\n');
        if (read == bytes.Length || parts.Length != 6 || (parts[0] != "0MPEP1" && parts[0] != "1MPEP1") ||
            !Nonce(parts[1]) || !Nonce(parts[2]) || parts[3] != Identity(root) || parts[5] != "" || !FileIdentity(parts[4]))
            return null;
        return new Proof { Armed = parts[0][0] == '1', Transaction = parts[1], Owner = parts[2], Source = parts[4] };
    }

    private static string NtfsOpenedName(SafeFileHandle file) {
        var fs = new StringBuilder(32);
        uint serial, component, flags;
        if (!GetVolumeInformationByHandleW(file, IntPtr.Zero, 0, out serial, out component, out flags, fs, (uint)fs.Capacity) ||
            fs.ToString() != "NTFS") return null;
        byte[] name = new byte[65536];
        IoStatus status;
        if (NtQueryInformationFile(file, out status, name, (uint)name.Length, FileNameInformation) != 0) return null;
        int length = BitConverter.ToInt32(name, 0);
        if (length <= 2 || length > name.Length - 4 || length % 2 != 0) return null;
        string value = Encoding.Unicode.GetString(name, 4, length);
        return value[0] == '\\' && value[value.Length - 1] != '\\' && value.IndexOf('\0') == -1 ? value : null;
    }

    private static string UnavailableOpenedLink(SafeFileHandle file, byte[] links) {
        if (BitConverter.ToUInt32(links, 4) == 0) return "unnamed";
        // Accessible links can include an external hard link even when the
        // opened name is legacy delete-pending. Classify the name on the pin,
        // never another accessible name on the same file.
        string name = links[8] != 0 ? NtfsOpenedName(file) : null;
        if (name != null) {
            const string deleted = @"\$Extend\$Deleted\";
            if (name.StartsWith(deleted, StringComparison.OrdinalIgnoreCase) && name.Length > deleted.Length &&
                name.IndexOf('\\', deleted.Length) == -1) return "unnamed";
            if (!name.StartsWith(@"\$Extend\", StringComparison.OrdinalIgnoreCase)) return "legacy-pending";
        }
        throw new InvalidOperationException("Cannot prove how the opened history link left the namespace.");
    }

    private static string Prepare(SafeFileHandle root, SafeFileHandle source, string txn, string owner) {
        if (!Regular(source)) throw new InvalidOperationException("Unexpected history pin entry type.");
        byte[] links = new byte[12];
        IoStatus status;
        int rc = NtQueryInformationFile(source, out status, links, (uint)links.Length, FileStandardLinkInformation);
        if (rc != 0) throw NtError("Query history pin links", rc);
        if (links[8] != 0 || BitConverter.ToUInt32(links, 0) == 0) return UnavailableOpenedLink(source, links);
        string text = "0MPEP1\n" + txn + "\n" + owner + "\n" + Identity(root) + "\n" + Identity(source) + "\n";
        using (var staged = Relative(root, ProofName + "-" + txn, ReadAttributes | WriteData | Delete, 0, Create, true)) {
            bool published = false;
            try {
                Write(staged, Encoding.ASCII.GetBytes(text));
                rc = AddName(staged, root, ProofName, FileRenameInformation);
                if (rc != 0) throw NtError("Publish witness proof", rc);
                published = true;
                FlushDirectory(root);
            } finally {
                if (!published) Unlink(staged);
            }
        }
        return "prepared";
    }

    private static string Link(SafeFileHandle root, SafeFileHandle source, string txn) {
        // Share mode zero serializes with recovery, including after Node exits
        // while this helper is still running. No live journal means no link.
        using (var journal = Relative(root, ProofName, ReadAttributes | ReadData | WriteData | Delete, 0, Open, true)) {
            if (journal == null) throw new InvalidOperationException("Missing witness proof before link.");
            Proof proof = ReadProof(root, journal);
            if (proof == null || proof.Armed || proof.Transaction != txn || !Regular(source) || Identity(source) != proof.Source)
                throw new InvalidOperationException("Witness proof changed before link.");
            using (var occupied = Relative(root, proof.Alias, ReadAttributes, ShareAll)) {
                if (occupied != null) { Unlink(journal); return "collision"; }
            }
            long position;
            if (!SetFilePointerEx(journal, 0, out position, 0)) throw WinError();
            Write(journal, new byte[] { (byte)'1' }); // Persist intent before the namespace operation.
            int rc = AddName(source, root, proof.Alias, FileLinkInformation);
            if (rc == Collision) { Unlink(journal); return "collision"; }
            if (rc != 0) throw NtError("Link history pin", rc);
            // Node uses this only to open a reader. Cleanup never resolves it by path.
            return "linked:" + FinalPath(root).TrimEnd('\\') + "\\" + proof.Alias;
        }
    }

    private static string MissingProof(SafeFileHandle root, string txn, bool handover) {
        if (handover || String.IsNullOrEmpty(txn)) return "absent";
        // An interrupted helper may already have consumed the proof. A live
        // caller knows its nonce, but that only authorizes checking absence.
        using (var alias = Relative(root, ".drop-history-" + txn, ReadAttributes, ShareAll)) {
            if (alias != null) return "foreign";
        }
        FlushDirectory(root);
        return "absent";
    }

    private static string Clean(SafeFileHandle root, SafeFileHandle reader, string txn, string owner, bool handover) {
        string journalIdentity;
        // Classify a directory, reparse point or multi-link proof without
        // opening it for DELETE or reading anything through the occupied name.
        using (var observed = Relative(root, ProofName, ReadAttributes, ShareAll)) {
            if (observed == null) return MissingProof(root, txn, handover);
            if (!PrivateProof(observed)) return "invalid-proof";
            journalIdentity = Identity(observed);
        }
        using (var journal = Relative(root, ProofName, ReadAttributes | ReadData | Delete, 0)) {
            if (journal == null) return MissingProof(root, txn, handover);
            if (!PrivateProof(journal) || Identity(journal) != journalIdentity) return "invalid-proof";
            Proof proof = ReadProof(root, journal);
            if (proof == null) return "invalid-proof";
            if (!String.IsNullOrEmpty(txn) && proof.Transaction != txn) return "other";
            if (String.IsNullOrEmpty(txn) && proof.Owner == owner) return "live";
            string result = "absent";
            // Probe without DELETE first. A mismatched or unarmed alias is
            // not ours. Leave the proof as evidence, rather than silently
            // consuming it and turning the same obstruction into 'absent'.
            using (var observed = Relative(root, proof.Alias, ReadAttributes, ShareAll)) {
                if (observed != null) {
                    if (!proof.Armed || !Regular(observed) || Identity(observed) != proof.Source) return "foreign";
                    bool readOnly = (Attributes(observed) & ReadOnly) != 0;
                    using (var alias = Relative(root, proof.Alias, ReadAttributes | Delete | (readOnly ? WriteAttributes : 0), ShareAll)) {
                        if (alias != null) {
                            if (!Regular(alias) || Identity(alias) != proof.Source) return "foreign";
                            if (handover && (!Regular(reader) || Identity(reader) != proof.Source || FinalPath(reader) != FinalPath(alias)))
                                throw new InvalidOperationException("Reader is not attached to the verified witness link.");
                            Unlink(alias, readOnly);
                            result = "unlinked";
                        }
                    }
                }
            }
            if (handover && result != "unlinked") return result;
            // Even an already absent armed alias may owe the prior barrier.
            if (proof.Armed) FlushDirectory(root);
            Unlink(journal);
            return result;
        }
    }

    public static string Run(string op, string txn, string owner) {
        using (var root = new SafeFileHandle(GetStdHandle(-12), false))
        using (var reader = new SafeFileHandle(GetStdHandle(-10), false)) {
            if ((Attributes(root) & (Directory | ReparsePoint)) != Directory)
                throw new InvalidOperationException("Invalid physical witness directory.");
            if ((op != "clean" || !String.IsNullOrEmpty(txn)) && !Nonce(txn))
                throw new InvalidOperationException("Invalid witness transaction.");
            switch (op) {
                case "prepare":
                    if (!Nonce(owner)) throw new InvalidOperationException("Invalid witness owner.");
                    return Prepare(root, reader, txn, owner);
                case "link": return Link(root, reader, txn);
                case "handover": return Clean(root, reader, txn, owner, true);
                case "clean": return Clean(root, reader, txn, owner, false);
                default: throw new InvalidOperationException("Invalid witness operation.");
            }
        }
    }
}
`;

const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
// These failures may be retried by discovery; none is a cleanup receipt.
const transientWin32 = new Map([
	[5, "EACCES"], [21, "EIO"], [32, "EBUSY"], [33, "EBUSY"], [112, "ENOSPC"], [121, "ETIMEDOUT"],
	[303, "EBUSY"], [995, "EINTR"], [1117, "EIO"], [1237, "EAGAIN"], [1460, "ETIMEDOUT"],
]);
let command: string[] | undefined;

function nativeCommand(): string[] {
	if (command) return command;
	// Keep the inline helper within Windows' process command-line length limit.
	const compressed = gzipSync(Buffer.from(source)).toString("base64");
	const script = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
try {
    $buffer = [IO.MemoryStream]::new([Convert]::FromBase64String('${compressed}'))
    $gzip = [IO.Compression.GZipStream]::new($buffer, [IO.Compression.CompressionMode]::Decompress)
    $text = [IO.StreamReader]::new($gzip)
    Add-Type -TypeDefinition $text.ReadToEnd()
    [Console]::WriteLine([DropHistoryWitness]::Run($env:MPEP_DROP_WITNESS_OP, $env:MPEP_DROP_WITNESS_TXN, $env:MPEP_DROP_WITNESS_OWNER))
} catch {
    $failure = $_.Exception
    while ($null -ne $failure.InnerException -and $failure -isnot [System.ComponentModel.Win32Exception]) {
        $failure = $failure.InnerException
    }
    if ($failure -is [System.ComponentModel.Win32Exception]) {
        [Console]::WriteLine('error-win32:' + $failure.NativeErrorCode + ':' + $failure.Message)
    } else {
        [Console]::WriteLine('error:' + $_.Exception.Message)
    }
}
`;
	return command = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}

export function nativeDropHistoryWitness(
	op: "prepare" | "link" | "handover" | "clean", root: number, txn?: string, reader?: number, owner?: string,
): string {
	const reply = execFileSync(powershell, nativeCommand(), {
		env: {
			...process.env,
			MPEP_DROP_WITNESS_OP: op,
			MPEP_DROP_WITNESS_TXN: txn ?? "",
			MPEP_DROP_WITNESS_OWNER: owner ?? "",
		},
		stdio: [reader ?? "pipe", "pipe", root],
		encoding: "utf8",
		windowsHide: true,
		timeout: 15_000,
	}).trim();
	if (reply === "unnamed" || reply === "legacy-pending" || reply === "prepared" || reply === "collision" || reply.startsWith("linked:") ||
		reply === "absent" || reply === "other" || reply === "live" || reply === "foreign" || reply === "invalid-proof" ||
		reply === "unlinked") return reply;
	const nativeError = /^error-win32:(\d+):([\s\S]*)$/.exec(reply);
	if (nativeError) {
		const [, errno, message] = nativeError;
		const error = new Error(`Windows drop history witness (${op}): ${message} (Win32 error ${errno})`);
		throw Object.assign(error, { code: transientWin32.get(Number(errno)) });
	}
	throw new Error(`Windows drop history witness (${op}): ${reply.replace(/^error:/, "") || "no receipt"}`);
}
