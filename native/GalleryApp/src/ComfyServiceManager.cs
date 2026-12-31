using System.Diagnostics;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace GalleryApp;

/// <summary>
/// 本机 ComfyUI 进程管理。
/// 边界：只管理用户显式启动/停止的本机服务；绘匣不会在队列失败时自动重启，也不改 ComfyUI 配置文件。
/// 停止非绘匣启动但占用目标端口的 Python 进程前，接口必须返回 requires_confirm，由前端二次确认后 force=true。
/// </summary>
public sealed class ComfyServiceManager
{
    private const string DirMeta = "comfy_dir";
    private const string PythonMeta = "comfy_python";
    private const string ArgsMeta = "comfy_args";
    private const string ManagedPidMeta = "comfy_managed_pid";
    private const string ManagedStartedMeta = "comfy_managed_started";

    private readonly GalleryDb _db;
    private readonly object _startLock = new();
    private Process? _startedProcess;
    private int _startedPid;
    private DateTime _startedAt;
    private bool _starting;
    private int? _cachedPortPid;
    private int _cachedPort;
    private DateTime _portPidCachedAt = DateTime.MinValue;

    public ComfyServiceManager(GalleryDb db) => _db = db;

    public sealed record ResolvedConfig(string Dir, string Python, string Args, int? Port, bool Loopback, string Error)
    {
        public bool Valid => Loopback && Error.Length == 0 && Dir.Length > 0 && Python.Length > 0;
    }

    public JsonObject Describe()
    {
        var origin = ComfyClient.GetOrigin(_db);
        var cfg = ResolveConfig(origin);
        int? listenerPid = cfg.Port is int p ? FindListeningPid(p) : null;
        int? managedPid = GetManagedPid();
        int? pid = listenerPid ?? (IsProcessAlive(_startedPid) ? _startedPid : managedPid);
        string processName = "";
        string startedAt = "";
        bool managed = false;
        if (pid is int targetPid)
        {
            try
            {
                using var proc = Process.GetProcessById(targetPid);
                processName = proc.ProcessName;
                try { startedAt = proc.StartTime.ToString("yyyy-MM-dd HH:mm:ss"); } catch { }
                managed = IsManagedPid(targetPid);
            }
            catch { pid = null; }
        }

        bool starting = _starting || (_startedPid > 0 && IsProcessAlive(_startedPid) && listenerPid == null);
        string logPath = Path.Combine(AppPaths.NativeDataDir, "comfy-service.log");
        string logTail = ReadLogTail(logPath, 6000);

        return new JsonObject
        {
            ["manageable"] = cfg.Loopback,
            ["reason"] = cfg.Loopback ? cfg.Error : "当前 ComfyUI 地址不是本机回环地址；绘匣不能管理远程服务进程。",
            ["origin"] = origin,
            ["port"] = cfg.Port,
            ["config"] = new JsonObject
            {
                ["dir"] = cfg.Dir,
                ["python"] = cfg.Python,
                ["args"] = cfg.Args,
                ["valid"] = cfg.Valid,
                ["error"] = cfg.Error,
            },
            ["listener_pid"] = listenerPid,
            ["pid"] = pid,
            ["process_name"] = processName,
            ["started_at"] = startedAt,
            ["managed"] = managed,
            ["starting"] = starting,
            ["log_path"] = logPath,
            ["log_tail"] = logTail,
            ["can_start"] = cfg.Valid && listenerPid == null && !IsProcessAlive(_startedPid),
            ["can_stop"] = pid != null,
        };
    }

    public JsonObject SaveConfig(string? dir, string? python, string? args)
    {
        string d = (dir ?? "").Trim().Trim('"');
        string py = (python ?? "").Trim().Trim('"');
        string a = (args ?? "").Trim();
        var origin = ComfyClient.GetOrigin(_db);
        int? port = TryGetLoopbackPort(origin);

        if (d.Length > 0)
        {
            if (!Directory.Exists(d)) throw new ArgumentException("ComfyUI 目录不存在：" + d);
            if (!File.Exists(Path.Combine(d, "main.py")))
                throw new ArgumentException("目录中未找到 main.py，请选择 ComfyUI 根目录。");
        }
        if (py.Length > 0 && !py.Equals("python", StringComparison.OrdinalIgnoreCase)
            && !py.Equals("python.exe", StringComparison.OrdinalIgnoreCase)
            && !File.Exists(py))
        {
            throw new ArgumentException("Python 可执行文件不存在：" + py);
        }
        if (a.Length > 0 && a.Length > 2000) throw new ArgumentException("启动参数过长，请控制在 2000 字符以内。");

        _db.SetMeta(DirMeta, d);
        _db.SetMeta(PythonMeta, py);
        _db.SetMeta(ArgsMeta, a);
        AppPaths.Log($"Comfy service config saved: dir={d}, python={py}, port={port}");
        return Describe();
    }

    public JsonObject Start()
    {
        var origin = ComfyClient.GetOrigin(_db);
        var cfg = ResolveConfig(origin);
        if (!cfg.Loopback) throw new InvalidOperationException("只能启动本机 ComfyUI；远程地址请在 ComfyUI 设置中改回 127.0.0.1。");
        if (!cfg.Valid) throw new InvalidOperationException(string.IsNullOrWhiteSpace(cfg.Error) ? "请先配置 ComfyUI 目录和 Python。" : cfg.Error);

        lock (_startLock)
        {
            if (cfg.Port is int port && FindListeningPid(port) is int existingPid)
                return new JsonObject { ["started"] = false, ["already_online"] = true, ["pid"] = existingPid, ["port"] = port };
            if (IsProcessAlive(_startedPid))
                return new JsonObject { ["started"] = false, ["already_starting"] = true, ["pid"] = _startedPid, ["port"] = cfg.Port };

            _starting = true;
            try
            {
            var psi = new ProcessStartInfo
            {
                FileName = cfg.Python,
                WorkingDirectory = cfg.Dir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };

            // 高级参数只作为 main.py 之后的附加参数；若用户显式写了 --port，则不再重复追加端口。
            psi.ArgumentList.Add("main.py");
            bool argsContainPort = cfg.Args.Contains("--port", StringComparison.OrdinalIgnoreCase);
            if (!argsContainPort)
            {
                psi.ArgumentList.Add("--port");
                psi.ArgumentList.Add(cfg.Port?.ToString() ?? "8188");
            }
            if (!string.IsNullOrWhiteSpace(cfg.Args))
            {
                foreach (string arg in SplitCommandLineArgs(cfg.Args))
                    psi.ArgumentList.Add(arg);
            }

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            var logPath = Path.Combine(AppPaths.NativeDataDir, "comfy-service.log");
            Directory.CreateDirectory(Path.GetDirectoryName(logPath)!);
            proc.OutputDataReceived += (_, e) => AppendProcessLog(logPath, "OUT", e.Data);
            proc.ErrorDataReceived += (_, e) => AppendProcessLog(logPath, "ERR", e.Data);
            proc.Exited += (_, _) =>
            {
                AppendProcessLog(logPath, "EXIT", $"pid={proc.Id}, code={SafeExitCode(proc)}");
                try
                {
                    if (GetManagedPid() == proc.Id)
                    {
                        _db.SetMeta(ManagedPidMeta, "");
                        _db.SetMeta(ManagedStartedMeta, "");
                    }
                }
                catch { }
            };

            if (!proc.Start()) throw new InvalidOperationException("ComfyUI 进程启动失败。");
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            _startedProcess = proc;
            _startedPid = proc.Id;
            _startedAt = DateTime.Now;
            _db.SetMeta(ManagedPidMeta, proc.Id.ToString());
            _db.SetMeta(ManagedStartedMeta, new DateTimeOffset(_startedAt).ToUnixTimeSeconds().ToString());
            AppPaths.Log($"Comfy service started by Huixia: pid={proc.Id}, dir={cfg.Dir}, port={cfg.Port}");

            // 等待极短时间捕获“路径错误/依赖缺失/端口立即冲突”等启动即退出问题；模型加载仍由前端轮询状态。
            if (proc.WaitForExit(1800))
            {
                string tail = ReadLogTail(logPath, 8000);
                throw new InvalidOperationException("ComfyUI 启动后立即退出，请检查启动设置或日志。\n" + tail);
            }

            return new JsonObject { ["started"] = true, ["pid"] = proc.Id, ["port"] = cfg.Port };
            }
            finally
            {
                _starting = false;
            }
        }
    }

    public JsonObject Stop(bool force)
    {
        var origin = ComfyClient.GetOrigin(_db);
        int? port = TryGetLoopbackPort(origin);
        int? listenerPid = port is int p ? FindListeningPid(p) : null;
        int? pid = listenerPid ?? (IsProcessAlive(_startedPid) ? _startedPid : GetManagedPid());

        if (pid is not int targetPid)
            return new JsonObject { ["stopped"] = true, ["already_stopped"] = true };

        string processName;
        try
        {
            using var proc = Process.GetProcessById(targetPid);
            processName = proc.ProcessName;
        }
        catch
        {
            ClearManagedMeta(targetPid);
            return new JsonObject { ["stopped"] = true, ["already_stopped"] = true };
        }

        bool managed = IsManagedPid(targetPid);
        if (!managed && !force)
        {
            return new JsonObject
            {
                ["requires_confirm"] = true,
                ["managed"] = false,
                ["pid"] = targetPid,
                ["process_name"] = processName,
                ["message"] = $"端口对应进程不是由绘匣启动（{processName} / PID {targetPid}）。强制结束会终止该 Python 进程及其子进程，是否继续？",
            };
        }

        if (!processName.StartsWith("python", StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException($"目标进程是 {processName}（PID {targetPid}），不是 Python 服务；为避免误杀，绘匣不会结束它。");
        }

        try
        {
            using var proc = Process.GetProcessById(targetPid);
            proc.Kill(entireProcessTree: true);
            proc.WaitForExit(8000);
            ClearManagedMeta(targetPid);
            AppPaths.Log($"Comfy service stopped: pid={targetPid}, managed={managed}, force={force}");
            return new JsonObject { ["stopped"] = true, ["pid"] = targetPid, ["managed"] = managed, ["force"] = force };
        }
        catch (Exception ex)
        {
            throw new InvalidOperationException($"关闭 ComfyUI 失败：{ex.Message}", ex);
        }
    }

    public ResolvedConfig ResolveConfig(string origin)
    {
        bool loopback = ComfyClient.IsLoopbackOrigin(origin);
        int? port = TryGetLoopbackPort(origin);
        string dir = (_db.GetMeta(DirMeta) ?? "").Trim();
        string python = (_db.GetMeta(PythonMeta) ?? "").Trim();
        string args = (_db.GetMeta(ArgsMeta) ?? "").Trim();
        string error = "";

        if (dir.Length == 0)
        {
            string? detected = AutoDetectDir();
            if (detected != null)
            {
                dir = detected;
                python = AutoDetectPython(dir);
            }
        }
        else if (python.Length == 0)
        {
            python = AutoDetectPython(dir);
        }

        if (loopback)
        {
            if (port == null) error = "ComfyUI 地址缺少端口。";
            else if (dir.Length == 0) error = "未配置 ComfyUI 目录。";
            else if (!Directory.Exists(dir) || !File.Exists(Path.Combine(dir, "main.py"))) error = "ComfyUI 目录无效或缺少 main.py。";
            else if (python.Length == 0) error = "未配置 Python 可执行文件。";
            else if (!python.Equals("python", StringComparison.OrdinalIgnoreCase)
                && !python.Equals("python.exe", StringComparison.OrdinalIgnoreCase)
                && !File.Exists(python)) error = "Python 可执行文件不存在。";
        }

        return new ResolvedConfig(dir, python, args, port, loopback, error);
    }

    private string? AutoDetectDir()
    {
        string? envDir = Environment.GetEnvironmentVariable("COMFYUI_DIR");
        if (!string.IsNullOrWhiteSpace(envDir) && LooksLikeComfyDir(envDir.Trim()))
            return envDir.Trim();

        string root = AppPaths.ProjectRoot;
        if (string.IsNullOrWhiteSpace(root)) return null;
        var candidates = new[]
        {
            Path.Combine(root, "..", "ComfyUI"),
            Path.Combine(root, "..", "ComfyUI-master"),
            Path.Combine(root, "..", "..", "ComfyUI"),
            Path.Combine(root, "..", "..", "ComfyUI-master"),
        };
        foreach (var candidate in candidates)
        {
            try
            {
                string full = Path.GetFullPath(candidate);
                if (LooksLikeComfyDir(full)) return full;
            }
            catch { }
        }
        return null;
    }

    private static string AutoDetectPython(string dir)
    {
        string[] candidates =
        [
            Path.Combine(dir, ".venv", "Scripts", "python.exe"),
            Path.Combine(dir, "venv", "Scripts", "python.exe"),
            Path.Combine(dir, "python_embeded", "python.exe"),
        ];
        return candidates.FirstOrDefault(File.Exists) ?? "";
    }

    /// <summary>
    /// 「一键导入」用的只读探测：不写配置、不启动进程。
    /// 顺序：正在监听配置端口的进程 → 环境变量 COMFYUI_DIR → 项目同级目录 → 固定盘受限扫描。
    /// 扫描为广度优先、深度 ≤ 3，目录数与耗时双上限，并优先进入"看起来像工作目录"的名字；
    /// 被上限截断时 truncated=true，前端据此提示改用手动填写。
    /// 每个候选都要求目录结构像 ComfyUI（main.py + nodes.py + comfy/ 或 comfy_extras/），
    /// 只含 main.py 的 Python 包、脚本工程一律不算，避免把无关目录塞进候选列表；
    /// python 由 AutoDetectPython 推断，找不到时 valid=false（前端提示导入后手动补全）。
    /// </summary>
    public JsonObject DetectCandidates()
    {
        var origin = ComfyClient.GetOrigin(_db);
        int? port = TryGetLoopbackPort(origin);
        var seen = new Dictionary<string, JsonObject>(StringComparer.OrdinalIgnoreCase);
        var order = new List<string>();

        void Add(string? dir, string source, int? listeningPid = null)
        {
            if (string.IsNullOrWhiteSpace(dir)) return;
            string full;
            try { full = Path.GetFullPath(dir.Trim().Trim('"')); }
            catch { return; }
            if (seen.ContainsKey(full)) return;
            if (!LooksLikeComfyDir(full)) return;
            string python = AutoDetectPython(full);
            seen[full] = new JsonObject
            {
                ["dir"] = full,
                ["python"] = python,
                ["valid"] = python.Length > 0,
                ["source"] = source,
                ["running"] = listeningPid != null,
                ["pid"] = listeningPid,
                ["port"] = listeningPid != null ? port : null,
            };
            order.Add(full);
        }

        // 1) 正在监听配置端口的进程：从可执行文件向上找 ComfyUI 根目录（python 常在 .venv\Scripts 或 python_embeded 下）
        if (port is int listenPort && FindListeningPid(listenPort) is int pid)
        {
            try
            {
                using var proc = Process.GetProcessById(pid);
                string? exe = null;
                try { exe = proc.MainModule?.FileName; } catch { }
                if (!string.IsNullOrWhiteSpace(exe))
                {
                    var dirInfo = new DirectoryInfo(Path.GetDirectoryName(exe) ?? "");
                    for (int depth = 0; depth < 6 && dirInfo != null; depth++, dirInfo = dirInfo.Parent)
                    {
                        if (!LooksLikeComfyDir(dirInfo.FullName)) continue;
                        Add(dirInfo.FullName, "running", pid);
                        break;
                    }
                }
            }
            catch { }
        }

        // 2) 环境变量与项目同级目录
        string? envDir = Environment.GetEnvironmentVariable("COMFYUI_DIR");
        if (!string.IsNullOrWhiteSpace(envDir)) Add(envDir, "env");

        string root = AppPaths.ProjectRoot;
        if (!string.IsNullOrWhiteSpace(root))
        {
            foreach (var name in new[] { "ComfyUI", "ComfyUI-master" })
            {
                foreach (var up in new[] { "..", Path.Combine("..", "..") })
                {
                    try { Add(Path.Combine(root, up, name), "sibling"); } catch { }
                }
            }
        }

        // 3) 固定盘受限扫描
        const int maxDirs = 8000;
        const int maxMs = 3000;
        const int maxDepth = 3;
        var sw = Stopwatch.StartNew();
        int scanned = 0;
        bool truncated = false;
        var likely = new Queue<(string Path, int Depth)>();
        var other = new Queue<(string Path, int Depth)>();

        string projectDrive = "";
        try { projectDrive = Path.GetPathRoot(Path.GetFullPath(root)) ?? ""; } catch { }
        var drives = DriveInfo.GetDrives()
            .Where(d => d.IsReady && d.DriveType == DriveType.Fixed)
            .OrderByDescending(d => projectDrive.Length > 0 && d.RootDirectory.FullName.Equals(projectDrive, StringComparison.OrdinalIgnoreCase))
            .ToList();
        foreach (var drive in drives)
        {
            try { likely.Enqueue((drive.RootDirectory.FullName, 0)); } catch { }
        }

        while (likely.Count > 0 || other.Count > 0)
        {
            if (scanned >= maxDirs || sw.ElapsedMilliseconds > maxMs) { truncated = true; break; }
            var (current, depth) = likely.Count > 0 ? likely.Dequeue() : other.Dequeue();
            string[] subs;
            try { subs = Directory.GetDirectories(current); }
            catch { continue; }
            foreach (var sub in subs)
            {
                scanned++;
                string name;
                try { name = Path.GetFileName(sub); }
                catch { continue; }
                if (IsSkippedDirName(name)) continue;
                try
                {
                    if ((File.GetAttributes(sub) & FileAttributes.ReparsePoint) != 0) continue;
                }
                catch { continue; }
                if (LooksLikeComfyDir(sub)) { Add(sub, "scan"); continue; }
                if (depth + 1 > maxDepth) continue;
                (LooksRelevantDirName(name) ? likely : other).Enqueue((sub, depth + 1));
            }
        }

        var list = new JsonArray();
        foreach (var key in order) list.Add(seen[key]);
        AppPaths.Log($"Comfy detect: candidates={order.Count}, scanned={scanned}, truncated={truncated}, ms={sw.ElapsedMilliseconds}");
        return new JsonObject
        {
            ["origin"] = origin,
            ["port"] = port,
            ["candidates"] = list,
            ["truncated"] = truncated,
            ["scanned_dirs"] = scanned,
        };
    }

    private static bool IsSkippedDirName(string name)
    {
        if (name.Length == 0) return true;
        if (name[0] == '.' || name[0] == '$') return true;
        return name.Equals("Windows", StringComparison.OrdinalIgnoreCase)
            || name.Equals("ProgramData", StringComparison.OrdinalIgnoreCase)
            || name.Equals("System Volume Information", StringComparison.OrdinalIgnoreCase)
            || name.Equals("node_modules", StringComparison.OrdinalIgnoreCase)
            || name.Equals("AppData", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Recovery", StringComparison.OrdinalIgnoreCase)
            // Python 发行版与依赖树：里面到处是 main.py，扫进去只会拖慢探测
            || name.Equals("site-packages", StringComparison.OrdinalIgnoreCase)
            || name.Equals("lib2to3", StringComparison.OrdinalIgnoreCase)
            || name.Equals("unittest", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Lib", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Scripts", StringComparison.OrdinalIgnoreCase)
            || name.Equals("python_embeded", StringComparison.OrdinalIgnoreCase)
            || name.Equals("obj", StringComparison.OrdinalIgnoreCase)
            || name.Equals("bin", StringComparison.OrdinalIgnoreCase)
            || name.Equals("dist", StringComparison.OrdinalIgnoreCase)
            || name.Equals("build", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Cache", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Caches", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Temp", StringComparison.OrdinalIgnoreCase)
            || name.Equals("Logs", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// 目录结构是否像 ComfyUI：main.py + nodes.py +（comfy/ 或 comfy_extras/）。
    /// 只含 main.py 的 Python 包、脚本工程、测试目录都不算，避免「一键导入」给出无关候选。
    /// </summary>
    private static bool LooksLikeComfyDir(string dir)
    {
        try
        {
            if (!File.Exists(Path.Combine(dir, "main.py"))) return false;
            if (!File.Exists(Path.Combine(dir, "nodes.py"))) return false;
            return Directory.Exists(Path.Combine(dir, "comfy"))
                || Directory.Exists(Path.Combine(dir, "comfy_extras"));
        }
        catch { return false; }
    }

    private static readonly string[] LikelyDirTokens =
    [
        "comfy", "ai", "sd", "stable", "work", "tool", "soft", "app", "model",
        "data", "project", "dev", "code", "src", "download", "desktop", "document",
        "user", "program", "temp", "2026", "2025", "2024",
    ];

    private static bool LooksRelevantDirName(string name)
    {
        string lower = name.ToLowerInvariant();
        foreach (var token in LikelyDirTokens)
            if (lower.Contains(token, StringComparison.Ordinal)) return true;
        return false;
    }

    private static int? TryGetLoopbackPort(string origin)
    {
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri) || !uri.IsLoopback) return null;
        return uri.Port;
    }

    [DllImport("iphlpapi.dll", SetLastError = true)]
    private static extern uint GetExtendedTcpTable(IntPtr pTcpTable, ref int pdwSize, bool bOrder, int ulAf, int tableClass, int reserved);

    private const int AfInet = 2;
    private const int TcpTableOwnerPidListener = 3;
    private const int ErrorInsufficientBuffer = 122;

    private int? FindListeningPid(int port)
    {
        if (_cachedPort == port && DateTime.UtcNow - _portPidCachedAt < TimeSpan.FromSeconds(2))
            return _cachedPortPid;

        int? pid = TryGetListeningPidFromTcpTable(port) ?? FindListeningPidWithNetstat(port);

        _cachedPort = port;
        _cachedPortPid = pid;
        _portPidCachedAt = DateTime.UtcNow;
        return pid;
    }

    /// <summary>通过 Windows TCP 所有者表读取 LISTENING 端口对应 PID，避免启动 netstat 和解析本地化输出。</summary>
    private static int? TryGetListeningPidFromTcpTable(int port)
    {
        IntPtr buffer = IntPtr.Zero;
        try
        {
            int size = 0;
            uint first = GetExtendedTcpTable(IntPtr.Zero, ref size, false, AfInet, TcpTableOwnerPidListener, 0);
            if (first != ErrorInsufficientBuffer || size <= 0) return null;

            buffer = Marshal.AllocHGlobal(size);
            uint result = GetExtendedTcpTable(buffer, ref size, false, AfInet, TcpTableOwnerPidListener, 0);
            if (result != 0) return null;

            int count = Marshal.ReadInt32(buffer);
            if (count <= 0 || count > 4096) return null;
            IntPtr row = buffer + 4;
            for (int i = 0; i < count; i++)
            {
                // MIB_TCPROW_OWNER_PID: DWORD state / localAddr / localPort / owningPid。
                uint rawPort = (uint)Marshal.ReadInt32(row, 8);
                int localPort = (int)(((rawPort & 0xFF) << 8) | ((rawPort >> 8) & 0xFF));
                int ownerPid = Marshal.ReadInt32(row, 12);
                if (localPort == port && ownerPid > 0) return ownerPid;
                row += 16;
            }
            return null;
        }
        catch { return null; }
        finally
        {
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
        }
    }

    private static int? FindListeningPidWithNetstat(int port)
    {
        try
        {
            var psi = new ProcessStartInfo("netstat", "-ano -p tcp")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                StandardOutputEncoding = Encoding.UTF8,
            };
            using var proc = Process.Start(psi);
            if (proc == null) return null;
            var outputTask = proc.StandardOutput.ReadToEndAsync();
            if (!proc.WaitForExit(3000))
            {
                try { proc.Kill(); } catch { }
                return null;
            }
            string output = outputTask.GetAwaiter().GetResult();
            var regex = new Regex($@"\sTCP\s+\S+:{port}\s+\S+\s+LISTENING\s+(\d+)", RegexOptions.IgnoreCase);
            foreach (string line in output.Split('\n'))
            {
                var m = regex.Match(line);
                if (m.Success && int.TryParse(m.Groups[1].Value, out int parsed) && parsed > 0)
                    return parsed;
            }
        }
        catch (Exception ex) { AppPaths.Log("Find ComfyUI listener via netstat failed: " + ex.Message); }
        return null;
    }

    private int? GetManagedPid()
    {
        if (_startedPid > 0 && IsProcessAlive(_startedPid)) return _startedPid;
        if (int.TryParse(_db.GetMeta(ManagedPidMeta), out int pid) && pid > 0 && IsProcessAlive(pid)) return pid;
        return null;
    }

    private bool IsManagedPid(int pid)
    {
        if (pid <= 0) return false;
        if (_startedPid == pid && IsProcessAlive(pid)) return true;
        if (!int.TryParse(_db.GetMeta(ManagedPidMeta), out int savedPid) || savedPid != pid) return false;
        if (!long.TryParse(_db.GetMeta(ManagedStartedMeta), out long savedSeconds)) return false;
        try
        {
            using var proc = Process.GetProcessById(pid);
            long actual = new DateTimeOffset(proc.StartTime.ToUniversalTime()).ToUnixTimeSeconds();
            return Math.Abs(actual - savedSeconds) <= 3;
        }
        catch { return false; }
    }

    private void ClearManagedMeta(int pid)
    {
        if (_startedPid == pid)
        {
            _startedPid = 0;
            _startedProcess = null;
        }
        try
        {
            if (int.TryParse(_db.GetMeta(ManagedPidMeta), out int saved) && saved == pid)
            {
                _db.SetMeta(ManagedPidMeta, "");
                _db.SetMeta(ManagedStartedMeta, "");
            }
        }
        catch { }
    }

    private static bool IsProcessAlive(int pid)
    {
        if (pid <= 0) return false;
        try { using var p = Process.GetProcessById(pid); return !p.HasExited; }
        catch { return false; }
    }

    private static int SafeExitCode(Process p)
    {
        try { return p.ExitCode; } catch { return -1; }
    }

    private static void AppendProcessLog(string path, string tag, string? line)
    {
        if (string.IsNullOrEmpty(line)) return;
        try
        {
            File.AppendAllText(path, $"[{DateTime.Now:yyyy-MM-dd HH:mm:ss}] [{tag}] {line}{Environment.NewLine}", Encoding.UTF8);
        }
        catch { }
    }

    private static IEnumerable<string> SplitCommandLineArgs(string text)
    {
        var result = new List<string>();
        var current = new StringBuilder();
        bool inQuotes = false;
        foreach (char ch in text)
        {
            if (ch == '"')
            {
                inQuotes = !inQuotes;
            }
            else if (char.IsWhiteSpace(ch) && !inQuotes)
            {
                if (current.Length > 0) { result.Add(current.ToString()); current.Clear(); }
            }
            else
            {
                current.Append(ch);
            }
        }
        if (current.Length > 0) result.Add(current.ToString());
        return result;
    }

    private static string ReadLogTail(string path, int maxBytes)
    {
        try
        {
            if (!File.Exists(path)) return "";
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (fs.Length > maxBytes) fs.Seek(-maxBytes, SeekOrigin.End);
            using var reader = new StreamReader(fs, Encoding.UTF8);
            string text = reader.ReadToEnd();
            return text.Length > 5000 ? text[^5000..] : text;
        }
        catch { return ""; }
    }
}
