using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

public static class MpepChristinaJobV2 {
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

    [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct ProcessEntry {
        public uint Size, Usage, Pid;
        public UIntPtr DefaultHeap;
        public uint ModuleId, Threads, ParentPid;
        public int Priority;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Name;
    }
    [StructLayout(LayoutKind.Sequential)] struct UnicodeString {
        public ushort Length, MaximumLength;
        public IntPtr Buffer;
    }

    [DllImport("kernel32", SetLastError=true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
    [DllImport("kernel32", SetLastError=true)] static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32", SetLastError=true)] static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry entry);
    [DllImport("kernel32", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder image, ref int length);
    [DllImport("ntdll")] static extern int NtQueryInformationProcess(IntPtr process, int kind, IntPtr buffer, uint length, out uint returned);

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

    static Dictionary<int, long> Members(IntPtr job) {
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
                    var pids = new Dictionary<int, long>(listed);
                    for (int i = 0; i < listed; i++) {
                        int pid = checked((int)Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64());
                        var process = OpenProcess(0x101000, false, pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
                        Check(process != IntPtr.Zero);
                        try {
                            bool member;
                            Check(IsProcessInJob(process, job, out member));
                            if (!member || Exited(process)) throw new InvalidOperationException("Christina Job membership changed during sampling");
                            long started, ended, kernel, user;
                            Check(GetProcessTimes(process, out started, out ended, out kernel, out user));
                            if (pid <= 0 || started <= 0 || pids.ContainsKey(pid))
                                throw new InvalidOperationException("Invalid christina Job process identity");
                            pids.Add(pid, started);
                        } finally { CloseHandle(process); }
                    }
                    return pids;
                }
                int error = Marshal.GetLastWin32Error();
                if (error != 234) throw new Win32Exception(error);
                capacity *= 2;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        throw new InvalidOperationException("Christina Job member list exceeded the query limit");
    }

    static string Decimal(long value) { return value.ToString(CultureInfo.InvariantCulture); }

    static string MemberList(Dictionary<int, long> members) {
        var list = new StringBuilder();
        foreach (var member in members) {
            if (list.Length != 0) list.Append(',');
            list.Append(Decimal(member.Key)).Append('@').Append(Decimal(member.Value));
        }
        return list.ToString();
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
                File.WriteAllText(pending, parts[0] + ":" + MemberList(Members(job)) + "\n");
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

    const int MaxScanBytes = 4 * 1024 * 1024;
    const string ScanCapability = "scan-v1", ScanRequest = "scan-v1-request";
    const string ScanPending = "scan-v1-response.tmp", ScanResponse = "scan-v1-response";

    static List<ProcessEntry> ScanRows(int writer, Dictionary<int, long> before) {
        // TH32CS_SNAPPROCESS enumerates system-wide, not just the writer's Job.
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        Check(snapshot != new IntPtr(-1));
        try {
            var rows = new List<ProcessEntry>();
            var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
            Check(Process32FirstW(snapshot, ref entry));
            do {
                if (entry.Pid == writer) continue;
                if (entry.ParentPid == writer || (entry.Pid <= Int32.MaxValue && before.ContainsKey((int)entry.Pid))) {
                    if (entry.Pid == 0 || entry.Pid > Int32.MaxValue || entry.ParentPid > Int32.MaxValue || rows.Count >= 65536)
                        throw new InvalidOperationException("Invalid or oversized christina process snapshot");
                    rows.Add(entry);
                }
            } while (Process32NextW(snapshot, ref entry));
            if (Marshal.GetLastWin32Error() != 18) throw new Win32Exception(Marshal.GetLastWin32Error()); // ERROR_NO_MORE_FILES
            return rows;
        } finally { CloseHandle(snapshot); }
    }

    static long LiveStart(IntPtr process) {
        long started, ended, kernel, user;
        return GetProcessTimes(process, out started, out ended, out kernel, out user) && !Exited(process) ? started : 0;
    }

    // ProcessCommandLineInformation returns local-buffer text directly, without
    // reading a remote PEB whose layout depends on the target's architecture.
    static string ConsoleCommand(IntPtr process) {
        uint needed;
        const int infoClass = 60;
        int header = Marshal.SizeOf(typeof(UnicodeString));
        try { NtQueryInformationProcess(process, infoClass, IntPtr.Zero, 0, out needed); }
        catch (EntryPointNotFoundException) { return null; } // Undocumented information may be unavailable.
        if (needed < header || needed > 64 * 1024 + header) return null;
        var buffer = Marshal.AllocHGlobal((int)needed);
        try {
            uint returned;
            if (NtQueryInformationProcess(process, infoClass, buffer, needed, out returned) != 0 ||
                returned < header || returned > needed) return null;
            var text = (UnicodeString)Marshal.PtrToStructure(buffer, typeof(UnicodeString));
            // Do not sign-extend a WoW64 pointer above 2 GiB when validating the returned span.
            long offset = IntPtr.Size == 4
                ? (long)unchecked((uint)text.Buffer.ToInt32()) - unchecked((uint)buffer.ToInt32())
                : text.Buffer.ToInt64() - buffer.ToInt64();
            if (text.Length == 0 || (text.Length & 1) != 0 || text.Length > text.MaximumLength ||
                offset < header || offset > returned - (long)text.Length) return null;
            return Marshal.PtrToStringUni(text.Buffer, text.Length / 2);
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    static void AppendScanRow(StringBuilder rows, ProcessEntry row, IntPtr handle) {
        long started = handle == IntPtr.Zero ? 0 : LiveStart(handle);
        bool console = String.Equals(row.Name, "conhost.exe", StringComparison.OrdinalIgnoreCase);
        string image = null, command = null;
        if (console && started > 0) {
            var path = new StringBuilder(32768);
            int length = path.Capacity;
            if (QueryFullProcessImageName(handle, 0, path, ref length)) {
                command = ConsoleCommand(handle);
                if (!String.IsNullOrEmpty(command) && LiveStart(handle) == started) image = path.ToString();
                else command = null;
            }
        }
        rows.Append(Decimal(row.Pid)).Append(':').Append(Decimal(row.ParentPid)).Append(':')
            .Append(Decimal(started)).Append(':').Append(console ? "1:" : "0:");
        if (image != null) rows.Append(Convert.ToBase64String(Encoding.Unicode.GetBytes(image)));
        rows.Append(':');
        if (command != null) rows.Append(Convert.ToBase64String(Encoding.Unicode.GetBytes(command)));
        rows.Append('\n');
        if (rows.Length > MaxScanBytes) throw new InvalidOperationException("Oversized christina scan reply");
    }

    static string ScanRelease(IntPtr job, ProcessInfo writer) {
        int writerPid = checked((int)writer.Pid);
        long writerStarted = LiveStart(writer.Process);
        var before = Members(job);
        long bound;
        if (writerStarted <= 0 || !before.TryGetValue(writerPid, out bound) || bound != writerStarted)
            throw new InvalidOperationException("Unproved christina scan writer");
        var pinned = new Dictionary<int, IntPtr>();
        try {
            foreach (var row in ScanRows(writerPid, before)) {
                int pid = (int)row.Pid;
                var handle = OpenProcess(0x101000, false, pid);
                if (handle == IntPtr.Zero) continue; // Still report the row if the second snapshot sees it.
                if (pinned.ContainsKey(pid)) { CloseHandle(handle); throw new InvalidOperationException("Duplicate scan PID"); }
                pinned.Add(pid, handle);
            }
            // Obtain PPIDs while the corresponding handles are held. A row
            // that newly appeared or cannot be pinned is never an exemption.
            var rows = new StringBuilder();
            foreach (var row in ScanRows(writerPid, before)) {
                IntPtr handle;
                pinned.TryGetValue((int)row.Pid, out handle);
                AppendScanRow(rows, row, handle);
            }
            var after = Members(job);
            if (!after.TryGetValue(writerPid, out bound) || bound != writerStarted || Exited(writer.Process))
                throw new InvalidOperationException("Christina writer changed during release scan");
            return MemberList(before) + "\n" + MemberList(after) + "\n" + rows.ToString();
        } finally {
            foreach (var handle in pinned.Values) CloseHandle(handle);
        }
    }

    static void ReplyScan(IntPtr job, ProcessInfo writer, string dir, byte[] key) {
        try {
            var pending = Path.Combine(dir, ScanPending);
            var published = Path.Combine(dir, ScanResponse);
            if (!File.Exists(pending)) {
                string request = Path.Combine(dir, ScanRequest);
                if (!File.Exists(request)) return;
                string fields;
                using (var input = new FileStream(request, FileMode.Open, FileAccess.Read, FileShare.Read)) {
                    byte[] bounded = new byte[49];
                    int count = input.Read(bounded, 0, bounded.Length);
                    fields = count < bounded.Length && input.Position == input.Length ? Encoding.ASCII.GetString(bounded, 0, count) : "";
                }
                File.Delete(request);
                var parts = fields.Split(':');
                Guid nonce;
                if (parts.Length != 2 || !Guid.TryParseExact(parts[0], "D", out nonce) ||
                    parts[0] != nonce.ToString("D") || parts[1] != Decimal(writer.Pid)) return;
                string prefix = fields + ":";
                string payload = ScanRelease(job, writer);
                if (prefix.Length + 65 + payload.Length > MaxScanBytes) return;
                using (var mac = new HMACSHA256(key)) {
                    string tag = BitConverter.ToString(mac.ComputeHash(Encoding.ASCII.GetBytes(prefix + "\n" + payload)))
                        .Replace("-", "").ToLowerInvariant();
                    File.WriteAllText(pending, prefix + tag + "\n" + payload);
                }
            }
            File.Delete(published);
            File.Move(pending, published);
        } catch (IOException) { /* Retry publication or let the worker request a fresh scan. */ }
        catch (UnauthorizedAccessException) { /* Missing evidence is not a clean release. */ }
        catch (Win32Exception) { /* Snapshot failure is not negative evidence. */ }
        catch (InvalidOperationException) { /* Never publish a partial snapshot. */ }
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

    static uint? Supervise(IntPtr job, IntPtr owner, string dir, string app, string line, byte[] scanKey,
        ref ProcessInfo writer, ref bool membershipVerified) {
        string stop = Path.Combine(dir, "stop"), go = Path.Combine(dir, "go");
        if (Exited(owner) || File.Exists(stop)) return null;

        Launch(job, app, line, ref writer);
        bool member;
        if (!IsProcessInJob(writer.Process, job, out member) || !member)
            throw new InvalidOperationException("Christina writer job assignment was not verified");
        membershipVerified = true;

        // The writer cannot run before the owner sees the PID and writes go.
        if (scanKey != null) File.WriteAllText(Path.Combine(dir, ScanCapability), "native-v1:" + Decimal(writer.Pid) + "\n");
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
            if (authorized) {
                ReplyMembers(job, writer.Pid, dir);
                if (scanKey != null) ReplyScan(job, writer, dir, scanKey);
            }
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

    public static int Run(int ownerPid, long ownerStart, string dir, string app, string line,
        int drainCode, int cleanDrainCode, string exitKey) {
        return Run(ownerPid, ownerStart, dir, app, line, drainCode, cleanDrainCode, exitKey, null);
    }

    public static int Run(int ownerPid, long ownerStart, string dir, string app, string line,
        int drainCode, int cleanDrainCode, string exitKey, string scanSecret) {
        byte[] scanKey = null;
        if (scanSecret != null) {
            if (scanSecret.Length != 64) throw new ArgumentException("Invalid christina scan key");
            scanKey = new byte[32];
            for (int i = 0; i < scanKey.Length; i++)
                scanKey[i] = Byte.Parse(scanSecret.Substring(i * 2, 2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture);
        }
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
                    writerExit = Supervise(job, owner, dir, app, line, scanKey, ref writer, ref membershipVerified);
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
                // Drain alone is never a clean writer exit. The zero must
                // come from the retained handle after authorization.
                if (failure != null) Report("Windows christina supervision failed: {0}", failure);
                else if (writerExit == 0) return cleanDrainCode;
                else if (writerExit.HasValue) RecordWriterExit(dir, writerExit.Value, exitKey);
                return drainCode;
            } finally { CloseHandle(job); }
        } finally {
            try {
                if (sameOwner && Exited(owner)) {
                    foreach (var name in new[] { "pid.tmp", "pid", "go", "stop", "writer-exit",
                        "members-request", "members-response.tmp", "members-response",
                        ScanCapability, ScanRequest, ScanRequest + ".tmp", ScanPending, ScanResponse })
                        File.Delete(Path.Combine(dir, name));
                    Directory.Delete(dir);
                }
            } catch (IOException) { /* Private state only. */ }
            catch (UnauthorizedAccessException) { /* Private state only. */ }
            finally { CloseHandle(owner); }
        }
    }
}
