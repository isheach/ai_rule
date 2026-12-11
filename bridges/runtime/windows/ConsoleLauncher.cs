using System;
using System.IO;
using System.Linq;
using System.Security.Principal;
using System.Threading;
using System.Windows.Forms;

namespace AiRule.DshDesktop
{
    internal static class ConsoleLauncher
    {
        [STAThread]
        private static int Main(string[] args)
        {
            bool probe = Array.IndexOf(args, "--probe") >= 0;
            try
            {
                if (args.Length == 3 && args[0] == "--probe" && args[1] == "--verify-ui-assets") {
                    VerifyUiAssets(args[2]);
                    return 0;
                }
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                bool tray = false, preview = false, startRuntime = false;
                string config = null;
                for (int i = 0; i < args.Length; i++)
                {
                    string flag = args[i];
                    if (flag == "--probe") continue;
                    if (flag == "--tray") { tray = true; continue; }
                    if (flag == "--preview") { preview = true; continue; }
                    if (flag == "--start-runtime") { startRuntime = true; continue; }
                    if (flag == "--connect") {
                        using (var dialog = new OpenFileDialog { Title = "选择 DSH 运行时配置", Filter = "运行时配置 (*.json)|*.json" }) {
                            if (dialog.ShowDialog() != DialogResult.OK) return 0;
                            config = dialog.FileName;
                        }
                    } else {
                        if (flag == "--config" && ++i < args.Length) flag = args[i];
                        if (!Path.IsPathRooted(flag) || config != null) throw new ArgumentException("请选择本机运行时配置。");
                        config = Path.GetFullPath(flag);
                    }
                }
                if (preview && config != null) throw new ArgumentException("请选择预览或正式配置。");
                if (startRuntime && (preview || config == null)) throw new ArgumentException("启动本机服务需要明确的正式配置。");
                using (var endpoint = new PanelEndpoint(config, preview)) {
                    if (startRuntime) endpoint.RequestStart();
                    if (probe) {
                        endpoint.Probe();
                        Console.WriteLine("DSH console EXE HTTP ready");
                        return 0;
                    }
                    string sid = WindowsIdentity.GetCurrent().User.Value;
                    string name = @"Local\AiRule.DshConsole." + sid + "." + endpoint.Key;
                    bool first;
                    using (var activate = new EventWaitHandle(false, EventResetMode.AutoReset, name + ".open"))
                    using (var mutex = new Mutex(true, name, out first)) {
                        if (!first) { if (!tray) activate.Set(); return 0; }
                        try {
                            WebViewDependencies.Register();
                            RunWindow(endpoint, activate, tray);
                        } finally { mutex.ReleaseMutex(); }
                    }
                }
                return 0;
            } catch (Exception error) {
                if (probe) Console.Error.WriteLine(error.Message);
                else MessageBox.Show(error.Message, "DSH 运行控制台", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }

        private static void VerifyUiAssets(string directory)
        {
            if (!Path.IsPathRooted(directory)) throw new ArgumentException("Use an absolute UI source directory.");
            foreach (string name in new[] { "index.html", "styles.css", "connection.js", "app.js" }) {
                string file = Path.Combine(directory, name);
                if (!WebViewDependencies.Bytes("ui." + name).SequenceEqual(File.ReadAllBytes(file)))
                    throw new InvalidDataException("Windows tray UI asset differs: " + name);
            }
        }

        [System.Runtime.CompilerServices.MethodImpl(System.Runtime.CompilerServices.MethodImplOptions.NoInlining)]
        private static void RunWindow(PanelEndpoint endpoint, EventWaitHandle activate, bool tray)
        {
            using (var form = new TrayWindow(endpoint, activate, tray)) Application.Run(form);
        }
    }
}
