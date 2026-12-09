using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace AiRule.DshDesktop
{
    internal sealed class TrayWindow : Form
    {
        private const string Title = "DSH 运行控制台";
        private const int EnvironmentTimeout = 15000;
        private const int NavigationTimeout = 20000;
        private const int DataGrace = 22000;
        private const int ProbeGrace = 4000;
        private const int MaxRecoveryProfiles = 3;
        private readonly PanelEndpoint endpoint;
        private readonly NotifyIcon tray;
        private readonly ContextMenuStrip menu = new ContextMenuStrip();
        private readonly Label notice = new Label { Dock = DockStyle.Fill, TextAlign = ContentAlignment.MiddleCenter, Text = "正在连接本地控制台…" };
        private readonly System.Windows.Forms.Timer browserRetry = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer recoveryCheck = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer probeCheck = new System.Windows.Forms.Timer();
        private readonly System.Windows.Forms.Timer navigationCheck = new System.Windows.Forms.Timer();
        private readonly RegisteredWaitHandle activation;
        private readonly Icon panelIcon;
        private bool exiting, initializing, ticketBusy, released, suppressFirstShow;
        private bool pageReady, recoveryActive, probeAnswered;
        private static bool loaderConfigured;
        private int browserDelay = 1000, panelAttempt, profileGeneration, dataSerial, recoveryData, recoveryPhase;
        private long recoveryDeadline;
        private WebView2 view;
        private string previewTicket, profileFolder;
        private FormWindowState previousSize = FormWindowState.Normal;
        private Rectangle lastNormalBounds;
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr handle);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr handle);
        [DllImport("user32.dll")] private static extern bool ShowWindow(IntPtr handle, int command);
        [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr handle);

        private static Icon MakeIcon() {
            using (var bitmap = new Bitmap(32, 32))
            using (var g = Graphics.FromImage(bitmap))
            using (var pen = new Pen(Color.White, 3.8f)) {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                using (var fill = new SolidBrush(Color.FromArgb(39, 82, 169))) g.FillEllipse(fill, 1, 1, 30, 30);
                using (var lines = new GraphicsPath()) {
                    lines.AddLine(10, 9, 10, 23); lines.AddLine(10, 23, 15, 23);
                    lines.AddBezier(15, 23, 25, 23, 25, 9, 15, 9); lines.CloseFigure(); g.DrawPath(pen, lines);
                }
                IntPtr icon = bitmap.GetHicon();
                try { using (var borrowed = Icon.FromHandle(icon)) return (Icon)borrowed.Clone(); }
                finally { DestroyIcon(icon); }
            }
        }

        internal TrayWindow(PanelEndpoint endpoint, EventWaitHandle open, bool startInTray) {
            this.endpoint = endpoint;
            AccessibleName = Title;
            AccessibleDescription = "正在连接";
            Text = Title + " · " + AccessibleDescription;
            panelIcon = MakeIcon(); Icon = panelIcon;
            AutoScaleMode = AutoScaleMode.Dpi;
            StartPosition = FormStartPosition.CenterScreen;
            var area = Screen.PrimaryScreen.WorkingArea;
            MinimumSize = new Size(Math.Min(620, area.Width), Math.Min(420, area.Height));
            Size = DefaultSizeFor(area);
            Controls.Add(notice);
            menu.Items.Add("打开控制台", null, (s, e) => RestorePanel());
            menu.Items.Add("重新连接", null, (s, e) => Reconnect());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出面板", null, (s, e) => { exiting = true; Close(); });
            tray = new NotifyIcon { Icon = panelIcon, Text = Title, ContextMenuStrip = menu, Visible = true };
            tray.MouseClick += (s, e) => { if (e.Button == MouseButtons.Left) RestorePanel(); };
            browserRetry.Tick += (s, e) => { browserRetry.Stop(); EnsurePanel(); };
            recoveryCheck.Tick += (s, e) => { recoveryCheck.Stop(); CheckRecovery(); };
            probeCheck.Tick += (s, e) => { probeCheck.Stop(); ProbeExpired(); };
            navigationCheck.Tick += (s, e) => { navigationCheck.Stop(); if (!released) RetryBrowser(true); };
            profileFolder = Path.Combine(WebViewDependencies.DataRoot, "profiles", endpoint.Key);
            suppressFirstShow = startInTray;
            // Create the message sink before accepting activations from a second invocation.
            var handle = Handle;
            activation = ThreadPool.RegisterWaitForSingleObject(open, (state, timedOut) => OnUi(RestorePanel), null, Timeout.Infinite, false);
            OnUi(EnsurePanel);
            SystemEvents.PowerModeChanged += PowerChanged;
            SystemEvents.DisplaySettingsChanged += DisplayChanged;
        }
        protected override void SetVisibleCore(bool value) {
            if (value && suppressFirstShow) { suppressFirstShow = false; value = false; }
            base.SetVisibleCore(value);
        }
        private void OnUi(Action action) {
            if (released || IsDisposed || !IsHandleCreated) return;
            try { BeginInvoke(new MethodInvoker(() => { if (!released && !IsDisposed) action(); })); }
            catch (InvalidOperationException) {}
        }
        private void PowerChanged(object sender, PowerModeChangedEventArgs e) {
            if (e.Mode == PowerModes.Resume) OnUi(Reconnect);
        }
        private static Size DefaultSizeFor(Rectangle area) {
            return new Size(Math.Min(1120, area.Width), Math.Min(850, area.Height));
        }
        private static bool CanReachTitleBar(Rectangle bounds) {
            if (bounds.Width <= 0 || bounds.Height <= 0) return false;
            var caption = new Rectangle(bounds.Location, new Size(bounds.Width, Math.Min(bounds.Height, SystemInformation.CaptionHeight)));
            foreach (var screen in Screen.AllScreens) {
                var visible = Rectangle.Intersect(caption, screen.WorkingArea);
                if (visible.Width >= Math.Min(96, caption.Width) && visible.Height >= Math.Min(10, caption.Height)) return true;
            }
            return false;
        }
        private void RememberNormalBounds() {
            if (tray != null && Visible && WindowState == FormWindowState.Normal && CanReachTitleBar(Bounds))
                lastNormalBounds = Bounds;
        }
        private void EnsureOnScreen() {
            if (!Visible || WindowState == FormWindowState.Minimized) return;
            if (!CanReachTitleBar(Bounds)) {
                bool maximized = WindowState == FormWindowState.Maximized;
                var target = lastNormalBounds;
                if (!CanReachTitleBar(target)) {
                    var area = Screen.FromPoint(Cursor.Position).WorkingArea;
                    var size = target.IsEmpty ? DefaultSizeFor(area) :
                        new Size(Math.Min(target.Width, area.Width), Math.Min(target.Height, area.Height));
                    target = new Rectangle(area.Left + (area.Width - size.Width) / 2,
                        area.Top + (area.Height - size.Height) / 2, size.Width, size.Height);
                }
                WindowState = FormWindowState.Normal;
                Bounds = target;
                if (maximized) WindowState = FormWindowState.Maximized;
            }
            RememberNormalBounds();
        }
        private void DisplayChanged(object sender, EventArgs args) { OnUi(EnsureOnScreen); }
        protected override void OnShown(EventArgs args) { base.OnShown(args); EnsureOnScreen(); }
        protected override void OnMove(EventArgs args) { base.OnMove(args); RememberNormalBounds(); }
        protected override void OnResize(EventArgs args) {
            base.OnResize(args);
            if (WindowState == FormWindowState.Minimized && tray != null) Hide();
            else if (WindowState != FormWindowState.Minimized) { previousSize = WindowState; RememberNormalBounds(); }
        }
        protected override void WndProc(ref Message message) {
            const int closeWindow = 0x0010, systemCommand = 0x0112, minimize = 0xf020;
            bool minimizeToTray = message.Msg == systemCommand && (message.WParam.ToInt64() & 0xfff0) == minimize;
            // Hide before Windows moves a minimized window to its off-screen parking position.
            if ((message.Msg == closeWindow || minimizeToTray) && !exiting && tray != null) { Hide(); return; }
            base.WndProc(ref message);
        }
        protected override void OnFormClosing(FormClosingEventArgs args) {
            if (!exiting && args.CloseReason == CloseReason.UserClosing) { args.Cancel = true; Hide(); }
            base.OnFormClosing(args);
        }
        private void RestorePanel() {
            if (WindowState == FormWindowState.Minimized) WindowState = previousSize;
            Show();
            if (!IsWindowVisible(Handle)) ShowWindow(Handle, WindowState == FormWindowState.Maximized ? 3 : 5);
            EnsureOnScreen();
            Activate(); SetForegroundWindow(Handle); Reconnect();
        }
        private void Reconnect() {
            if (released) return;
            if (view != null && view.CoreWebView2 != null) {
                try { view.CoreWebView2.PostWebMessageAsString("reconnect"); }
                catch (InvalidOperationException) { RetryBrowser(true); return; }
                BeginRecovery();
            } else EnsurePanel();
        }

        private bool IsOrigin(string source) {
            Uri address;
            return endpoint.Origin != null && Uri.TryCreate(source, UriKind.Absolute, out address) && address.Scheme == Uri.UriSchemeHttp &&
                address.Host == endpoint.Origin.Host && address.Port == endpoint.Origin.Port && address.UserInfo.Length == 0;
        }
        private bool IsPage(string source) {
            return IsOrigin(source) && new Uri(source).AbsolutePath == "/";
        }
        private static long NowMs() { return DateTime.UtcNow.Ticks / TimeSpan.TicksPerMillisecond; }
        private bool IsCurrent(int attempt) { return !released && !IsDisposed && attempt == panelAttempt; }
        private static async Task<T> WithTimeout<T>(Task<T> task, int milliseconds) {
            if (await Task.WhenAny(task, Task.Delay(milliseconds)) != task) throw new TimeoutException();
            return await task;
        }
        private static async Task WithTimeout(Task task, int milliseconds) {
            if (await Task.WhenAny(task, Task.Delay(milliseconds)) != task) throw new TimeoutException();
            await task;
        }
        private static void Post(CoreWebView2 core, string text) {
            try { core.PostWebMessageAsString(text); } catch (InvalidOperationException) {}
        }
        private async void EnsurePanel() {
            if (released || initializing || view != null) return;
            initializing = true; browserRetry.Stop();
            int attempt = ++panelAttempt;
            WebView2 created = null;
            try {
                if (endpoint.Origin == null) previewTicket = await WithTimeout(Task.Run(() => endpoint.ReadTicket()), EnvironmentTimeout);
                if (!IsCurrent(attempt)) return;
                if (!loaderConfigured) {
                    CoreWebView2Environment.SetLoaderDllFolderPath(WebViewDependencies.LoaderDirectory());
                    loaderConfigured = true;
                }
                string folder = profileFolder ?? Path.Combine(WebViewDependencies.DataRoot, "profiles", endpoint.Key);
                var options = new CoreWebView2EnvironmentOptions();
                // A shared user data folder shares its browser process. Recovery
                // uses a fresh folder so a wedged browser process is not reused.
                if (profileGeneration > 0) options.ExclusiveUserDataFolderAccess = true;
                var env = await WithTimeout(CoreWebView2Environment.CreateAsync(null, folder, options), EnvironmentTimeout);
                if (!IsCurrent(attempt)) return;
                created = new WebView2 { Dock = DockStyle.Fill };
                view = created;
                Controls.Add(created);
                var handle = created.Handle;
                await WithTimeout(created.EnsureCoreWebView2Async(env), EnvironmentTimeout);
                if (!IsCurrent(attempt) || view != created) {
                    if (view == created) view = null;
                    try { Controls.Remove(created); } catch (InvalidOperationException) {}
                    created.Dispose();
                    return;
                }
                var core = created.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreHostObjectsAllowed = false;
                core.Settings.IsPasswordAutosaveEnabled = false;
                core.Settings.IsGeneralAutofillEnabled = false;
                core.NavigationStarting += (s, e) => {
                    if (released || view == null || core != view.CoreWebView2) { e.Cancel = true; return; }
                    if (!IsPage(e.Uri)) { e.Cancel = true; return; }
                    pageReady = false;
                };
                core.FrameNavigationStarting += (s, e) => { e.Cancel = true; };
                core.NewWindowRequested += (s, e) => {
                    if (released || view == null || core != view.CoreWebView2) return;
                    e.Handled = true; RestorePanel();
                };
                core.PermissionRequested += (s, e) => { e.State = CoreWebView2PermissionState.Deny; };
                core.DownloadStarting += (s, e) => { e.Cancel = true; };
                core.WebMessageReceived += OnMessage;
                core.AddWebResourceRequestedFilter(endpoint.Origin.GetLeftPart(UriPartial.Authority) + "/*", CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += ServePanel;
                core.NavigationCompleted += (s, e) => {
                    if (released || view == null || core != view.CoreWebView2 || attempt != panelAttempt) return;
                    navigationCheck.Stop();
                    if (e.IsSuccess) {
                        pageReady = true; notice.Visible = false; view.BringToFront();
                        if (recoveryActive) ArmRecovery(DataGrace);
                    } else {
                        int context = attempt;
                        OnUi(() => {
                            if (view != null && core == view.CoreWebView2 && context == panelAttempt) RetryBrowser(false);
                        });
                    }
                };
                core.ProcessFailed += (s, e) => {
                    if (released || view == null || core != view.CoreWebView2) return;
                    if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                        e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) {
                        int context = attempt;
                        OnUi(() => {
                            if (view != null && core == view.CoreWebView2 && context == panelAttempt) RetryBrowser(false);
                        });
                    }
                };
                core.Navigate(new Uri(endpoint.Origin, "/?desktop=1").AbsoluteUri);
                navigationCheck.Interval = NavigationTimeout;
                navigationCheck.Start();
            } catch (Exception error) {
                if (IsCurrent(attempt)) {
                    if (created != null) {
                        if (view == created) view = null;
                        try { Controls.Remove(created); } catch (InvalidOperationException) {}
                        created.Dispose();
                    }
                    // A timed-out environment or initialization may have left a
                    // wedged browser process attached to this profile. Rotate
                    // within the bounded recovery slots once one is in use.
                    RetryBrowser(error is TimeoutException || profileGeneration > 0);
                }
            } finally { initializing = false; }
        }
        private void RetryBrowser(bool freshProfile = false) {
            if (released) return;
            EndRecovery(); navigationCheck.Stop(); panelAttempt++;
            if (freshProfile) {
                // Recovery slots are bounded. Alternating keeps a failed
                // environment from being reused immediately, without creating
                // an unbounded set of user data folders during an outage.
                profileGeneration = profileGeneration % MaxRecoveryProfiles + 1;
                profileFolder = Path.Combine(WebViewDependencies.DataRoot, "profiles", endpoint.Key + "-r" + profileGeneration.ToString());
            }
            var old = view; view = null; pageReady = false;
            if (old != null) { try { Controls.Remove(old); } catch (InvalidOperationException) {} old.Dispose(); }
            notice.Text = "正在恢复控制台窗口…"; notice.Visible = true; notice.BringToFront();
            UpdateStatus("disconnected");
            browserRetry.Interval = browserDelay; browserDelay = Math.Min(30000, browserDelay * 2); browserRetry.Start();
        }
        private void BeginRecovery() {
            if (released || exiting || !pageReady || recoveryActive || !Visible || view == null || view.CoreWebView2 == null) return;
            recoveryActive = true; recoveryData = dataSerial; recoveryPhase = 0; probeAnswered = false;
            recoveryDeadline = NowMs() + DataGrace;
            try { view.CoreWebView2.PostWebMessageAsString("probe"); }
            catch (InvalidOperationException) { RetryBrowser(true); return; }
            probeCheck.Interval = ProbeGrace;
            probeCheck.Start();
            ArmRecovery(DataGrace);
        }
        private void ArmRecovery(int milliseconds) {
            if (!recoveryActive) return;
            long remaining = recoveryDeadline - NowMs();
            if (remaining < 1) remaining = 1;
            int wait = (int)Math.Min((long)Math.Max(500, milliseconds), remaining);
            recoveryCheck.Stop();
            recoveryCheck.Interval = Math.Max(1, wait);
            recoveryCheck.Start();
        }
        private void ProbeExpired() {
            if (!recoveryActive || released || !pageReady) return;
            if (dataSerial != recoveryData) { EndRecovery(); return; }
            if (!probeAnswered) RetryBrowser(true);
        }
        private void CheckRecovery() {
            if (!recoveryActive || released) return;
            if (dataSerial != recoveryData) { EndRecovery(); return; }
            long now = NowMs();
            // Every phase has one absolute deadline. Neither pageReady nor a
            // retry hint may move it later; the retry message is only a signal.
            if (now < recoveryDeadline) {
                ArmRecovery((int)(recoveryDeadline - now));
                return;
            }
            if (view == null || view.CoreWebView2 == null || !pageReady || !probeAnswered) {
                RetryBrowser(true); return;
            }
            if (recoveryPhase == 0) {
                recoveryPhase = 1;
                recoveryDeadline = now + DataGrace;
                try { view.CoreWebView2.Reload(); }
                catch (InvalidOperationException) { RetryBrowser(true); return; }
                navigationCheck.Interval = NavigationTimeout;
                navigationCheck.Start();
                ArmRecovery(DataGrace);
            } else RetryBrowser(true);
        }
        private void EndRecovery() {
            recoveryActive = false; probeAnswered = false; recoveryPhase = 0; recoveryDeadline = 0;
            recoveryCheck.Stop(); probeCheck.Stop(); navigationCheck.Stop();
        }

        // Only static interface assets are served here. Session/command/event requests go straight to the existing daemon.
        private void ServePanel(object sender, CoreWebView2WebResourceRequestedEventArgs args) {
            string url = args.Request.Uri;
            if (!IsOrigin(url) || args.Request.Method != "GET") return;
            string route = new Uri(url).AbsolutePath, asset, type;
            switch (route) {
                case "/": asset = "index.html"; type = "text/html"; break;
                case "/styles.css": asset = "styles.css"; type = "text/css"; break;
                case "/connection.js": asset = "connection.js"; type = "text/javascript"; break;
                case "/app.js": asset = "app.js"; type = "text/javascript"; break;
                default: return;
            }
            var body = new MemoryStream(WebViewDependencies.Bytes("ui." + asset), false);
            string headers = "Content-Type: " + type + "; charset=utf-8\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nX-Frame-Options: DENY\r\nContent-Security-Policy: default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
            args.Response = ((CoreWebView2)sender).Environment.CreateWebResourceResponse(body, 200, "OK", headers);
        }
        private void UpdateStatus(string status) {
            string label = status == "connected" ? "已连接" : status == "recovery-required" ? "等待恢复连接资料" : "正在重新连接";
            Text = status == "connected" ? Title : Title + " · " + label;
            tray.Text = Title + " · " + label; AccessibleDescription = label;
        }
        private async void OnMessage(object sender, CoreWebView2WebMessageReceivedEventArgs args) {
            var core = (CoreWebView2)sender;
            if (released || view == null || core != view.CoreWebView2 || !IsPage(args.Source) || !IsPage(core.Source)) return;
            string text;
            try { text = args.TryGetWebMessageAsString(); } catch (ArgumentException) { return; }
            if (text == "connected" || text == "disconnected" || text == "recovery-required") {
                UpdateStatus(text);
                if (text == "disconnected") BeginRecovery();
                else if (text == "recovery-required") EndRecovery();
                return;
            }
            if (text != null && text.StartsWith("data:auth:", StringComparison.Ordinal)) {
                long revision;
                if (Int64.TryParse(text.Substring(10), out revision) && revision >= 0) {
                    dataSerial++; pageReady = true; browserDelay = 1000; UpdateStatus("connected");
                    if (recoveryActive) EndRecovery();
                }
                return;
            }
            if (text != null && text.StartsWith("data:", StringComparison.Ordinal)) return;
            if (text != null && text.StartsWith("state:", StringComparison.Ordinal)) {
                probeAnswered = true; probeCheck.Stop(); return;
            }
            // Retry hints cannot extend a recovery phase deadline.
            if (text != null && text.StartsWith("retry:", StringComparison.Ordinal)) return;
            if (text == null || !Regex.IsMatch(text, "^ticket:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$")) return;
            string id = text.Substring(7);
            if (ticketBusy) { Post(core, "deny:" + id); return; }
            ticketBusy = true;
            string reply = "deny:" + id;
            try {
                string token = previewTicket; previewTicket = null;
                if (token == null) token = await Task.Run(() => endpoint.ReadTicket());
                reply = "grant:" + id + ":" + token;
            } catch (RuntimeRecoveryRequired) { reply = "recovery:" + id; }
            catch (Exception) { /* The page's bounded retry owns recovery. */ }
            finally { ticketBusy = false; }
            if (!released && view != null && core == view.CoreWebView2 && IsPage(core.Source)) Post(core, reply);
        }
        protected override void Dispose(bool disposing) {
            if (disposing && !released) {
                released = true; SystemEvents.PowerModeChanged -= PowerChanged;
                SystemEvents.DisplaySettingsChanged -= DisplayChanged;
                if (activation != null) activation.Unregister(null);
                EndRecovery(); navigationCheck.Stop();
                browserRetry.Dispose(); recoveryCheck.Dispose(); probeCheck.Dispose(); navigationCheck.Dispose();
                tray.Visible = false; tray.Dispose(); menu.Dispose();
                if (view != null) view.Dispose();
                panelIcon.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
