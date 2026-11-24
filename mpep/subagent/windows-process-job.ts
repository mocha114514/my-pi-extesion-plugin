import { execFile, execFileSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, win32 } from "node:path";
import { promisify } from "node:util";
import { writerReceiptFailure, type WriterRecovery } from "./storage-recovery.ts";

const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const run = promisify(execFile);
const tokenPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const options = { timeout: 8_000, windowsHide: true } as const;
const drainedExitCode = 73;
const waitedExitCode = 74;
const wrapperWaitMs = 5_000;
const maxCreateProcessChars = 32_767; // Includes the terminating UTF-16 NUL.
const bootIdPattern = /^win-system-v1:([a-f0-9]{64}):[1-9]\d{14,18}$/;

export interface WindowsProcessTree {
	kind: "windows-job";
	token: string;
}

// The root is born in a non-breakaway job, so even a one-shot parent cannot
// orphan an untracked child. Only RPC stdio is inherited: never the job handle.
const native = String.raw`
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class MpepProcessJob {
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedBytes, Stdin, Stdout, Stderr, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public int Pid, Tid;
    }
    [StructLayout(LayoutKind.Sequential)] struct BasicLimit {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit {
        public BasicLimit Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Total, Active, Terminated;
    }
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit data, int size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data, int size, IntPtr result);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32")] static extern uint GetCurrentProcessId();
    [DllImport("kernel32", SetLastError=true)]
    static extern bool GetProcessTimes(IntPtr handle, out long created, out long ended, out long kernel, out long user);
    [DllImport("kernel32", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32", SetLastError=true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms);
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool ReadFile(IntPtr handle, byte[] bytes, uint size, out uint read, IntPtr overlapped);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool PeekNamedPipe(IntPtr handle, IntPtr bytes, uint size, IntPtr read, out uint available, IntPtr remaining);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateFile(string path, uint access, uint share, IntPtr security, uint mode, uint flags, IntPtr template);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFileAttributes(string path);
    [StructLayout(LayoutKind.Sequential)] struct AttributeTag { public uint Attributes, Tag; }
    [DllImport("kernel32", SetLastError=true)]
    static extern bool GetFileInformationByHandleEx(IntPtr handle, int kind, out AttributeTag info, uint size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool WriteFile(IntPtr handle, byte[] bytes, uint size, out uint written, IntPtr overlapped);
    [DllImport("kernel32", SetLastError=true)] static extern bool FlushFileBuffers(IntPtr handle);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr data,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, IntPtr cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr handle, out uint code);

    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static IntPtr StdHandle(int kind) {
        var handle = GetStdHandle(kind);
        Check(handle != IntPtr.Zero && handle != new IntPtr(-1));
        Check(SetHandleInformation(handle, 1, 1));
        return handle;
    }

    static IntPtr Launch(IntPtr job, string app, string command) {
        var startup = new Startup {
            Size = Marshal.SizeOf(typeof(Startup)), Flags = 0x100, // STARTF_USESTDHANDLES
            Stdin = StdHandle(-10), Stdout = StdHandle(-11), Stderr = StdHandle(-12)
        };
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        var list = Marshal.AllocHGlobal(size);
        var values = Marshal.AllocHGlobal(4 * IntPtr.Size);
        try {
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref size));
            try {
                Marshal.WriteIntPtr(values, job);
                Marshal.WriteIntPtr(values, IntPtr.Size, startup.Stdin);
                Marshal.WriteIntPtr(values, 2 * IntPtr.Size, startup.Stdout);
                Marshal.WriteIntPtr(values, 3 * IntPtr.Size, startup.Stderr);
                Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), values,
                    new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)); // JOB_LIST
                Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), IntPtr.Add(values, IntPtr.Size),
                    new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)); // HANDLE_LIST
                startup.Attributes = list;
                ProcessInfo child;
                // EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW. No unconstrained fallback.
                Check(CreateProcess(app, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero,
                    true, 0x08080000, IntPtr.Zero, IntPtr.Zero, ref startup, out child));
                CloseHandle(child.Thread);
                return child.Process;
            } finally { DeleteProcThreadAttributeList(list); }
        } finally {
            Marshal.FreeHGlobal(values);
            Marshal.FreeHGlobal(list);
        }
    }

    static uint Active(IntPtr job) {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return data.Active;
    }

    static void Drain(IntPtr job) {
        if (Active(job) == 0) return;
        Check(TerminateJobObject(job, 1));
        var elapsed = Stopwatch.StartNew();
        while (Active(job) != 0) {
            if (elapsed.ElapsedMilliseconds >= 2000) throw new TimeoutException("Windows job still has active processes");
            Thread.Sleep(20);
        }
    }

    static string Name(string token) { return @"Global\mpep-subagent-" + token; }

    static void ValidateReceipt(uint attributes) {
        if ((attributes & (0x10 | 0x400)) != 0) // DIRECTORY | REPARSE_POINT
            throw new IOException("Invalid Windows job receipt");
    }

    static void Mark(string receipt, string suffix, uint mode) {
        if (String.IsNullOrEmpty(receipt)) return;
        // Windows PowerShell's .NET Framework may impose MAX_PATH even for
        // namespaced paths. Use Unicode Win32 APIs directly for the receipt.
        var file = CreateFile(receipt + suffix, 0x40000000, 3, IntPtr.Zero, mode, 0x00200080, IntPtr.Zero);
        Check(file != new IntPtr(-1)); // OPEN_REPARSE_POINT (validate the opened object)
        try {
            AttributeTag info;
            Check(GetFileInformationByHandleEx(file, 9, out info, 8)); // FileAttributeTagInfo
            ValidateReceipt(info.Attributes);
            uint written;
            Check(WriteFile(file, new byte[] { 1 }, 1, out written, IntPtr.Zero));
            if (written != 1) throw new IOException("Short Windows job receipt write");
            Check(FlushFileBuffers(file));
        } finally { CloseHandle(file); }
    }

    static bool Marked(string receipt, string suffix) {
        var attributes = GetFileAttributes(receipt + suffix);
        if (attributes == UInt32.MaxValue) {
            var error = Marshal.GetLastWin32Error();
            if (error == 2) return false; // ERROR_FILE_NOT_FOUND
            throw new Win32Exception(error);
        }
        ValidateReceipt(attributes);
        return true;
    }

    static bool WaitForAuthorization(IntPtr owner, EventWaitHandle stop) {
        var stdin = GetStdHandle(-10);
        while (WaitForSingleObject(owner, 0) == 258 && !stop.WaitOne(0)) {
            uint available;
            // ReadFile alone would block even after stop.Set() if the owner is
            // in a synchronous shutdown and libuv has not yet delivered EOF.
            if (!PeekNamedPipe(stdin, IntPtr.Zero, 0, IntPtr.Zero, out available, IntPtr.Zero)) {
                var error = Marshal.GetLastWin32Error();
                if (error == 109 || error == 232 || error == 233) return false; // Closed pipe.
                throw new Win32Exception(error);
            }
            if (available != 0) {
                var ack = new byte[1];
                uint read;
                return ReadFile(stdin, ack, 1, out read, IntPtr.Zero) && read == 1 && ack[0] == 10 &&
                    !stop.WaitOne(0) && WaitForSingleObject(owner, 0) == 258;
            }
            if (stop.WaitOne(20)) return false;
        }
        return false;
    }

    public static void Supervise(string token, int ownerPid, long ownerStart, string app, string command, string receipt) {
        var name = Name(token);
        bool fresh;
        using (var gate = new Mutex(true, name + "-gate", out fresh)) {
            if (!fresh) throw new InvalidOperationException("Windows job gate already exists");
            try {
                using (var stop = new EventWaitHandle(false, EventResetMode.ManualReset, name + "-stop", out fresh)) {
                    if (!fresh) throw new InvalidOperationException("Windows job stop event already exists");
                    var job = CreateJobObject(IntPtr.Zero, name);
                    var creationError = Marshal.GetLastWin32Error();
                    if (job == IntPtr.Zero) throw new Win32Exception(creationError);
                    try {
                        if (creationError == 183) throw new InvalidOperationException("Windows job already exists");
                        // Also kill on supervisor failure, even when managed cleanup cannot run.
                        var limits = new ExtendedLimit { Basic = new BasicLimit { Flags = 0x2000 } };
                        Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimit))));
                        var owner = OpenProcess(0x101000, false, ownerPid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
                        Check(owner != IntPtr.Zero);
                        try {
                            long created, ended, kernel, user;
                            Check(GetProcessTimes(owner, out created, out ended, out kernel, out user));
                            if (created != ownerStart || WaitForSingleObject(owner, 0) != 258) return;
                            Console.Out.WriteLine("mpep-windows-job-ready:" + token + ":" + GetCurrentProcessId());
                            Console.Out.Flush();
                            // The host sends one byte only after seeing ready. Until then,
                            // even abrupt termination of this supervisor cannot orphan a writer.
                            if (!WaitForAuthorization(owner, stop)) return;
                            Mark(receipt, ".armed", 1); // CREATE_NEW
                            uint? exitCode = null;
                            try {
                                var root = Launch(job, app, command);
                                try {
                                    uint result = WaitForMultipleObjects(3, new[] { root, owner, stop.SafeWaitHandle.DangerousGetHandle() }, false, 0xffffffff);
                                    Check(result <= 2);
                                    if (result == 0) {
                                        uint code;
                                        Check(GetExitCodeProcess(root, out code));
                                        exitCode = code;
                                    }
                                } finally { CloseHandle(root); }
                            } finally {
                                Drain(job);
                                Mark(receipt, ".drained", 4); // OPEN_ALWAYS
                            }
                            if (exitCode.HasValue) {
                                try { Console.Out.WriteLine("\nmpep-windows-job-exit:" + token + ":" + exitCode.Value); }
                                catch (IOException) { } // The host may already have closed stdout.
                            }
                        } finally { CloseHandle(owner); }
                    } finally { CloseHandle(job); }
                }
            } finally { gate.ReleaseMutex(); }
        }
    }

    public static uint CancelAndWaitForWrapper(string token, int pid, uint timeout) {
        var wrapper = OpenProcess(0x101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        Check(wrapper != IntPtr.Zero);
        try {
            var elapsed = Stopwatch.StartNew();
            var stopSignalled = false;
            while (true) {
                uint result = WaitForSingleObject(wrapper, 20);
                if (result == 0) break;
                Check(result == 258);
                if (elapsed.ElapsedMilliseconds >= timeout) throw new TimeoutException("Windows RPC wrapper did not exit");
                if (stopSignalled) continue;
                // The wrapper may still be compiling or launching the helper.
                // Retry until its exact exit or until the gate can be cancelled.
                try {
                    using (var stop = EventWaitHandle.OpenExisting(Name(token) + "-stop")) {
                        stop.Set();
                        stopSignalled = true;
                    }
                } catch (WaitHandleCannotBeOpenedException) { }
            }
            uint code;
            Check(GetExitCodeProcess(wrapper, out code));
            return code;
        } finally { CloseHandle(wrapper); }
    }

    public static void Reap(string token, string receipt) {
        var name = Name(token);
        // Retain a live job before signalling stop; even if the supervisor
        // dies unexpectedly, this handle can still verify job accounting.
        var job = OpenJobObject(0x000c, false, name); // QUERY | TERMINATE
        if (job == IntPtr.Zero && Marshal.GetLastWin32Error() != 2) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            Mutex gate = null;
            try { gate = Mutex.OpenExisting(name + "-gate"); } catch (WaitHandleCannotBeOpenedException) { }
            using (gate) {
                if (gate != null) {
                    try { using (var stop = EventWaitHandle.OpenExisting(name + "-stop")) stop.Set(); }
                    catch (WaitHandleCannotBeOpenedException) { }
                    // Serialize with any supervisor that could have received launch permission.
                    try { if (!gate.WaitOne(3500)) throw new TimeoutException("Windows job supervisor did not stop"); }
                    catch (AbandonedMutexException) { }
                }
                try {
                    if (job != IntPtr.Zero) {
                        Drain(job);
                        Mark(receipt, ".drained", 4); // OPEN_ALWAYS
                    } else if (String.IsNullOrEmpty(receipt) || (Marked(receipt, ".armed") && !Marked(receipt, ".drained"))) {
                        // The object name can disappear before the last member exits.
                        throw new InvalidOperationException("Cannot verify the Windows job's final process count");
                    }
                } finally { if (gate != null) gate.ReleaseMutex(); }
            }
        } finally { if (job != IntPtr.Zero) CloseHandle(job); }
    }
}`;

const psFlags = ["-NoLogo", "-NoProfile", "-NonInteractive"];

function script(body: string): string {
	return [
		"$ErrorActionPreference = 'Stop'",
		"$source = $env:MPEP_WINDOWS_JOB_SOURCE; $env:MPEP_WINDOWS_JOB_SOURCE = $null",
		"Add-Type -TypeDefinition $source",
		body,
	].join("; ");
}

// Match Node's Windows argv quoting, including backslashes before a closing quote.
function quote(arg: string): string {
	if (arg && !/[\s"]/.test(arg)) return arg;
	return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/g, "$1$1")}"`;
}

function reapArgs(token: string): string[] {
	if (!tokenPattern.test(token)) throw new Error("Invalid Windows process tree token");
	return [...psFlags, "-Command", script(`[MpepProcessJob]::Reap('${token}', $env:MPEP_WINDOWS_JOB_RECEIPT)`)];
}

function nativeOptions(receipt?: string) {
	return { ...options, env: { ...process.env, MPEP_WINDOWS_JOB_SOURCE: native, MPEP_WINDOWS_JOB_RECEIPT: nativeReceipt(receipt) } };
}

function nativeReceipt(receipt: string | undefined): string | undefined {
	return receipt === undefined ? undefined : win32.toNamespacedPath(receipt);
}

interface BootProbeState {
	bootId?: string;
	retryAt: number;
	probing?: boolean;
}

// Extension reloads can instantiate this module again in the same Node host.
const bootProbeKey = Symbol.for("mpep.subagent.windows-boot-probe.v1");
const bootProbeHost = globalThis as typeof globalThis & { [bootProbeKey]?: BootProbeState };
const bootProbeBackoffMs = 30_000;

export function getWindowsBootId(): string | undefined {
	if (process.platform !== "win32") return undefined;
	const state = bootProbeHost[bootProbeKey] ??= { retryAt: 0 };
	if (state.bootId || state.probing || performance.now() < state.retryAt) return state.bootId;
	state.probing = true;
	try {
		// PID 4 is the kernel's System process; its creation record survives sleep,
		// hibernation and wall-clock corrections. Never compare time minus uptime.
		const probe = [
			"$ErrorActionPreference = 'Stop'",
			"$p = Get-WmiObject -Query 'SELECT Name, CreationDate FROM Win32_Process WHERE ProcessId=4'",
			"if ($p.Name -ne 'System' -or !$p.CreationDate) { exit 1 }",
			"$date = New-Object -ComObject WbemScripting.SWbemDateTime; $date.Value = $p.CreationDate",
			"$base = [Microsoft.Win32.RegistryKey]::OpenBaseKey('LocalMachine', 'Registry64')",
			"$base.OpenSubKey('SOFTWARE\\Microsoft\\Cryptography').GetValue('MachineGuid')",
			"$date.GetFileTime($false)",
		].join("; ");
		const result = execFileSync(powershell, [...psFlags, "-Command", probe], {
			...options, timeout: 2_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
		}).trim().toLowerCase().split(/\r?\n/);
		const [machine, creationTime] = result;
		if (result.length !== 2 || !machine || !tokenPattern.test(machine) || machine === "00000000-0000-0000-0000-000000000000") return;
		const machineHash = createHash("sha256").update(machine).digest("hex");
		const candidate = `win-system-v1:${machineHash}:${creationTime}`;
		if (bootIdPattern.test(candidate)) state.bootId = candidate;
	} catch {
		// Unsupported or unavailable evidence must not authorize cross-boot recovery.
	} finally {
		// Measure from completion so a timeout cannot consume its own backoff.
		if (!state.bootId) state.retryAt = performance.now() + bootProbeBackoffMs;
		state.probing = false;
	}
	return state.bootId;
}

/** Distinguish a reboot from a copied cache or a different installation with the same hostname. */
export function compareWindowsLeaseBoot(id: unknown): "same-boot" | "prior-boot" | "foreign" | "unknown" {
	if (typeof id !== "string") return "unknown";
	const previous = bootIdPattern.exec(id);
	if (!previous || previous[0] !== id) return "unknown";
	const bootId = getWindowsBootId();
	const current = bootId && bootIdPattern.exec(bootId);
	if (!current || current[0] !== bootId) return "unknown";
	if (previous[1] !== current[1]) return "foreign";
	return bootId === id ? "same-boot" : "prior-boot";
}

export function isPriorWindowsBoot(id: unknown): boolean {
	return compareWindowsLeaseBoot(id) === "prior-boot";
}

/** Call only after proving the old owner dead; otherwise it might still authorize a launch. */
export function recoverWindowsProcessTree(token: string, receiptStem: string): WriterRecovery {
	if (process.platform !== "win32" || !tokenPattern.test(token) || !receiptStem) return "blocked";
	try {
		const receipt = lstatSync(`${receiptStem}.drained`, { throwIfNoEntry: false });
		if (receipt) return receipt.isFile() ? "confirmed" : "blocked";
	} catch (error) {
		// An unreadable receipt is not an absent receipt. Do not signal the job
		// until the read has succeeded, or keep reaping because a probe failed.
		return writerReceiptFailure(error);
	}
	try {
		execFileSync(powershell, reapArgs(token), { ...nativeOptions(receiptStem), stdio: "pipe" });
		return "confirmed";
	} catch {
		// The helper may already have signalled or terminated the job. Its
		// failure does not justify running the reaper again on each context.
		return "blocked";
	}
}

export class WindowsProcessJob {
	readonly identity: WindowsProcessTree = { kind: "windows-job", token: randomUUID() };
	private launchAuthorized = false;
	private launchCancelled = false;
	private wrapperConfirmed = false;
	private receipt: string | undefined;
	private rootExitCode: number | undefined;

	readReadyPid(line: string): number | undefined {
		const prefix = `mpep-windows-job-ready:${this.identity.token}:`;
		if (!line.startsWith(prefix)) return;
		const value = line.slice(prefix.length);
		const pid = Number(value);
		if (/^[1-9]\d{0,9}$/.test(value) && pid <= 0x7fffffff) return pid;
	}

	recordExitLine(line: string): boolean {
		const prefix = `mpep-windows-job-exit:${this.identity.token}:`;
		if (!line.startsWith(prefix)) return false;
		const code = line.slice(prefix.length);
		if (/^\d{1,10}$/.test(code)) this.rootExitCode = Number(code);
		return true;
	}

	reportExitCode(code: number | null): number | null {
		return this.rootExitCode ?? (code === drainedExitCode ? null : code === waitedExitCode ? 1 : code);
	}

	invocation(command: string, args: string[], ownerStart: string, env: NodeJS.ProcessEnv) {
		if (!/^\d+$/.test(ownerStart)) throw new Error("Cannot identify Windows subagent owner");
		const commandLine = [command, ...args].map(quote).join(" ");
		if (commandLine.length + 1 > maxCreateProcessChars) {
			throw new Error(`Windows RPC command line is ${commandLine.length + 1} UTF-16 code units including NUL; CreateProcessW allows ${maxCreateProcessChars}`);
		}
		const supervisor = script([
			"$app = $env:MPEP_WINDOWS_JOB_APP; $env:MPEP_WINDOWS_JOB_APP = $null",
			"$line = $env:MPEP_WINDOWS_JOB_LINE; $env:MPEP_WINDOWS_JOB_LINE = $null",
			"$receipt = $env:MPEP_WINDOWS_JOB_RECEIPT; $env:MPEP_WINDOWS_JOB_RECEIPT = $null",
			`[MpepProcessJob]::Supervise('${this.identity.token}', ${process.pid}, ${ownerStart}, $app, $line, $receipt)`,
			`exit ${drainedExitCode}`,
		].join("; "));
		// libuv's Windows job kills the direct child on host death. It allows
		// that child's own subprocess to break away silently, so a bootstrap can
		// propagate normal exit status while the supervisor survives owner death.
		const encoded = Buffer.from(supervisor, "utf16le").toString("base64");
		return {
			command: powershell,
			args: [...psFlags, "-Command", [
				"$ErrorActionPreference = 'Stop'",
				`$child = Start-Process -FilePath '${powershell.replace(/'/g, "''")}' -ArgumentList '-NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}' -NoNewWindow -PassThru`,
				"[void]$child.Handle; $child.WaitForExit()",
				// Do not forward arbitrary inner status as wrapper confirmation.
				`if ($child.ExitCode -eq ${drainedExitCode}) { exit ${drainedExitCode} }; exit ${waitedExitCode}`,
			].join("; ")],
			env: {
				...env,
				MPEP_WINDOWS_JOB_SOURCE: native,
				MPEP_WINDOWS_JOB_APP: command,
				MPEP_WINDOWS_JOB_LINE: commandLine,
			},
		};
	}

	setReceipt(receipt: string | void, env: NodeJS.ProcessEnv): void {
		this.receipt = typeof receipt === "string" ? receipt : undefined;
		env.MPEP_WINDOWS_JOB_RECEIPT = nativeReceipt(this.receipt);
	}

	authorize(child: ChildProcess): void {
		if (this.launchCancelled || this.launchAuthorized || !child.stdin || child.stdin.destroyed || child.stdin.writableEnded) {
			throw new Error("Windows RPC supervisor cannot accept launch authorization");
		}
		this.launchAuthorized = true;
		child.stdin.write("\n");
	}

	private confirmsExit(code: number | null): boolean {
		return code === drainedExitCode || (!this.launchAuthorized && code === waitedExitCode);
	}

	hasConfirmedExit(child: ChildProcess): boolean {
		return this.wrapperConfirmed || this.confirmsExit(child.exitCode);
	}

	private cancelBeforeAuthorization(child: ChildProcess): void {
		this.launchCancelled = true;
		// EOF cancels the one-byte handshake. Leave the wrapper alive to wait
		// on the real supervisor handle and report that it actually exited.
		child.stdin?.destroy();
	}

	private requireWrapperExit(code: number | null): void {
		if (!this.confirmsExit(code)) throw new Error("Windows RPC wrapper did not confirm supervisor exit");
		this.wrapperConfirmed = true;
	}

	async stop(child: ChildProcess): Promise<void> {
		if (this.hasConfirmedExit(child)) return;
		if (!this.launchAuthorized) {
			this.cancelBeforeAuthorization(child);
			if (child.exitCode !== null || child.signalCode !== null) return this.requireWrapperExit(child.exitCode);
			const code = await new Promise<number | null>((resolve, reject) => {
				const onExit = (code: number | null) => {
					clearTimeout(timer);
					resolve(code);
				};
				const timer = setTimeout(() => {
					child.off("exit", onExit);
					reject(new Error("Windows RPC wrapper did not exit after launch cancellation"));
				}, wrapperWaitMs);
				child.once("exit", onExit);
			});
			return this.requireWrapperExit(code);
		}
		try {
			await run(powershell, reapArgs(this.identity.token), nativeOptions(this.receipt));
		} catch (error) {
			if (!this.hasConfirmedExit(child)) throw error;
		}
	}

	force(child: ChildProcess): void {
		if (this.hasConfirmedExit(child)) return;
		if (!this.launchAuthorized) {
			this.cancelBeforeAuthorization(child);
			if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return this.requireWrapperExit(child.exitCode);
			// With no delivered exit event, libuv still holds the exact wrapper
			// process handle. Its PID cannot be recycled during this sync wait.
			const wait = script(`[MpepProcessJob]::CancelAndWaitForWrapper('${this.identity.token}', ${child.pid}, ${wrapperWaitMs})`);
			const code = execFileSync(powershell, [...psFlags, "-Command", wait], {
				...nativeOptions(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
			}).trim();
			return this.requireWrapperExit(/^\d+$/.test(code) ? Number(code) : null);
		}
		execFileSync(powershell, reapArgs(this.identity.token), { ...nativeOptions(this.receipt), stdio: "pipe" });
	}
}
