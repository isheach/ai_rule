// A deliberately narrow ConPTY client for the official agy interactive
// /usage command.  The caller supplies a verified agy.exe and a fresh empty
// current directory.  No terminal transcript or account text is emitted.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using Microsoft.Win32.SafeHandles;

internal static class AntigravityQuotaPty
{
    private const string Unreadable = "ANTIGRAVITY_QUOTA_UNREADABLE";
    private const string Timeout = "ANTIGRAVITY_QUOTA_TIMEOUT";
    private const string LoginRequired = "ANTIGRAVITY_QUOTA_LOGIN_REQUIRED";
    private const string LaunchFailed = "ANTIGRAVITY_QUOTA_LAUNCH_FAILED";
    private const int ScreenWidth = 160;
    private const int ScreenHeight = 65;
    private const int DeadlineMs = 40000;

    [StructLayout(LayoutKind.Sequential)] private struct COORD { public short X, Y; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO
    {
        public int cb;
        public string lpReserved, lpDesktop, lpTitle;
        public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2;
        public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] private struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
    [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out IntPtr read, out IntPtr write, IntPtr attributes, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern int CreatePseudoConsole(COORD size, IntPtr input, IntPtr output, uint flags, out IntPtr console);
    [DllImport("kernel32.dll")] private static extern void ClosePseudoConsole(IntPtr console);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string cwd, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int length);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll")] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    private sealed class ClientException : Exception
    {
        public readonly string Code;
        public readonly string Stage;
        public ClientException(string code, string stage = null) { Code = code; Stage = stage; }
    }
    private static string StageName(int state) { return state == 0 ? "prompt" : state == 1 ? "candidate" : "panel"; }
    private static void Require(bool condition) { if (!condition) throw new ClientException(LaunchFailed); }

    // Quoting follows the Windows command-line argv escaping convention.
    private static string Quote(string s)
    {
        var b = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in s)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { b.Append('\\', 2 * slashes + 1); b.Append(c); }
            else { b.Append('\\', slashes); b.Append(c); }
            slashes = 0;
        }
        b.Append('\\', 2 * slashes); b.Append('"');
        return b.ToString();
    }

    // Decode a deliberately small VT subset: ConPTY output is UTF-8 and
    // includes cursor positioning and clearing sequences. Unknown VT commands
    // are ignored; changed TUI layouts must fail closed in TryParsePanel.
    private sealed class Screen
    {
        private readonly char[,] cells = new char[ScreenHeight, ScreenWidth];
        private readonly object gate = new object();
        private readonly StringBuilder sequence = new StringBuilder();
        private int x, y, savedX, savedY, state;
        public Screen() { for (int r = 0; r < ScreenHeight; r++) ClearRow(r, 0, ScreenWidth); }
        private void ClearRow(int r, int start, int end) { for (int c = Math.Max(0, start); c < Math.Min(ScreenWidth, end); c++) cells[r, c] = ' '; }
        private static int Param(string[] a, int i, int fallback) { int n; return i < a.Length && int.TryParse(a[i], out n) && n != 0 ? n : fallback; }
        private void Csi(string s, char final)
        {
            string[] a = s.TrimStart('?', '>', '!').Split(';');
            int n = Param(a, 0, 1);
            if (final == 'H' || final == 'f') { y = Math.Max(0, Math.Min(ScreenHeight - 1, n - 1)); x = Math.Max(0, Math.Min(ScreenWidth - 1, Param(a, 1, 1) - 1)); }
            else if (final == 'G') x = Math.Max(0, Math.Min(ScreenWidth - 1, n - 1));
            else if (final == 'd') y = Math.Max(0, Math.Min(ScreenHeight - 1, n - 1));
            else if (final == 'A') y = Math.Max(0, y - n);
            else if (final == 'B') y = Math.Min(ScreenHeight - 1, y + n);
            else if (final == 'C') x = Math.Min(ScreenWidth - 1, x + n);
            else if (final == 'D') x = Math.Max(0, x - n);
            else if (final == 'J' && (s == "2" || s == "3")) { for (int r = 0; r < ScreenHeight; r++) ClearRow(r, 0, ScreenWidth); }
            else if (final == 'K') { int k; int.TryParse(s, out k); if (k == 2) ClearRow(y, 0, ScreenWidth); else if (k == 1) ClearRow(y, 0, x + 1); else ClearRow(y, x, ScreenWidth); }
            else if (final == 's') { savedX = x; savedY = y; }
            else if (final == 'u') { x = savedX; y = savedY; }
        }
        public void Feed(char[] chars, int length)
        {
            lock (gate)
            {
                for (int i = 0; i < length; i++)
                {
                    char c = chars[i];
                    if (state == 3) { if (c == '\a') state = 0; else if (c == '\x1b') state = 4; continue; }
                    if (state == 4) { state = c == '\\' ? 0 : 3; continue; }
                    if (state == 1)
                    {
                        if (c == '[') { state = 2; sequence.Length = 0; }
                        else if (c == ']') state = 3;
                        else { if (c == '7') { savedX = x; savedY = y; } else if (c == '8') { x = savedX; y = savedY; } state = 0; }
                        continue;
                    }
                    if (state == 2)
                    {
                        if (c >= 0x40 && c <= 0x7e) { Csi(sequence.ToString(), c); state = 0; }
                        else if (sequence.Length < 100) sequence.Append(c);
                        else state = 0;
                        continue;
                    }
                    if (c == '\x1b') { state = 1; continue; }
                    if (c == '\r') { x = 0; continue; }
                    if (c == '\n') { y = Math.Min(ScreenHeight - 1, y + 1); continue; }
                    if (c == '\b') { x = Math.Max(0, x - 1); continue; }
                    if (c < 32 || c == 127) continue;
                    cells[y, x] = c;
                    if (++x >= ScreenWidth) { x = 0; y = Math.Min(ScreenHeight - 1, y + 1); }
                }
            }
        }
        public string Snapshot()
        {
            lock (gate)
            {
                var b = new StringBuilder();
                for (int r = 0; r < ScreenHeight; r++) { for (int c = 0; c < ScreenWidth; c++) b.Append(cells[r, c]); b.Append('\n'); }
                return b.ToString();
            }
        }
    }

    private sealed class WindowSample { public decimal Remaining; public long? ResetsInSeconds; }
    private static string GroupOf(string row)
    {
        if (Regex.IsMatch(row, @"\bclaude\s+and\s+gpt\s+models\b", RegexOptions.IgnoreCase)) return "claude-gpt";
        if (Regex.IsMatch(row, @"\bgemini\s+flash\s+models\b", RegexOptions.IgnoreCase)) return "gemini-flash";
        if (Regex.IsMatch(row, @"\bgemini\s+pro\s+models\b", RegexOptions.IgnoreCase)) return "gemini-pro";
        if (Regex.IsMatch(row, @"\bgemini\s+models\b", RegexOptions.IgnoreCase)) return "gemini";
        return null;
    }
    private static string PeriodOf(string row)
    {
        if (Regex.IsMatch(row, @"\bweekly\s+limit\s+remaining\b", RegexOptions.IgnoreCase)) return "weekly";
        if (Regex.IsMatch(row, @"\b(?:five|5)[\s-]+hour\s+limit\s+remaining\b", RegexOptions.IgnoreCase)) return "five_hour";
        return null;
    }
    private static long? ResetSeconds(string row)
    {
        Match phrase = Regex.Match(row, @"\b(?:resets?|refresh(?:es)?)(?:\s+fully)?\s+in\s+(.+)", RegexOptions.IgnoreCase);
        if (!phrase.Success) return null;
        string suffix = phrase.Groups[1].Value;
        MatchCollection parts = Regex.Matches(suffix, @"(?<!\w)(\d+)\s*(days?|hours?|minutes?|mins?|seconds?|secs?|d|h|m|s)\b", RegexOptions.IgnoreCase);
        if (parts.Count == 0) return null;
        long total = 0;
        foreach (Match part in parts)
        {
            long n;
            if (!long.TryParse(part.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out n) || n > 1000) return null;
            string u = part.Groups[2].Value.ToLowerInvariant();
            total += n * (u[0] == 'd' ? 86400 : u[0] == 'h' ? 3600 : u[0] == 'm' ? 60 : 1);
        }
        return total <= 8L * 86400 ? (long?)total : null;
    }
    private static bool TryParsePanel(string screen, out string json)
    {
        json = null;
        if (!Regex.IsMatch(screen, @"\bmodels\s*[&+]?\s*quota\b", RegexOptions.IgnoreCase)) return false;
        string[] rows = screen.Split('\n');
        var groups = new Dictionary<string, Dictionary<string, WindowSample>>();
        string group = null;
        bool invalid = false;
        for (int i = 0; i < rows.Length; i++)
        {
            string found = GroupOf(rows[i]);
            if (found != null) { group = found; if (!groups.ContainsKey(group)) groups.Add(group, new Dictionary<string, WindowSample>()); }
            string period = PeriodOf(rows[i]);
            if (period == null) continue;
            if (group == null) { invalid = true; continue; }
            if (groups[group].ContainsKey(period)) { invalid = true; continue; }
            decimal value = -1;
            int count = 0;
            long? reset = null;
            for (int j = i; j < Math.Min(rows.Length, i + 4); j++)
            {
                if (j > i && (PeriodOf(rows[j]) != null || GroupOf(rows[j]) != null)) break;
                foreach (Match m in Regex.Matches(rows[j], @"(?<![\d.\-+])(\d{1,3}(?:\.\d{1,2})?)\s*%"))
                {
                    decimal parsed;
                    if (!decimal.TryParse(m.Groups[1].Value, NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out parsed) || parsed < 0 || parsed > 100) { invalid = true; continue; }
                    value = parsed; count++;
                }
                long? candidate = ResetSeconds(rows[j]);
                if (candidate.HasValue) reset = candidate;
            }
            if (count != 1) { invalid = true; continue; }
            groups[group].Add(period, new WindowSample { Remaining = value, ResetsInSeconds = reset });
        }
        if (invalid || groups.Count == 0) return false;
        var b = new StringBuilder("{\"samples\":[");
        bool firstGroup = true;
        foreach (string name in new[] { "gemini", "gemini-flash", "gemini-pro", "claude-gpt" })
        {
            Dictionary<string, WindowSample> windows;
            if (!groups.TryGetValue(name, out windows)) continue;
            if (windows.Count == 0) return false;
            if (!firstGroup) b.Append(','); firstGroup = false;
            b.Append("{\"group\":\"").Append(name).Append("\",\"windows\":{");
            bool firstWindow = true;
            foreach (string period in new[] { "five_hour", "weekly" })
            {
                WindowSample sample;
                if (!windows.TryGetValue(period, out sample)) continue;
                if (!firstWindow) b.Append(','); firstWindow = false;
                b.Append('\"').Append(period).Append("\":{\"remaining_percent\":").Append(sample.Remaining.ToString(CultureInfo.InvariantCulture));
                if (sample.ResetsInSeconds.HasValue) b.Append(",\"resets_in_seconds\":").Append(sample.ResetsInSeconds.Value.ToString(CultureInfo.InvariantCulture));
                b.Append('}');
            }
            b.Append("}}");
        }
        if (firstGroup) return false;
        b.Append("]}"); json = b.ToString(); return true;
    }

    private static string Run(string path)
    {
        string cwd = Path.GetFullPath(Environment.CurrentDirectory);
        if (!Path.IsPathRooted(path) || !File.Exists(path) || !String.Equals(Path.GetFileName(path), "agy.exe", StringComparison.OrdinalIgnoreCase))
            throw new ClientException(LaunchFailed);
        var dir = new DirectoryInfo(cwd);
        if (!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint) != 0 || dir.GetFileSystemInfos().Length != 0)
            throw new ClientException(LaunchFailed);

        IntPtr inRead = IntPtr.Zero, inWrite = IntPtr.Zero, outRead = IntPtr.Zero, outWrite = IntPtr.Zero;
        IntPtr console = IntPtr.Zero, attributeList = IntPtr.Zero, job = IntPtr.Zero;
        bool attributeInitialized = false;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
        FileStream reader = null, writer = null;
        Thread readThread = null;
        try
        {
            job = CreateJobObject(IntPtr.Zero, null); Require(job != IntPtr.Zero);
            var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            limits.BasicLimitInformation.LimitFlags = 0x00002000; // KILL_ON_JOB_CLOSE
            Require(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION))));
            Require(CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0));
            Require(CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0));
            Require(CreatePseudoConsole(new COORD { X = ScreenWidth, Y = ScreenHeight }, inRead, outWrite, 0, out console) == 0);
            IntPtr size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            attributeList = Marshal.AllocHGlobal(size);
            Require(InitializeProcThreadAttributeList(attributeList, 1, 0, ref size)); attributeInitialized = true;
            Require(UpdateProcThreadAttribute(attributeList, 0, (IntPtr)0x20016, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
            var si = new STARTUPINFOEX(); si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX)); si.lpAttributeList = attributeList;
            // --settings is an official, session-only override, never saved.
            // It trusts only the caller's newly created empty directory.
            string settings = "{\"trustedWorkspaces\":[\"" + cwd.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"]}";
            string command = Quote(path) + " --settings " + Quote(settings);
            Require(CreateProcessW(path, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, false, 0x00080004, IntPtr.Zero, cwd, ref si, out pi));
            if (!AssignProcessToJobObject(job, pi.hProcess)) { TerminateProcess(pi.hProcess, 1); throw new ClientException(LaunchFailed); }
            Require(ResumeThread(pi.hThread) != UInt32.MaxValue);
            CloseHandle(inRead); inRead = IntPtr.Zero; CloseHandle(outWrite); outWrite = IntPtr.Zero;
            reader = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read, 4096, false); outRead = IntPtr.Zero;
            writer = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write, 4096, false); inWrite = IntPtr.Zero;
            var screen = new Screen();
            readThread = new Thread(delegate()
            {
                try { var r = new StreamReader(reader, Encoding.UTF8); char[] buffer = new char[4096]; int n; while ((n = r.Read(buffer, 0, buffer.Length)) > 0) screen.Feed(buffer, n); }
                catch (IOException) { }
                catch (ObjectDisposedException) { }
            });
            readThread.IsBackground = true; readThread.Start();
            var clock = Stopwatch.StartNew();
            int state = 0; string lastJson = null; long stableSince = 0, submittedAt = 0;
            while (clock.ElapsedMilliseconds < DeadlineMs)
            {
                Thread.Sleep(100);
                if (WaitForSingleObject(pi.hProcess, 0) == 0) throw new ClientException(Unreadable, StageName(state));
                string view = screen.Snapshot();
                if (Regex.IsMatch(view, @"(?:sign\s+in\s+to|log\s+in\s+to|select\s+an?\s+authentication|authentication\s+required)", RegexOptions.IgnoreCase))
                    throw new ClientException(LoginRequired, StageName(state));
                if (state == 0 && Regex.IsMatch(view, @"for\s+shortcuts", RegexOptions.IgnoreCase) && !Regex.IsMatch(view, @"do\s+you\s+trust", RegexOptions.IgnoreCase))
                {
                    byte[] input = Encoding.UTF8.GetBytes("/usage"); writer.Write(input, 0, input.Length); writer.Flush(); state = 1;
                }
                else if (state == 1 && Regex.Matches(view, "/usage", RegexOptions.IgnoreCase).Count >= 2
                    && Regex.IsMatch(view, @"usage\s+view\s+model\s+quota\s+usage", RegexOptions.IgnoreCase)
                    && Regex.IsMatch(view, @"enter\s+select", RegexOptions.IgnoreCase))
                {
                    writer.WriteByte(13); writer.Flush(); state = 2; submittedAt = clock.ElapsedMilliseconds;
                }
                else if (state == 2)
                {
                    string parsed;
                    if (TryParsePanel(view, out parsed))
                    {
                        if (!String.Equals(parsed, lastJson, StringComparison.Ordinal)) { lastJson = parsed; stableSince = clock.ElapsedMilliseconds; }
                        else if (clock.ElapsedMilliseconds - stableSince >= 1500 && clock.ElapsedMilliseconds - submittedAt >= 3000) return parsed;
                    }
                    else { lastJson = null; stableSince = 0; }
                }
            }
            throw new ClientException(Timeout, StageName(state));
        }
        finally
        {
            // Closing a job kills only the process tree created by this helper.
            if (job != IntPtr.Zero) TerminateJobObject(job, 1);
            if (pi.hProcess != IntPtr.Zero) WaitForSingleObject(pi.hProcess, 1500);
            if (writer != null) writer.Dispose();
            if (console != IntPtr.Zero)
            {
                IntPtr closeConsole = console; console = IntPtr.Zero;
                var closer = new Thread(delegate() { ClosePseudoConsole(closeConsole); }); closer.IsBackground = true; closer.Start(); closer.Join(2000);
            }
            if (readThread != null) readThread.Join(1000);
            if (reader != null) reader.Dispose();
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (inRead != IntPtr.Zero) CloseHandle(inRead); if (inWrite != IntPtr.Zero) CloseHandle(inWrite);
            if (outRead != IntPtr.Zero) CloseHandle(outRead); if (outWrite != IntPtr.Zero) CloseHandle(outWrite);
            if (attributeList != IntPtr.Zero) { if (attributeInitialized) DeleteProcThreadAttributeList(attributeList); Marshal.FreeHGlobal(attributeList); }
            if (job != IntPtr.Zero) CloseHandle(job);
        }
    }

    private static int Main(string[] args)
    {
        try
        {
            if (args.Length != 1) throw new ClientException(LaunchFailed);
            Console.WriteLine(Run(args[0]));
            return 0;
        }
        catch (ClientException e) { Console.WriteLine("{\"code\":\"" + e.Code + "\"" + (e.Stage == null ? "" : ",\"stage\":\"" + e.Stage + "\"") + "}"); return 1; }
        catch (Exception) { Console.WriteLine("{\"code\":\"" + LaunchFailed + "\"}"); return 1; }
    }
}
