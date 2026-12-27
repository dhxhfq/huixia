using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;

namespace GalleryApp;

internal static class Program
{
    private const string DefaultMutexName = @"Local\Huixia.Native.SingleInstance";

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [STAThread]
    public static void Main(string[] args)
    {
        bool headless = args.Any(a => a.Equals("--headless", StringComparison.OrdinalIgnoreCase))
            || Environment.GetEnvironmentVariable("HUIXIA_HEADLESS") == "1";
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        AppPaths.Initialize(args);

        using var mutex = new Mutex(true, AppPaths.SingleInstanceMutexName, out bool createdNew);
        if (!createdNew)
        {
            if (headless) { Environment.ExitCode = 2; return; }
            int currentPid = Environment.ProcessId;
            string selfName = Process.GetCurrentProcess().ProcessName;
            foreach (var proc in Process.GetProcessesByName(selfName))
            {
                if (proc.Id == currentPid) continue;
                if (proc.MainWindowHandle != IntPtr.Zero)
                {
                    ShowWindow(proc.MainWindowHandle, 9);
                    SetForegroundWindow(proc.MainWindowHandle);
                }
            }
            return;
        }

        Application.ThreadException += (_, e) => AppPaths.Log("UI ThreadException: " + e.Exception);
        AppDomain.CurrentDomain.UnhandledException += (_, e) =>
            AppPaths.Log("UnhandledException: " + (e.ExceptionObject?.ToString() ?? ""));

        if (headless)
        {
            RunHeadless();
            GC.KeepAlive(mutex);
            return;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try
        {
            Application.Run(new MainForm());
        }
        catch (Exception ex)
        {
            AppPaths.Log("Fatal: " + ex);
            MessageBox.Show("绘匣启动失败：\n" + ex.Message, "绘匣", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        GC.KeepAlive(mutex);
    }

    /// <summary>无界面模式：仅启动数据库、扫描与本地 HTTP 服务，供自动化测试/CI 使用。</summary>
    private static void RunHeadless()
    {
        try
        {
            var dbPath = Path.Combine(AppPaths.NativeDataDir, "gallery.db");
            using var db = new GalleryDb(dbPath, AppPaths.LegacyIibDbPath);
            var sync = new SyncService(db);
            sync.Sync();
            var server = new LocalServer(db, sync);
            int port = server.Start();
            AppPaths.Log($"Native gallery server listening on {port}");
            AppPaths.Log("Headless mode ready");
            using var wait = new ManualResetEventSlim(false);
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; server.Stop(); wait.Set(); };
            AppDomain.CurrentDomain.ProcessExit += (_, _) => { try { server.Stop(); } catch { } };
            wait.Wait();
        }
        catch (Exception ex)
        {
            AppPaths.Log("Headless fatal: " + ex);
            Environment.ExitCode = 1;
        }
    }
}

internal static class AppPaths
{
    private const string DefaultMutexName = @"Local\Huixia.Native.SingleInstance";

    public static string ProjectRoot = "";
    public static string DataDir = "";
    public static string DataMode = "default";
    public static string NativeDataDir = "";
    public static string ThumbDir = "";
    public static string RecycleDir = "";
    public static string RefinedDir = "";
    public static string ExportsDir = "";
    public static string? LegacyIibDbPath;
    public static string SingleInstanceMutexName = DefaultMutexName;

    public static void Initialize(string[] args)
    {
        string? explicitData = GetArg(args, "--data-dir") ?? Env("HUIXIA_DATA_DIR");
        string? root = FindProjectRoot();
        ProjectRoot = root ?? AppContext.BaseDirectory;

        if (!string.IsNullOrWhiteSpace(explicitData))
        {
            DataDir = Path.GetFullPath(explicitData);
            DataMode = "custom";
        }
        else
        {
            string legacy = root != null ? Path.Combine(root, "runtime", "data") : "";
            if (legacy.Length > 0 && File.Exists(Path.Combine(legacy, "native", "gallery.db")))
            {
                // 兼容旧版项目内运行布局（runtime/data 已有数据时继续原地使用，不迁移、不丢历史）
                DataDir = legacy;
                DataMode = "legacy";
            }
            else
            {
                DataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Huixia");
                DataMode = "default";
            }
        }

        NativeDataDir = Path.Combine(DataDir, "native");
        ThumbDir = Path.Combine(NativeDataDir, "thumbs");
        string? recycleEnv = Env("HUIXIA_RECYCLE_DIR");
        RecycleDir = string.IsNullOrWhiteSpace(recycleEnv)
            ? Path.Combine(DataDir, "recycle")
            : Path.GetFullPath(recycleEnv);
        // ComfyUI 细化结果由绘匣系统托管：ComfyUI 输出目录未被绑定时，结果图通过 /view 下载到这里并纳入图库索引
        RefinedDir = Path.Combine(DataDir, "refined");
        ExportsDir = Path.Combine(DataDir, "exports");
        LegacyIibDbPath = Env("HUIXIA_IIB_DB");
        string defaultData = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Huixia");
        SingleInstanceMutexName = string.Equals(DataDir.TrimEnd('\\'), defaultData.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)
            ? DefaultMutexName
            : DefaultMutexName + "." + ShortHash(DataDir);

        Directory.CreateDirectory(NativeDataDir);
        Directory.CreateDirectory(ThumbDir);
        Directory.CreateDirectory(RecycleDir);
        Directory.CreateDirectory(RefinedDir);
        PathSafety.Configure(RecycleDir, RefinedDir);
        Log($"Paths: mode={DataMode}, data={DataDir}, recycle={RecycleDir}, refined={RefinedDir}, projectRoot={ProjectRoot}");
        Log($"Native gallery data ready: {NativeDataDir}");
    }

    private static string? Env(string name)
    {
        string? value = Environment.GetEnvironmentVariable(name);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }

    private static string? GetArg(string[] args, string name)
    {
        for (int i = 0; i < args.Length; i++)
        {
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                return i + 1 < args.Length ? args[i + 1] : null;
            if (args[i].StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                return args[i][(name.Length + 1)..];
        }
        return null;
    }

    private static string ShortHash(string text)
    {
        byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(text.ToLowerInvariant()));
        return Convert.ToHexString(hash)[..16].ToLowerInvariant();
    }

    public static string? FindProjectRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (int i = 0; i < 12 && dir != null; i++, dir = dir.Parent!)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "native"))
                && Directory.Exists(Path.Combine(dir.FullName, "runtime")))
                return dir.FullName;
        }
        return null;
    }

    public static void Log(string message)
    {
        try
        {
            var dir = string.IsNullOrWhiteSpace(NativeDataDir)
                ? Path.Combine(Path.GetTempPath(), "Huixia")
                : NativeDataDir;
            Directory.CreateDirectory(dir);
            File.AppendAllText(Path.Combine(dir, "app.log"),
                $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff}] {message}{Environment.NewLine}");
        }
        catch { }
    }
}