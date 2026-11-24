using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class MpepRelayJob {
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

    static ProcessInfo Launch(IntPtr job, string app, string line) {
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
                    ProcessInfo writer;
                    Check(CreateProcess(app, new StringBuilder(line), IntPtr.Zero, IntPtr.Zero, true,
                        ExtendedStartup | CreateNoWindow | CreateSuspended, IntPtr.Zero, IntPtr.Zero, ref startup, out writer));
                    return writer;
                } finally { DeleteProcThreadAttributeList(list); }
            } finally { Marshal.FreeHGlobal(values); }
        } finally { Marshal.FreeHGlobal(list); }
    }

    static uint Active(IntPtr job) {
        Accounting data;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero));
        return data.Active;
    }

    static string Members(IntPtr job) {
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
                        throw new InvalidOperationException("Incomplete relay Job member list");
                    var pids = new string[listed];
                    for (int i = 0; i < listed; i++) {
                        pids[i] = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64().ToString(CultureInfo.InvariantCulture);
                    }
                    return String.Join(",", pids);
                }
                int error = Marshal.GetLastWin32Error();
                if (error != 234) throw new Win32Exception(error);
                capacity *= 2;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("Relay Job member list exceeded the query limit");
    }

    static void ReplyMembers(IntPtr job, uint writerPid, string dir) {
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
                File.WriteAllText(pending, parts[0] + ":" + Members(job) + "\n");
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

    static void Drain(IntPtr job) {
        if (Active(job) == 0) return;
        Check(TerminateJobObject(job, 1));
        var elapsed = Stopwatch.StartNew();
        while (Active(job) != 0) {
            if (elapsed.ElapsedMilliseconds >= 3000) throw new TimeoutException("Relay job still has active processes");
            Thread.Sleep(20);
        }
    }

    static int Supervise(IntPtr job, IntPtr owner, string dir, string app, string line) {
        string stop = Path.Combine(dir, "stop"), go = Path.Combine(dir, "go");
        if (Exited(owner) || File.Exists(stop)) return 1;
        File.WriteAllBytes(Path.Combine(dir, "creating"), new byte[0]);
        var writer = Launch(job, app, line);
        try {
            bool member;
            if (!IsProcessInJob(writer.Process, job, out member) || !member) {
                // Do not resume an unverified process. The retained handle is
                // safe even if the process died during registration.
                Check(TerminateProcess(writer.Process, 1) || Exited(writer.Process));
                Check(WaitForSingleObject(writer.Process, 0xffffffff) == Signaled);
                throw new InvalidOperationException("Relay writer job assignment was not verified");
            }
            var pending = Path.Combine(dir, "pid.tmp");
            File.WriteAllText(pending, writer.Pid.ToString(CultureInfo.InvariantCulture));
            File.Move(pending, Path.Combine(dir, "pid"));

            var handles = new[] { writer.Process, owner };
            bool authorized = false;
            for (;;) {
                uint result = WaitForMultipleObjects(2, handles, false, 25);
                if (result == Signaled) {
                    uint exitCode;
                    Check(GetExitCodeProcess(writer.Process, out exitCode));
                    return unchecked((int)exitCode);
                }
                if (result == 1 || File.Exists(stop)) return 1;
                Check(result == Timeout);
                if (!authorized && File.Exists(go)) {
                    Check(ResumeThread(writer.Thread) == 1);
                    authorized = true;
                }
                if (authorized) ReplyMembers(job, writer.Pid, dir);
            }
        } finally {
            CloseHandle(writer.Thread);
            CloseHandle(writer.Process);
        }
    }

    public static int Run(int ownerPid, long ownerStart, string dir, string app, string line) {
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
                try {
                    return Supervise(job, owner, dir, app, line);
                } finally {
                    Drain(job);
                    File.WriteAllBytes(Path.Combine(dir, "drained"), new byte[0]);
                }
            } finally { CloseHandle(job); }
        } finally {
            try {
                if (sameOwner && Exited(owner)) {
                    foreach (var name in new[] { "creating", "pid.tmp", "pid", "go", "stop", "drained",
                        "members-request", "members-response.tmp", "members-response" })
                        File.Delete(Path.Combine(dir, name));
                    Directory.Delete(dir);
                }
            } catch (IOException) { /* Private state only. */ }
            catch (UnauthorizedAccessException) { /* Private state only. */ }
            finally { CloseHandle(owner); }
        }
    }
}
