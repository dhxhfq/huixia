using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace GalleryApp;

public sealed class MainForm : Form
{
    private WebView2 _webView;
    private GalleryDb? _db;
    private SyncService? _sync;
    private LocalServer? _server;
    private bool _initialized;

    public MainForm()
    {
        Text = VersionInfo.DisplayTitle;
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        // 高 DPI 下按系统缩放比放大初始窗口，保持 1440×900 逻辑尺寸的视觉大小
        int dpi = DeviceDpi > 0 ? DeviceDpi : 96;
        float scale = dpi / 96f;
        var wa = Screen.FromPoint(Cursor.Position).WorkingArea;
        int width = Math.Min((int)Math.Round(1440 * scale), Math.Max(640, wa.Width - 24));
        int height = Math.Min((int)Math.Round(900 * scale), Math.Max(480, wa.Height - 24));
        Width = width;
        Height = height;
        MinimumSize = new Size(
            Math.Min((int)Math.Round(960 * scale), width),
            Math.Min((int)Math.Round(640 * scale), height));
        StartPosition = FormStartPosition.Manual;
        Location = new Point(wa.X + (wa.Width - width) / 2, wa.Y + (wa.Height - height) / 2);
        AppPaths.Log($"UI DPI={dpi}, scale={scale:0.##}, size={width}x{height}, workArea={wa.Width}x{wa.Height}");
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        _webView = new WebView2 { Dock = DockStyle.Fill };
        Controls.Add(_webView);

        Shown += async (_, _) => await InitializeAsync();
        FormClosing += (_, _) => Cleanup();
    }

    private async Task InitializeAsync()
    {
        if (_initialized) return;
        _initialized = true;
        try
        {
            var dbPath = Path.Combine(AppPaths.NativeDataDir, "gallery.db");
            _db = new GalleryDb(dbPath, AppPaths.LegacyIibDbPath);
            _sync = new SyncService(_db);
            _sync.Sync();

            var server = new LocalServer(_db, _sync);
            _server = server;
            int port = server.Start();
            AppPaths.Log($"Native gallery server listening on {port}");

            string baseUserDataDir = Path.Combine(AppPaths.NativeDataDir, "webview2");
            // --disable-lcd-text：Windows 150% 等非整数缩放下 Chromium 的次像素彩色描边会让小字发花、发虚，
            // 改用灰度抗锯齿后字形边缘更干净（与系统记事本/资源管理器观感一致）。
            string browserArgs = "--no-proxy-server --disable-lcd-text";
            if (!string.IsNullOrEmpty(Environment.GetEnvironmentVariable("SANDBOX_CENTER_IPC_ADDRESS"))
                || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("LSBOX_SHMEM_NAME")))
            {
                // 在开发工具的内嵌沙箱会话里启动时，Chromium 内层渲染沙箱会与外层沙箱冲突导致渲染进程崩溃；桌面双击运行时不加此项。
                browserArgs += " --no-sandbox";
            }
            var options = new CoreWebView2EnvironmentOptions(browserArgs);

            Exception? lastErr = null;
            bool ok = false;
            for (int attempt = 1; attempt <= 6 && !ok; attempt++)
            {
                string userDataDir = attempt <= 4
                    ? baseUserDataDir
                    : Path.Combine(AppPaths.NativeDataDir, $"webview2-{Environment.ProcessId}");
                try
                {
                    Directory.CreateDirectory(userDataDir);
                    var env = await CoreWebView2Environment.CreateAsync(null, userDataDir, options);

                    // 每次重试新建 WebView2 控件，避免上次失败的控制器状态残留
                    var fresh = new WebView2 { Dock = DockStyle.Fill };
                    Controls.Add(fresh);
                    fresh.BringToFront();
                    try { _webView.Dispose(); } catch { }
                    _webView = fresh;

                    await _webView.EnsureCoreWebView2Async(env);

                    var settings = _webView.CoreWebView2.Settings;
                    settings.AreDefaultContextMenusEnabled = false;
                    settings.AreBrowserAcceleratorKeysEnabled = false;
                    settings.AreDevToolsEnabled = false;
                    settings.IsStatusBarEnabled = false;
                    settings.IsBuiltInErrorPageEnabled = true;

                    _webView.CoreWebView2.NavigationStarting += (_, e) => AppPaths.Log($"NavigationStarting: {e.Uri}");
                    _webView.CoreWebView2.NavigationCompleted += (_, e) =>
                    {
                        AppPaths.Log($"NavigationCompleted: success={e.IsSuccess} status={e.HttpStatusCode} err={e.WebErrorStatus}");
                        if (e.IsSuccess) AppPaths.Log("PageLoaded");
                    };
                    _webView.CoreWebView2.ProcessFailed += (_, e) => AppPaths.Log($"ProcessFailed: {e.ProcessFailedKind} {e.Reason}");

                    _webView.CoreWebView2.Navigate($"{server.Origin}/infinite_image_browsing/fe-static/gallery/index.html");
                    ok = true;
                    AppPaths.Log($"WebView2 initialized on attempt {attempt}");
                }
                catch (Exception ex)
                {
                    lastErr = ex;
                    AppPaths.Log($"WebView2 init attempt {attempt} failed: {ex.Message}");
                    await Task.Delay(800 * attempt);
                }
            }
            if (!ok) throw new InvalidOperationException("窗口内核多次初始化失败：" + lastErr?.Message);
            AppPaths.Log("WebView2 navigation issued");
        }
        catch (Exception ex)
        {
            AppPaths.Log("InitializeAsync error: " + ex);
            MessageBox.Show(this, "初始化失败：\n" + ex.Message, "绘匣 - 初始化失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
    }

    private void Cleanup()
    {
        try { _server?.Stop(); } catch { }
        try { _webView.Dispose(); } catch { }
        try { _db?.Dispose(); } catch { }
    }
}
