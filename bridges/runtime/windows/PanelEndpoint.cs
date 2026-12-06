using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AiRule.DshDesktop
{
    internal sealed class RuntimeRecoveryRequired : IOException
    {
        public RuntimeRecoveryRequired() : base("正等待找回原服务的连接文件和状态。") {}
    }

    // Ticket renewal is attach-only. An explicit shortcut invocation may request a demand start.
    // The one process the panel owns long term is its isolated preview fixture.
    internal sealed class PanelEndpoint : IDisposable
    {
        private readonly string config, entry, node;
        private Process preview;
        private readonly object gate = new object();
        private bool disposed;
        public Uri Origin { get; private set; }
        public string Key { get { return config == null ? "preview" : "port-" + Origin.Port; } }

        private static Dictionary<string, object> ReadConfig(string file) {
            return new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(File.ReadAllText(file, Encoding.UTF8));
        }

        public PanelEndpoint(string requestedConfig, bool forcePreview)
        {
            string location = AppDomain.CurrentDomain.BaseDirectory;
            entry = Path.GetFullPath(Path.Combine(location, "..", "bridges", "runtime", "desktop-console.mjs"));
            if (!File.Exists(entry)) {
                var version = new DirectoryInfo(location);
                if (version.Parent == null || version.Parent.Name != "desktop" || version.Parent.Parent == null)
                    throw new InvalidOperationException("请从桌面 DSH 框架控制台入口打开。");
                string root = version.Parent.Parent.FullName;
                var formal = ReadConfig(Path.Combine(root, "formal-entry.json"));
                string release = Path.GetFullPath((string)formal["release"]);
                if (!String.Equals(Path.GetDirectoryName(release), Path.Combine(root, "releases"), StringComparison.OrdinalIgnoreCase) ||
                    !Regex.IsMatch(Path.GetFileName(release), "^release-[a-z0-9-]+$")) throw new InvalidDataException("正式控制台入口无效。");
                string registered = Path.Combine(root, "config", "dsh-runtime.local.json");
                if (!String.Equals(Path.GetFullPath((string)formal["runtime_config"]), registered, StringComparison.OrdinalIgnoreCase) ||
                    (requestedConfig != null && !String.Equals(requestedConfig, registered, StringComparison.OrdinalIgnoreCase)))
                    throw new InvalidDataException("正式配置与已注册入口不一致。");
                if (!forcePreview) requestedConfig = registered;
                entry = Path.Combine(release, "bridges", "runtime", "desktop-console.mjs");
            }
            if (!File.Exists(entry)) throw new FileNotFoundException("找不到面板连接程序。");
            config = requestedConfig;
            if (config != null) {
                object value;
                int port = ReadConfig(config).TryGetValue("port", out value) && value is int ? (int)value : 47831;
                if (port < 1024 || port > 65535) throw new InvalidDataException("本机控制台端口无效。");
                Origin = new Uri("http://127.0.0.1:" + port);
            }
            string standard = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            node = File.Exists(standard) ? standard : (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator)
                .Select(v => v.Trim().Trim('"')).Where(Path.IsPathRooted).Select(v => Path.Combine(v, "node.exe")).FirstOrDefault(File.Exists);
            if (node == null) throw new FileNotFoundException("控制台需要本机的 Node.js。");
        }

        private static string Quote(string path) {
            if (path.IndexOf('"') >= 0) throw new InvalidDataException("文件路径无效。");
            return "\"" + path + "\"";
        }
        private Process StartHelper(string script, string arguments)
        {
            var info = new ProcessStartInfo(node, Quote(script) + arguments) {
                WorkingDirectory = Path.GetDirectoryName(entry), UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8
            };
            var child = Process.Start(info);
            child.ErrorDataReceived += (sender, data) => { };
            child.BeginErrorReadLine();
            return child;
        }

        public void RequestStart()
        {
            var child = StartHelper(Path.Combine(Path.GetDirectoryName(entry), "cli.mjs"), " start --config " + Quote(config));
            try {
                child.OutputDataReceived += (sender, data) => { };
                child.BeginOutputReadLine();
                child.WaitForExit(9500);
            } finally { Release(child); }
        }

        // Called off the UI thread; requests for the same window are serialized by the host.
        public string ReadTicket()
        {
            Process child;
            bool reuse;
            lock (gate) {
                if (disposed) throw new ObjectDisposedException("PanelEndpoint");
                reuse = config == null && preview != null && !preview.HasExited;
                child = reuse ? preview : StartHelper(entry, config == null ? "" : " --config " + Quote(config));
                if (config == null) preview = child;
            }
            try {
                if (reuse) { child.StandardInput.WriteLine("ticket"); child.StandardInput.Flush(); }
                var read = child.StandardOutput.ReadLineAsync();
                if (!read.Wait(10500)) throw new TimeoutException();
                if (config != null && read.Result == "recovery-required") throw new RuntimeRecoveryRequired();
                Uri url;
                if (!Uri.TryCreate(read.Result, UriKind.Absolute, out url) || url.Scheme != "http" ||
                    url.Host != (config == null ? "127.0.0.2" : "127.0.0.1") ||
                    (Origin != null && url.Port != Origin.Port) || url.AbsolutePath != "/" ||
                    url.UserInfo != "" || url.Query != "" || !Regex.IsMatch(url.Fragment, "^#ticket=[A-Za-z0-9_-]{43}$"))
                    throw new InvalidDataException("等待已配置的本地服务。");
                if (Origin == null) Origin = new Uri(url.GetLeftPart(UriPartial.Authority));
                return url.Fragment.Substring(8);
            } finally { if (config != null) Release(child); }
        }

        private static void Release(Process child) {
            if (child == null) return;
            try { child.StandardInput.Close(); if (!child.WaitForExit(1200)) child.Kill(); }
            catch (InvalidOperationException) {} catch (IOException) {}
            finally { child.Dispose(); }
        }
        public void Probe() {
            ReadTicket();
            var request = (HttpWebRequest)WebRequest.Create(Origin);
            request.Proxy = null; request.Timeout = 4000; request.AllowAutoRedirect = false;
            using (var response = (HttpWebResponse)request.GetResponse())
                if (response.StatusCode != HttpStatusCode.OK || !response.ContentType.StartsWith("text/html"))
                    throw new InvalidDataException("控制台尚未就绪。");
        }
        public void Dispose() {
            Process owned;
            lock (gate) { disposed = true; owned = preview; preview = null; }
            Release(owned);
        }
    }
}
