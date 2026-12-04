using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;

internal static class PanelWindowProbe
{
    [StructLayout(LayoutKind.Sequential)] private struct Rect { internal int Left, Top, Right, Bottom; }
    private delegate bool Visit(IntPtr handle, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit visit, IntPtr state);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr handle, out int process);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr handle, StringBuilder title, int capacity);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr handle);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr handle, out Rect rect);
    [DllImport("user32.dll")] private static extern IntPtr MonitorFromRect(ref Rect rect, uint fallback);
    [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr handle, IntPtr after, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr handle, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError=true)] private static extern bool PostThreadMessage(uint thread, uint message, IntPtr wParam, IntPtr lParam);
    public static int Main(string[] args) {
        int target = Int32.Parse(args[0]);
        var rows = new List<string>();
        EnumWindows(delegate(IntPtr window, IntPtr ignored) {
            int owner; uint thread = GetWindowThreadProcessId(window, out owner);
            if (owner != target) return true;
            var title = new StringBuilder(128); GetWindowText(window, title, title.Capacity);
            if (!title.ToString().StartsWith("DSH 运行控制台", StringComparison.Ordinal)) return true;
            string row = window.ToInt64() + "," + (IsWindowVisible(window) ? 1 : 0) + "," + (title.ToString() == "DSH 运行控制台" ? 1 : 0);
            if (args.Length == 2 && args[1] == "geometry") {
                Rect r; if (!GetWindowRect(window, out r)) return true;
                var titleBar = r; titleBar.Bottom = Math.Min(r.Bottom, r.Top + 32);
                bool onMonitor = !IsIconic(window) && MonitorFromRect(ref titleBar, 0) != IntPtr.Zero;
                row += "," + (onMonitor ? 1 : 0) + "," + r.Left + "," + r.Top + "," + r.Right + "," + r.Bottom;
            }
            rows.Add(row);
            if (args.Length == 2 && args[1] == "fixture-offscreen")
                SetWindowPos(window, IntPtr.Zero, -32000, -32000, 0, 0, 0x0015);
            if (args.Length == 2 && args[1] == "close") PostMessage(window, 0x0112, (IntPtr)0xf060, IntPtr.Zero);
            if (args.Length == 2 && args[1] == "quit-hidden" && !IsWindowVisible(window))
                PostThreadMessage(thread, 0x0012, IntPtr.Zero, IntPtr.Zero);
            if (args.Length == 2 && args[1] == "minimize") PostMessage(window, 0x0112, (IntPtr)0xf020, IntPtr.Zero);
            return true;
        }, IntPtr.Zero);
        Console.WriteLine(String.Join(";", rows.ToArray()));
        return 0;
    }
}
