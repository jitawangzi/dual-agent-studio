// Invocation-owned Windows job. Closing the bridge also closes this handle, so
// descendants cannot outlive cancellation, even if the original CLI has exited.
// No PID lookup, inherited handles, breakaway permission or unrelated processes.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

namespace DualAgentStudio {
    public sealed class CliProcessJob : IDisposable {
        const uint KillOnClose = 0x2000;
        readonly SafeFileHandle job;
        [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinWorkingSet, MaxWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)] struct IoCounters {
            public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        }
        [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
            public BasicLimits Basic;
            public IoCounters Io;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }
        [StructLayout(LayoutKind.Sequential)] struct Accounting {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
        }
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        static extern SafeFileHandle CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits info, uint length);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool QueryInformationJobObject(SafeFileHandle job, int kind, out Accounting info, uint length, IntPtr returned);
        [DllImport("kernel32.dll", SetLastError=true, EntryPoint="QueryInformationJobObject")]
        static extern bool QueryProcessIds(SafeFileHandle job, int kind, IntPtr info, uint length, IntPtr returned);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError=true)]
        static extern bool TerminateJobObject(SafeFileHandle job, uint code);
        public CliProcessJob() {
            job = CreateJobObject(IntPtr.Zero, null);
            if (job.IsInvalid) { job.Dispose(); throw new Win32Exception(); }
            var limits = new ExtendedLimits(); limits.Basic.Flags = KillOnClose;
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf<ExtendedLimits>())) {
                var error = new Win32Exception(); job.Dispose(); throw error;
            }
        }
        public void Attach(Process original) {
            if (!AssignProcessToJobObject(job, original.Handle)) throw new Win32Exception();
        }
        public sealed class Member {
            public long pid;
            public string state = "MEMBER_AT_JOB_QUERY";
        }
        public sealed class PublicSnapshot {
            public bool available, membersComplete;
            public uint activeProcesses, totalProcesses;
            public int errorCode;
            public Member[] members = new Member[0];
        }
        // Query this retained, invocation-owned job only. One bounded sample,
        // no WMI, process enumeration, privilege escalation or PID reopening.
        public PublicSnapshot Snapshot() {
            var result = new PublicSnapshot(); Accounting accounting;
            if (!QueryInformationJobObject(job, 1, out accounting, (uint)Marshal.SizeOf<Accounting>(), IntPtr.Zero)) {
                result.errorCode = Marshal.GetLastWin32Error(); return result;
            }
            result.available = true; result.activeProcesses = accounting.ActiveProcesses;
            result.totalProcesses = accounting.TotalProcesses;
            const int capacity = 64;
            int bytes = 8 + capacity * IntPtr.Size;
            IntPtr buffer = Marshal.AllocHGlobal(bytes);
            try {
                // Initialize header so failed queries cannot publish stale bytes.
                Marshal.WriteInt32(buffer, 0, 0); Marshal.WriteInt32(buffer, 4, 0);
                bool ok = QueryProcessIds(job, 3, buffer, (uint)bytes, IntPtr.Zero);
                int error = ok ? 0 : Marshal.GetLastWin32Error();
                if (!ok && error != 234) { result.errorCode = error; return result; }
                int assigned = Marshal.ReadInt32(buffer, 0), listed = Marshal.ReadInt32(buffer, 4);
                int count = Math.Max(0, Math.Min(capacity, listed));
                result.members = new Member[count];
                for (int i = 0; i < count; i++) result.members[i] = new Member { pid = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt64() };
                result.membersComplete = ok && assigned == listed;
                result.errorCode = error;
            } finally { Marshal.FreeHGlobal(buffer); }
            return result;
        }
        public void StopAndWait(long deadlineUnixMs) {
            Accounting info;
            if (!QueryInformationJobObject(job, 1, out info, (uint)Marshal.SizeOf<Accounting>(), IntPtr.Zero)) throw new Win32Exception();
            if (info.ActiveProcesses == 0) return;
            if (!TerminateJobObject(job, 1)) throw new Win32Exception();
            var clock = Stopwatch.StartNew();
            do {
                if (!QueryInformationJobObject(job, 1, out info, (uint)Marshal.SizeOf<Accounting>(), IntPtr.Zero)) throw new Win32Exception();
                if (info.ActiveProcesses == 0) return;
                long remaining = Math.Min(5000 - clock.ElapsedMilliseconds,
                    deadlineUnixMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
                if (remaining <= 0) break;
                Thread.Sleep((int)Math.Min(5, remaining));
            } while (true);
            throw new InvalidOperationException("PROCESS_TREE_CLEANUP_TIMEOUT: Invocation job is still active.");
        }
        public void Dispose() { job.Dispose(); }
    }
}
