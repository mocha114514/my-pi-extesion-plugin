using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

// Resident launchers from 3608556 and b31dc5f both resolve this filename.
// Keep their wire protocols separate; current launchers use the V2 source.
public static class MpepChristinaJob {
    [StructLayout(LayoutKind.Sequential)] struct Startup {
        public int Size;
        public IntPtr Reserved, Desktop, Title;
        public int X, Y, XSize, YSize, XChars, YChars, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedBytes, Stdin, Stdout, Stderr, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)] struct ProcessInfo {
        public IntPtr Process, Thread;
        public uint Pid, Tid;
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
    [DllImport("kernel32", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit data, int size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data, int size, IntPtr result);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr data, int size, IntPtr result);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool GetProcessTimes(IntPtr process, out long started, out long ended, out long kernel, out long user);
    [DllImport("kernel32", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32", SetLastError=true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool all, uint ms);
    [DllImport("kernel32", SetLastError=true)] static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr data,
        IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool CreateProcess(string app, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, IntPtr cwd, ref Startup startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError=true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
    [DllImport("kernel32", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);

    const uint Signaled = 0, Timeout = 258;
    const uint CreateSuspended = 0x4, ExtendedStartup = 0x80000, CreateNoWindow = 0x8000000;

    static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static bool Exited(IntPtr process) {
        uint result = WaitForSingleObject(process, 0);
        Check(result == Signaled || result == Timeout);
        return result == Signaled;
    }
    static IntPtr StdHandle(int kind) {
        var handle = GetStdHandle(kind);
        Check(handle != IntPtr.Zero && handle != new IntPtr(-1));
        Check(SetHandleInformation(handle, 1, 1));
        return handle;
    }

    static void Launch(IntPtr job, string app, string line, ref ProcessInfo writer) {
        var startup = new Startup {
            Size = Marshal.SizeOf(typeof(Startup)), Flags = 0x100, // STARTF_USESTDHANDLES
            Stdin = StdHandle(-10), Stdout = StdHandle(-11), Stderr = StdHandle(-12)
        };
        IntPtr size = IntPtr.Zero;
        InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref size);
        var list = Marshal.AllocHGlobal(size);
        try {
            var values = Marshal.AllocHGlobal(4 * IntPtr.Size);
            try {
                Check(InitializeProcThreadAttributeList(list, 2, 0, ref size));
                try {
                    Marshal.WriteIntPtr(values, job);
                    Marshal.WriteIntPtr(values, IntPtr.Size, startup.Stdin);
                    Marshal.WriteIntPtr(values, 2 * IntPtr.Size, startup.Stdout);
                    Marshal.WriteIntPtr(values, 3 * IntPtr.Size, startup.Stderr);
                    // Request job membership as part of creation, never by PID
                    // after launch. Only RPC stdio is inherited. The suspended
                    // writer is not released until membership has been verified.
                    Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x2000d), values,
                        new IntPtr(IntPtr.Size), IntPtr.Zero, IntPtr.Zero)); // JOB_LIST
                    Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), IntPtr.Add(values, IntPtr.Size),
                        new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero)); // HANDLE_LIST
                    startup.Attributes = list;
                    Check(CreateProcess(app, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true,
                        ExtendedStartup | CreateNoWindow | CreateSuspended, IntPtr.Zero, IntPtr.Zero, ref startup, out writer));
                } finally { DeleteProcThreadAttributeList(list); }
            } finally { Marshal.FreeHGlobal(values); }
        } finally { Marshal.FreeHGlobal(list); }
    }

    static uint Active(IntPtr job) {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return data.Active;
    }

    static string Members(IntPtr job, bool legacy) {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST: two DWORDs followed by ULONG_PTR IDs.
        // ERROR_MORE_DATA can occur when the Job grows after the accounting query.
        uint capacity = Math.Max(16u, Active(job));
        while (capacity <= 65536) {
            int size = 8 + (int)capacity * IntPtr.Size;
            var buffer = Marshal.AllocHGlobal(size);
            try {
                if (QueryInformationJobObject(job, 3, buffer, size, IntPtr.Zero)) {
                    int assigned = Marshal.ReadInt32(buffer), listed = Marshal.ReadInt32(buffer, 4);
                    if (assigned != listed || listed < 0 || listed > capacity)
                        throw new InvalidOperationException("Incomplete christina Job member list");
                    var pids = new string[listed];
                    for (int i = 0; i < listed; i++) {
                        int pid = checked((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                        if (legacy) {
                            // The five-argument caller only understands bare PIDs.
                            pids[i] = pid.ToString(CultureInfo.InvariantCulture);
                            continue;
                        }
                        var process = OpenProcess(0x101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
                        Check(process != IntPtr.Zero);
                        try {
                            bool member;
                            Check(IsProcessInJob(process, job, out member));
                            if (!member || Exited(process)) throw new InvalidOperationException("Christina Job membership changed during sampling");
                            long started, ended, kernel, user;
                            Check(GetProcessTimes(process, out started, out ended, out kernel, out user));
                            pids[i] = pid.ToString(CultureInfo.InvariantCulture) + "@" + started.ToString(CultureInfo.InvariantCulture);
                        } finally { CloseHandle(process); }
                    }
                    return String.Join(",", pids);
                }
                int error = Marshal.GetLastWin32Error();
                if (error != 234) throw new Win32Exception(error);
                capacity *= 2;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("Christina Job member list exceeded the query limit");
    }

    static void ReplyMembers(IntPtr job, uint writerPid, string dir, bool legacy) {
        try {
            var pending = Path.Combine(dir, "members-response.tmp");
            var published = Path.Combine(dir, "members-response");
            if (!File.Exists(pending)) {
                string requestFile = Path.Combine(dir, "members-request");
                if (!File.Exists(requestFile)) return;
                var request = new FileInfo(requestFile).Length <= 48 ? File.ReadAllText(requestFile) : "";
                File.Delete(requestFile); // The helper alone consumes requests.
                var parts = request.Split(':');
                Guid nonce;
                if (parts.Length != 2 || !Guid.TryParseExact(parts[0], "D", out nonce) ||
                    parts[1] != writerPid.ToString(CultureInfo.InvariantCulture)) return;
                File.WriteAllText(pending, parts[0] + ":" + Members(job, legacy) + "\n");
            }
            // Retry publication on the next poll if the worker was reading
            // the previous response and Windows would not let us replace it.
            File.Delete(published);
            File.Move(pending, published);
        } catch (IOException) { /* The worker may cancel or replace its request. */ }
        catch (UnauthorizedAccessException) { /* The worker will refuse an unverified release. */ }
        catch (Win32Exception) { /* A failed query must not terminate the writer. */ }
        catch (InvalidOperationException) { /* An incomplete list is not a release proof. */ }
    }

    static void Drain(IntPtr job, IntPtr writer, bool membershipVerified) {
        const int timeout = 3000;
        var elapsed = Stopwatch.StartNew();
        // If membership could not be verified, the writer is still suspended.
        // Terminate it by its exact handle rather than relying on Job accounting.
        if (writer != IntPtr.Zero && !membershipVerified && !Exited(writer))
            Check(TerminateProcess(writer, 1) || Exited(writer));
        if (Active(job) != 0) {
            Check(TerminateJobObject(job, 1));
            while (Active(job) != 0) {
                if (elapsed.ElapsedMilliseconds >= timeout) throw new TimeoutException("Christina Job still has active processes");
                Thread.Sleep(20);
            }
        }
        // Job accounting covers the managed scope. Also wait on the exact
        // writer handle, including cancellation before it was ever resumed.
        uint remaining = (uint)Math.Max(0, timeout - elapsed.ElapsedMilliseconds);
        if (writer != IntPtr.Zero) {
            uint result = WaitForSingleObject(writer, remaining);
            if (result == Timeout) throw new TimeoutException("Christina writer did not finish exiting");
            Check(result == Signaled);
        }
    }

    static uint? Supervise(IntPtr job, IntPtr owner, string dir, string app, string line,
        bool legacy, ref ProcessInfo writer, ref bool membershipVerified) {
        string stop = Path.Combine(dir, "stop"), go = Path.Combine(dir, "go");
        if (Exited(owner) || File.Exists(stop)) return null;

        // The old caller treats absence of this marker after helper exit as
        // evidence that no writer could have been created.
        if (legacy) File.WriteAllBytes(Path.Combine(dir, "creating"), new byte[0]);
        Launch(job, app, line, ref writer);
        bool member;
        if (!IsProcessInJob(writer.Process, job, out member) || !member)
            throw new InvalidOperationException("Christina writer job assignment was not verified");
        membershipVerified = true;

        var pending = Path.Combine(dir, "pid.tmp");
        File.WriteAllText(pending, writer.Pid.ToString(CultureInfo.InvariantCulture));
        File.Move(pending, Path.Combine(dir, "pid"));

        var handles = new[] { writer.Process, owner };
        bool authorized = false;
        for (;;) {
            uint result = WaitForMultipleObjects(2, handles, false, 25);
            if (result == Signaled) {
                if (!authorized) return null;
                uint exitCode;
                Check(GetExitCodeProcess(writer.Process, out exitCode));
                return exitCode;
            }
            // A cancellation or forced Job termination isn't a natural writer exit.
            if (result == 1 || File.Exists(stop)) return null;
            Check(result == Timeout);
            if (!authorized && File.Exists(go)) {
                Check(ResumeThread(writer.Thread) == 1);
                authorized = true;
            }
            if (authorized) ReplyMembers(job, writer.Pid, dir, legacy);
        }
    }

    public static void PrintExitCode(int pid, uint timeout) {
        // The caller still owns libuv's retained handle to this process.
        // OpenProcess therefore cannot resolve a recycled process ID.
        var process = OpenProcess(0x101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        Check(process != IntPtr.Zero);
        try {
            uint result = WaitForSingleObject(process, timeout);
            if (result == Timeout) return;
            Check(result == Signaled);
            uint code;
            Check(GetExitCodeProcess(process, out code));
            Console.WriteLine(code.ToString(CultureInfo.InvariantCulture));
        } finally { CloseHandle(process); }
    }

    static void RecordWriterExit(string dir, uint code, string exitKey) {
        var text = code.ToString(CultureInfo.InvariantCulture);
        // The worker knows this path, but not the key. Even a forged file
        // cannot change the native drain class or the reported writer code.
        try {
            using (var mac = new HMACSHA256(Convert.FromBase64String(exitKey))) {
                var hash = mac.ComputeHash(Encoding.ASCII.GetBytes(text));
                var proof = BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
                using (var output = new FileStream(Path.Combine(dir, "writer-exit"), FileMode.CreateNew, FileAccess.Write)) {
                    var bytes = Encoding.ASCII.GetBytes(text + ":" + proof);
                    output.Write(bytes, 0, bytes.Length);
                }
            }
        } catch (IOException) { /* Diagnostics must not suppress native drain. */ }
        catch (UnauthorizedAccessException) { /* Diagnostics must not suppress native drain. */ }
        Report("Windows christina writer exited with code {0}.", text);
    }

    static void Report(string format, object details) {
        try { Console.Error.WriteLine(format, details); }
        catch (IOException) { /* The owner may have closed stderr. */ }
    }

    public static int Run(int ownerPid, long ownerStart, string dir, string app, string line) {
        return RunCore(ownerPid, ownerStart, dir, app, line, true, 0, 0, null);
    }

    public static int Run(int ownerPid, long ownerStart, string dir, string app, string line,
        int drainCode, int cleanDrainCode, string exitKey) {
        return RunCore(ownerPid, ownerStart, dir, app, line, false, drainCode, cleanDrainCode, exitKey);
    }

    static int RunCore(int ownerPid, long ownerStart, string dir, string app, string line,
        bool legacy, int drainCode, int cleanDrainCode, string exitKey) {
        var owner = OpenProcess(0x101000, false, ownerPid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        Check(owner != IntPtr.Zero);
        bool sameOwner = false;
        try {
            long started, ended, kernel, user;
            Check(GetProcessTimes(owner, out started, out ended, out kernel, out user));
            if (started != ownerStart) return 1;
            sameOwner = true;
            var job = CreateJobObject(IntPtr.Zero, null); // Anonymous and non-inheritable.
            Check(job != IntPtr.Zero);
            try {
                // No BREAKAWAY_OK or SILENT_BREAKAWAY_OK. The last job handle
                // also kills descendants if this supervisor is terminated.
                var limits = new ExtendedLimit { Basic = new BasicLimit { Flags = 0x2000 } };
                Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimit))));
                var writer = new ProcessInfo();
                bool membershipVerified = false;
                uint? writerExit = null;
                Exception failure = null;
                try {
                    writerExit = Supervise(job, owner, dir, app, line, legacy, ref writer, ref membershipVerified);
                } catch (Exception error) {
                    failure = error;
                } finally {
                    // A startup error may precede CreateProcess or leave a
                    // suspended writer. Prove drain either way, but let any
                    // failure of the proof itself escape without a receipt.
                    try { Drain(job, writer.Process, membershipVerified); }
                    finally {
                        if (writer.Thread != IntPtr.Zero) CloseHandle(writer.Thread);
                        if (writer.Process != IntPtr.Zero) CloseHandle(writer.Process);
                    }
                }
                if (failure != null) Report("Windows christina supervision failed: {0}", failure);
                if (legacy) {
                    // 3608556 may block Node while polling this file. Never
                    // publish it for the authenticated eight-argument route.
                    File.WriteAllBytes(Path.Combine(dir, "drained"), new byte[0]);
                    return writerExit.HasValue ? unchecked((int)writerExit.Value) : 1;
                }
                // Drain alone is never a clean writer exit. The zero must
                // come from the retained handle after authorization.
                if (writerExit == 0) return cleanDrainCode;
                if (writerExit.HasValue) RecordWriterExit(dir, writerExit.Value, exitKey);
                return drainCode;
            } finally { CloseHandle(job); }
        } finally {
            try {
                if (sameOwner && Exited(owner)) {
                    foreach (var name in new[] { "creating", "pid.tmp", "pid", "go", "stop", "drained",
                        "writer-exit", "members-request", "members-response.tmp", "members-response" })
                        File.Delete(Path.Combine(dir, name));
                    Directory.Delete(dir);
                }
            } catch (IOException) { /* Private state only. */ }
            catch (UnauthorizedAccessException) { /* Private state only. */ }
            finally { CloseHandle(owner); }
        }
    }
}
