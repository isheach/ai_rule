using System;
using System.IO;
using System.Reflection;
using System.Security.Cryptography;

namespace AiRule.DshDesktop
{
    internal static class WebViewDependencies
    {
        internal static string DataRoot { get { return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AiRuleDshConsole"); } }
        internal static void Register() {
            AppDomain.CurrentDomain.AssemblyResolve += (sender, args) => {
                string name = new AssemblyName(args.Name).Name;
                if (name != "Microsoft.Web.WebView2.Core" && name != "Microsoft.Web.WebView2.WinForms") return null;
                return Assembly.Load(Bytes(name + ".dll"));
            };
        }
        internal static byte[] Bytes(string name) {
            using (var resource = typeof(WebViewDependencies).Assembly.GetManifestResourceStream(name)) {
                if (resource == null) throw new FileNotFoundException("控制台组件不完整。", name);
                using (var buffer = new MemoryStream()) { resource.CopyTo(buffer); return buffer.ToArray(); }
            }
        }
        private static string Digest(byte[] bytes) {
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
        }
        internal static string LoaderDirectory() {
            string arch = Environment.Is64BitProcess ? (String.Equals(Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE"), "ARM64", StringComparison.OrdinalIgnoreCase) ? "arm64" : "x64") : "x86";
            byte[] payload = Bytes("loader." + arch);
            string hash = Digest(payload);
            string dir = Path.Combine(DataRoot, "loader", hash);
            Directory.CreateDirectory(dir);
            string file = Path.Combine(dir, "WebView2Loader.dll");
            if (!File.Exists(file)) {
                string temp = Path.Combine(dir, Guid.NewGuid().ToString("N") + ".tmp");
                try {
                    using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) stream.Write(payload, 0, payload.Length);
                    try { File.Move(temp, file); } catch (IOException) { if (!File.Exists(file)) throw; }
                } finally { if (File.Exists(temp)) File.Delete(temp); }
            }
            if (Digest(File.ReadAllBytes(file)) != hash) throw new InvalidDataException("面板浏览器组件校验失败。");
            return dir;
        }
    }
}
