using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

internal static class RuntimeTaskHost
{
    private const uint KillOnJobClose = 0x2000;
    private const int ExtendedLimitInformation = 9;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int type, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    private static string StopEvent(SecurityIdentifier owner, int pid) {
        return @"Local\AiRule.DshRuntimeHost." + owner.Value + "." + pid + ".stop";
    }

    private static string QuoteFile(string filename) {
        if (filename.Length < 3 || !Char.IsLetter(filename[0]) || filename.Substring(1, 2) != @":\" ||
            filename.IndexOf('"') >= 0 || !File.Exists(filename)) throw new ArgumentException("Expected an absolute local file.");
        return "\"" + filename + "\"";
    }

    private static int Run(string node, string daemon, string config, SecurityIdentifier owner) {
        QuoteFile(node);
        var entry = QuoteFile(daemon);
        var setting = QuoteFile(config);
        using (var host = Process.GetCurrentProcess()) {
            // Keep this non-inheritable handle open until Windows exits the host (also on crashes).
            // Closing it here would terminate the host before it can return the child's exit code.
            var job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            var limits = new ExtendedLimits { Basic = new BasicLimits { LimitFlags = KillOnJobClose } };
            if (!SetInformationJobObject(job, ExtendedLimitInformation, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))) ||
                !AssignProcessToJobObject(job, host.Handle)) throw new Win32Exception(Marshal.GetLastWin32Error());

            var permissions = new EventWaitHandleSecurity();
            permissions.AddAccessRule(new EventWaitHandleAccessRule(owner, EventWaitHandleRights.FullControl, AccessControlType.Allow));
            bool created;
            using (var stop = new EventWaitHandle(false, EventResetMode.AutoReset, StopEvent(owner, host.Id), out created, permissions))
            using (var exited = new ManualResetEvent(false))
            using (var child = new Process { EnableRaisingEvents = true, StartInfo = new ProcessStartInfo {
                FileName = node, Arguments = entry + " --config " + setting + " --supervised",
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true
            } }) {
                if (!created) return 3;
                child.Exited += (sender, args) => exited.Set();
                if (!child.Start()) return 4;
                if (WaitHandle.WaitAny(new WaitHandle[] { exited, stop }) == 1) {
                    // The child owns graceful draining. If it fails to exit, keep supervising it.
                    try { child.StandardInput.Close(); } catch (IOException) { }
                }
                child.WaitForExit();
                return child.ExitCode;
            }
        }
    }

    private static int Main(string[] args) {
        try {
            using (var identity = WindowsIdentity.GetCurrent()) {
                int pid;
                if (args.Length == 2 && (args[0] == "--stop" || args[0] == "--check-stop") &&
                    Int32.TryParse(args[1], out pid) && pid > 0) {
                    using (var stop = EventWaitHandle.OpenExisting(StopEvent(identity.User, pid), EventWaitHandleRights.Modify)) {
                        return args[0] == "--check-stop" || stop.Set() ? 0 : 5;
                    }
                }
                return args.Length == 3 ? Run(args[0], args[1], args[2], identity.User) : 2;
            }
        } catch (Exception) {
            return 1;
        }
    }
}
