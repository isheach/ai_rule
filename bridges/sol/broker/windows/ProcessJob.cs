using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;

namespace AiRule.Sol.Windows
{
    internal static class ProcessJob
    {
        private const uint CreateSuspended = 0x00000004;
        private const uint CreateUnicodeEnvironment = 0x00000400;
        private const uint ExtendedStartupInfoPresent = 0x00080000;
        private const uint StartfUseStdHandles = 0x00000100;
        private const uint StartfUseShowWindow = 0x00000001;
        private const short SwHide = 0;
        private const uint JobObjectExtendedLimitInformationClass = 9;
        private const uint JobObjectBasicAccountingInformationClass = 1;
        private const uint JobObjectLimitKillOnJobClose = 0x00002000;
        private const uint ProcessQueryLimitedInformation = 0x1000;
        private const uint Synchronize = 0x00100000;
        private const uint TokenQuery = 0x0008;
        private const uint DuplicateSameAccess = 0x00000002;
        private const uint WaitObject0 = 0;
        private const uint WaitTimeout = 0x00000102;
        private const uint WaitFailed = 0xFFFFFFFF;
        private const uint Infinite = 0xFFFFFFFF;
        private const int HandleListAttribute = 0x00020002;
        private const int InvalidArgumentExit = 71;
        private const int JobSetupExit = 70;
        private const int OwnerExitedExit = 73;
        private const string ContainmentProof = "AI_RULE_JOB_CONTAINED_v1";
        private const string StopReceiptVariable = "AI_RULE_DSH_JOB_STOP_RECEIPT";
        private const string RunEpochVariable = "AI_RULE_DSH_JOB_RUN_EPOCH";
        private const string NodeExeName = "node.exe";
        private const string SecretEnvironmentPattern = "^(OPENAI_API_KEY|OPENCODE_API_KEY|DEEPSEEK_API_KEY|CODEX_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY|GEMINI_API_KEY)$";

        internal static int Run(string[] args)
        {
            if (args == null || args.Length < 2 || args.Length > 256 ||
                !Path.IsPathRooted(args[0]) || !Path.IsPathRooted(args[1]) ||
                !NodeExeName.Equals(Path.GetFileName(args[0]), StringComparison.OrdinalIgnoreCase)) return InvalidArgumentExit;
            string executable;
            string entry;
            try
            {
                executable = Path.GetFullPath(args[0]);
                entry = Path.GetFullPath(args[1]);
                if (!File.Exists(executable) || !File.Exists(entry) || !Environment.UserInteractive || !IsAllowedCaller())
                    return JobSetupExit;
            }
            catch { return JobSetupExit; }

            IntPtr job = IntPtr.Zero;
            IntPtr parent = IntPtr.Zero;
            IntPtr process = IntPtr.Zero;
            IntPtr thread = IntPtr.Zero;
            IntPtr environment = IntPtr.Zero;
            IntPtr attributes = IntPtr.Zero;
            IntPtr handleList = IntPtr.Zero;
            IntPtr[] duplicates = new IntPtr[3];
            bool attributesInitialized = false;
            bool childResumed = false;
            try
            {
                parent = OpenOwnerNodeParent();
                if (parent == IntPtr.Zero || WaitForSingleObject(parent, 0) != WaitTimeout) return JobSetupExit;
                job = CreateJobObjectW(IntPtr.Zero, null);
                if (job == IntPtr.Zero) return JobSetupExit;
                var limits = new JobObjectExtendedLimitInformation();
                limits.BasicLimitInformation.LimitFlags = JobObjectLimitKillOnJobClose;
                if (!SetInformationJobObject(job, JobObjectExtendedLimitInformationClass, ref limits,
                    (uint)Marshal.SizeOf(typeof(JobObjectExtendedLimitInformation)))) return JobSetupExit;

                IntPtr sourceInput = GetStdHandle(-10);
                IntPtr sourceOutput = GetStdHandle(-11);
                IntPtr sourceError = GetStdHandle(-12);
                duplicates[0] = DuplicateInheritable(sourceInput);
                duplicates[1] = DuplicateInheritable(sourceOutput);
                duplicates[2] = DuplicateInheritable(sourceError);
                if (duplicates.Any(handle => handle == IntPtr.Zero)) return JobSetupExit;

                UIntPtr attributeSize = UIntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref attributeSize);
                ulong attributeBytes = attributeSize.ToUInt64();
                if (attributeBytes == 0 || attributeBytes > 1024 * 1024) return JobSetupExit;
                attributes = Marshal.AllocHGlobal(checked((int)attributeBytes));
                if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref attributeSize)) return JobSetupExit;
                attributesInitialized = true;
                handleList = Marshal.AllocHGlobal(IntPtr.Size * duplicates.Length);
                for (int index = 0; index < duplicates.Length; index++) Marshal.WriteIntPtr(handleList, index * IntPtr.Size, duplicates[index]);
                if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(HandleListAttribute), handleList,
                    new IntPtr(IntPtr.Size * duplicates.Length), IntPtr.Zero, IntPtr.Zero)) return JobSetupExit;

                environment = BuildEnvironmentBlock();
                var startup = new StartupInfoEx();
                startup.StartupInfo.Cb = Marshal.SizeOf(typeof(StartupInfoEx));
                startup.StartupInfo.Flags = StartfUseStdHandles | StartfUseShowWindow;
                startup.StartupInfo.ShowWindow = SwHide;
                startup.StartupInfo.StdInput = duplicates[0];
                startup.StartupInfo.StdOutput = duplicates[1];
                startup.StartupInfo.StdError = duplicates[2];
                startup.AttributeList = attributes;
                var processInfo = new ProcessInformation();
                string commandLine = BuildCommandLine(executable, args.Skip(1).ToArray());
                if (commandLine.Length > 32760) return InvalidArgumentExit;
                bool created = CreateProcessW(executable, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, true,
                    CreateSuspended | CreateUnicodeEnvironment | ExtendedStartupInfoPresent, environment,
                    Environment.CurrentDirectory, ref startup, out processInfo);
                if (!created) return JobSetupExit;
                process = processInfo.Process;
                thread = processInfo.Thread;
                if (process == IntPtr.Zero || thread == IntPtr.Zero || !AssignProcessToJobObject(job, process))
                {
                    if (process != IntPtr.Zero) TerminateProcess(process, (uint)JobSetupExit);
                    return JobSetupExit;
                }
                if (WaitForSingleObject(parent, 0) != WaitTimeout)
                {
                    TerminateJobObject(job, (uint)OwnerExitedExit);
                    return OwnerExitedExit;
                }
                if (ResumeThread(thread) == WaitFailed)
                {
                    TerminateJobObject(job, (uint)JobSetupExit);
                    return JobSetupExit;
                }
                childResumed = true;
                Console.Error.WriteLine(ContainmentProof);
                Console.Error.Flush();

                IntPtr[] waits = { parent, process };
                uint result = WaitForMultipleObjects((uint)waits.Length, waits, false, Infinite);
                if (result == WaitObject0)
                {
                    TerminateJobObject(job, (uint)OwnerExitedExit);
                    WaitForSingleObject(process, 5000);
                    return OwnerExitedExit;
                }
                if (result != WaitObject0 + 1) return OwnerExitedExit;
                uint exitCode;
                if (!GetExitCodeProcess(process, out exitCode)) return OwnerExitedExit;
                return unchecked((int)exitCode);
            }
            catch
            {
                if (job != IntPtr.Zero && childResumed) TerminateJobObject(job, (uint)OwnerExitedExit);
                else if (process != IntPtr.Zero) TerminateProcess(process, (uint)JobSetupExit);
                return childResumed ? OwnerExitedExit : JobSetupExit;
            }
            finally
            {
                if (job != IntPtr.Zero)
                {
                    if (childResumed) RecordStoppedJob(job, Environment.GetEnvironmentVariable(StopReceiptVariable),
                        Environment.GetEnvironmentVariable(RunEpochVariable));
                    CloseHandle(job); // KILL_ON_JOB_CLOSE stops any surviving descendants.
                }
                if (process != IntPtr.Zero) CloseHandle(process);
                if (thread != IntPtr.Zero) CloseHandle(thread);
                if (parent != IntPtr.Zero) CloseHandle(parent);
                if (attributesInitialized)
                {
                    DeleteProcThreadAttributeList(attributes);
                }
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
                if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
                foreach (IntPtr handle in duplicates) if (handle != IntPtr.Zero) CloseHandle(handle);
            }
        }

        internal static void RecordStoppedJob(IntPtr job, string receipt, string epoch)
        {
            long runEpoch;
            if (String.IsNullOrEmpty(receipt) || !Int64.TryParse(epoch, out runEpoch) || runEpoch < 1) return;
            string temporary = null;
            try
            {
                if (!Path.IsPathRooted(receipt)) return;
                receipt = Path.GetFullPath(receipt);
                string file = Path.GetFileNameWithoutExtension(receipt);
                Guid taskId;
                if (!String.Equals(Path.GetExtension(receipt), ".txt", StringComparison.Ordinal) ||
                    !file.StartsWith("job-closed-", StringComparison.Ordinal) || !Guid.TryParseExact(file.Substring(11), "D", out taskId)) return;
                TerminateJobObject(job, (uint)OwnerExitedExit);
                uint size = (uint)Marshal.SizeOf(typeof(JobObjectBasicAccountingInformation));
                for (int attempt = 0; attempt < 100; attempt++)
                {
                    JobObjectBasicAccountingInformation info;
                    if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformationClass, out info, size, IntPtr.Zero)) return;
                    if (info.ActiveProcesses == 0)
                    {
                        temporary = receipt + "." + Guid.NewGuid().ToString("N") + ".tmp";
                        byte[] proof = Encoding.ASCII.GetBytes("AI_RULE_DSH_JOB_EMPTY_v1:" + runEpoch.ToString(System.Globalization.CultureInfo.InvariantCulture) + "\n");
                        using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                        {
                            stream.Write(proof, 0, proof.Length);
                            stream.Flush(true);
                        }
                        File.Move(temporary, receipt);
                        return;
                    }
                    System.Threading.Thread.Sleep(25);
                }
            }
            catch { /* Recovery remains blocked without durable proof. */ }
            finally { if (temporary != null) try { File.Delete(temporary); } catch {} }
        }

        private static bool IsAllowedCaller()
        {
            try
            {
                if (!Program.IsInstalledExe()) return false;
                using (var current = WindowsIdentity.GetCurrent())
                    if (current.User == null || current.IsSystem || current.User.Equals(WindowsPipe.ServiceSid) || WindowsPipe.HasAdmin(current)) return false;
                using (var pipe = WindowsPipe.ConnectAuthenticated(false, true).GetAwaiter().GetResult())
                using (var timeout = new System.Threading.CancellationTokenSource(Protocol.IoTimeoutMs))
                {
                    byte[] request = Protocol.Encode(new Dictionary<string, object> { { "op", "status" } });
                    try
                    {
                        WindowsPipe.WriteFrame(pipe, request, timeout.Token).GetAwaiter().GetResult();
                        byte[] reply = WindowsPipe.ReadFrame(pipe, Protocol.MaxReplyBytes, timeout.Token).GetAwaiter().GetResult();
                        try
                        {
                            var parsed = Protocol.Parse(reply);
                            Protocol.ValidateReply(parsed);
                            SendFinish(pipe, timeout.Token);
                            return true.Equals(Protocol.Get(parsed, "ok"));
                        }
                        finally { Array.Clear(reply, 0, reply.Length); }
                    }
                    finally { Array.Clear(request, 0, request.Length); }
                }
            }
            catch { return false; }
        }

        private static void SendFinish(System.IO.Pipes.PipeStream pipe, System.Threading.CancellationToken cancellation)
        {
            WindowsPipe.Write(pipe, new[] { Protocol.Finish }, cancellation).GetAwaiter().GetResult();
        }

        private static IntPtr OpenOwnerNodeParent()
        {
            uint parentId = ParentProcessId((uint)System.Diagnostics.Process.GetCurrentProcess().Id);
            if (parentId == 0 || parentId == (uint)System.Diagnostics.Process.GetCurrentProcess().Id) return IntPtr.Zero;
            IntPtr handle = OpenProcess(Synchronize | ProcessQueryLimitedInformation, false, parentId);
            if (handle == IntPtr.Zero) return IntPtr.Zero;
            try
            {
                var image = new StringBuilder(32768);
                int length = image.Capacity;
                if (!QueryFullProcessImageNameW(handle, 0, image, ref length) ||
                    !NodeExeName.Equals(Path.GetFileName(image.ToString()), StringComparison.OrdinalIgnoreCase))
                {
                    CloseHandle(handle);
                    return IntPtr.Zero;
                }
                IntPtr token;
                if (!OpenProcessToken(handle, TokenQuery, out token))
                {
                    CloseHandle(handle);
                    return IntPtr.Zero;
                }
                try
                {
                    using (var current = WindowsIdentity.GetCurrent())
                    {
                        SecurityIdentifier owner = TokenUserSid(token);
                        if (owner == null || current.User == null || !owner.Equals(current.User))
                        {
                            CloseHandle(handle);
                            return IntPtr.Zero;
                        }
                    }
                }
                finally { CloseHandle(token); }
                return handle;
            }
            catch
            {
                CloseHandle(handle);
                return IntPtr.Zero;
            }
        }

        private static uint ParentProcessId(uint processId)
        {
            IntPtr snapshot = CreateToolhelp32Snapshot(0x00000002, 0);
            if (snapshot == IntPtr.Zero || snapshot == new IntPtr(-1)) return 0;
            try
            {
                var entry = new ProcessEntry32 { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry32)) };
                if (!Process32FirstW(snapshot, ref entry)) return 0;
                do
                {
                    if (entry.ProcessId == processId) return entry.ParentProcessId;
                } while (Process32NextW(snapshot, ref entry));
                return 0;
            }
            finally { CloseHandle(snapshot); }
        }

        private static IntPtr DuplicateInheritable(IntPtr source)
        {
            if (source == IntPtr.Zero || source == new IntPtr(-1)) return IntPtr.Zero;
            IntPtr current = GetCurrentProcess();
            IntPtr duplicate;
            return DuplicateHandle(current, source, current, out duplicate, 0, true, DuplicateSameAccess) ? duplicate : IntPtr.Zero;
        }

        private static SecurityIdentifier TokenUserSid(IntPtr token)
        {
            int bytes = 0;
            GetTokenInformation(token, 1, IntPtr.Zero, 0, out bytes);
            if (bytes < IntPtr.Size || bytes > 1024 * 1024) return null;
            IntPtr buffer = Marshal.AllocHGlobal(bytes);
            try
            {
                if (!GetTokenInformation(token, 1, buffer, bytes, out bytes)) return null;
                IntPtr sid = Marshal.ReadIntPtr(buffer);
                return sid == IntPtr.Zero ? null : new SecurityIdentifier(sid);
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        private static IntPtr BuildEnvironmentBlock()
        {
            var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables())
            {
                string name = entry.Key as string;
                string value = entry.Value as string;
                if (name == null || value == null || String.Equals(name, StopReceiptVariable, StringComparison.OrdinalIgnoreCase)
                    || String.Equals(name, RunEpochVariable, StringComparison.OrdinalIgnoreCase) || System.Text.RegularExpressions.Regex.IsMatch(name, SecretEnvironmentPattern,
                    System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant)) continue;
                values[name] = value;
            }
            string block = string.Join("\0", values.Select(pair => pair.Key + "=" + pair.Value)) + "\0\0";
            return Marshal.StringToHGlobalUni(block);
        }

        private static string BuildCommandLine(string executable, string[] arguments)
        {
            return string.Join(" ", new[] { executable }.Concat(arguments).Select(QuoteArgument));
        }

        private static string QuoteArgument(string value)
        {
            if (value == null) throw new InvalidDataException();
            var result = new StringBuilder();
            result.Append('"');
            int slashes = 0;
            foreach (char character in value)
            {
                if (character == '\\') { slashes++; continue; }
                if (character == '"')
                {
                    result.Append('\\', slashes * 2 + 1);
                    result.Append('"');
                    slashes = 0;
                    continue;
                }
                result.Append('\\', slashes);
                slashes = 0;
                result.Append(character);
            }
            result.Append('\\', slashes * 2);
            result.Append('"');
            return result.ToString();
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfo
        {
            internal int Cb;
            internal string Reserved;
            internal string Desktop;
            internal string Title;
            internal uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
            internal short ShowWindow, Reserved2;
            internal IntPtr Reserved2Pointer;
            internal IntPtr StdInput, StdOutput, StdError;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct StartupInfoEx
        {
            internal StartupInfo StartupInfo;
            internal IntPtr AttributeList;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ProcessInformation { internal IntPtr Process, Thread; internal uint ProcessId, ThreadId; }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobObjectBasicLimitInformation
        {
            internal long PerProcessUserTimeLimit, PerJobUserTimeLimit;
            internal uint LimitFlags;
            internal UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
            internal uint ActiveProcessLimit;
            internal UIntPtr Affinity;
            internal uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobObjectBasicAccountingInformation
        {
            internal long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime;
            internal uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IoCounters { internal ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }

        [StructLayout(LayoutKind.Sequential)]
        private struct JobObjectExtendedLimitInformation
        {
            internal JobObjectBasicLimitInformation BasicLimitInformation;
            internal IoCounters IoInfo;
            internal UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry32
        {
            internal uint Size, Usage, ProcessId;
            internal UIntPtr DefaultHeapId;
            internal uint ModuleId, Threads, ParentProcessId;
            internal int PriorityBase;
            internal uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string ExeFile;
        }

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr job, uint infoClass, ref JobObjectExtendedLimitInformation info, uint length);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(IntPtr job, uint infoClass, out JobObjectBasicAccountingInformation info, uint length, IntPtr returnedLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetStdHandle(int standardHandle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr GetCurrentProcess();
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess,
            out IntPtr target, uint access, bool inherit, uint options);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref UIntPtr size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, IntPtr attribute,
            IntPtr value, IntPtr size, IntPtr previous, IntPtr returnedSize);
        [DllImport("kernel32.dll")]
        private static extern void DeleteProcThreadAttributeList(IntPtr attributes);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool CreateProcessW(string application, StringBuilder commandLine, IntPtr processAttributes,
            IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string currentDirectory,
            ref StartupInfoEx startupInfo, out ProcessInformation processInformation);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateProcess(IntPtr process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint access, bool inherit, uint processId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool QueryFullProcessImageNameW(IntPtr process, uint flags, StringBuilder image, ref int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr token, int informationClass, IntPtr information, int informationLength, out int returnLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint processId);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32FirstW(IntPtr snapshot, ref ProcessEntry32 entry);
        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        private static extern bool Process32NextW(IntPtr snapshot, ref ProcessEntry32 entry);
    }
}
