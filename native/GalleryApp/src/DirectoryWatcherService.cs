namespace GalleryApp;

/// <summary>
/// 目录监听（出图自动入库）：对绑定的扫描目录（含子目录）与系统托管细化结果目录挂 FileSystemWatcher，
/// 发现 PNG 新增/改写/改名/删除后做 900ms 防抖再触发一次增量 Sync；写入未完成的文件最多补扫 3 次。
/// 只读监听，不修改、不移动任何原图。监听出错会自动重建，缺失目录恢复后会自动重挂；
/// 网络盘、目录暂不可用或监听失效时启用后端低频定时补扫，不依赖前端页面状态。
/// </summary>
public sealed class DirectoryWatcherService : IDisposable
{
    private const int DebounceMs = 900;
    private const int FollowUpMs = 1500;
    private const int MaxFollowUps = 3;
    private const int HealthIntervalMs = 15_000;
    private const int ReconcileIntervalMs = 30_000;
    private const int HealthyReconcileMs = 300_000;
    private const int FailedRetryMs = 300_000;

    private sealed class WatchedRoot
    {
        public required string Root;
        public FileSystemWatcher? Watcher;
        public bool NeedsRebuild;
        public bool Active;
    }

    private readonly GalleryDb _db;
    private readonly SyncService _sync;
    private readonly object _gate = new();
    private readonly List<WatchedRoot> _watchers = new();
    private readonly List<string> _configured = new();
    private readonly List<string> _missing = new();
    private readonly Dictionary<string, string> _failed = new(StringComparer.OrdinalIgnoreCase);
    private System.Threading.Timer? _debounce;
    private System.Threading.Timer? _healthTimer;
    private System.Threading.Timer? _reconcileTimer;
    private bool _disposed;
    private bool _dirty;
    private bool _running;
    private bool _timerArmed;
    private int _followUps;
    private bool _pollingFallback;
    private long _lastFailedAttemptMs;
    private long _lastReconcileMs;
    private string _lastError = "";
    private long _lastErrorMs;
    private int _healthBusy;
    private int _reconcileBusy;

    public DirectoryWatcherService(GalleryDb db, SyncService sync)
    {
        _db = db;
        _sync = sync;
    }

    public void Start()
    {
        Refresh();
        lock (_gate)
        {
            if (_disposed) return;
            _debounce ??= new System.Threading.Timer(_ => OnDebounce(), null, Timeout.Infinite, Timeout.Infinite);
            _healthTimer ??= new System.Threading.Timer(_ => OnHealthTick(), null, HealthIntervalMs, HealthIntervalMs);
            _reconcileTimer ??= new System.Threading.Timer(_ => OnReconcileTick(), null, ReconcileIntervalMs, ReconcileIntervalMs);
            _lastReconcileMs = NowMs();
            if (_dirty) ArmLocked(DebounceMs);
        }
    }

    /// <summary>绑定目录变化后重建监听列表；刷新期间不会修改图库数据。</summary>
    public void Refresh()
    {
        lock (_gate)
        {
            if (_disposed) return;
            DisposeWatchersLocked();
            _configured.Clear();
            _missing.Clear();
            _failed.Clear();

            var dirs = new List<string>();
            try { dirs.AddRange(PathSafety.GetGalleryRoots(_db)); } catch { }
            if (dirs.Count == 0 && !string.IsNullOrWhiteSpace(PathSafety.RefinedDir)) dirs.Add(PathSafety.RefinedDir);
            foreach (string raw in dirs.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                if (!string.IsNullOrWhiteSpace(raw)) _configured.Add(raw);
            }

            bool anyPolling = false;
            foreach (string raw in _configured)
            {
                if (!Directory.Exists(raw))
                {
                    _missing.Add(raw);
                    anyPolling = true;
                    AppPaths.Log($"Watch dir missing: {raw}");
                    continue;
                }

                bool isNetwork = IsNetworkPath(raw);
                if (isNetwork) anyPolling = true;
                try
                {
                    var entry = new WatchedRoot { Root = raw, Active = true };
                    var w = new FileSystemWatcher(raw)
                    {
                        IncludeSubdirectories = true,
                        Filter = "*.png",
                        NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime,
                        InternalBufferSize = 64 * 1024,
                    };
                    w.Created += (_, _) => OnWatcherEvent(entry);
                    w.Changed += (_, _) => OnWatcherEvent(entry);
                    w.Renamed += (_, _) => OnWatcherEvent(entry);
                    w.Deleted += (_, _) => OnWatcherEvent(entry);
                    w.Error += (_, e) => OnWatcherError(entry, e);
                    w.EnableRaisingEvents = true;
                    entry.Watcher = w;
                    _watchers.Add(entry);
                }
                catch (Exception ex)
                {
                    _failed[raw] = ex.Message;
                    anyPolling = true;
                    RecordErrorLocked($"Watch dir failed {raw}: {ex.Message}");
                    AppPaths.Log($"Watch dir failed {raw}: {ex.Message}");
                }
            }

            _pollingFallback = anyPolling;
            _lastFailedAttemptMs = _failed.Count > 0 ? NowMs() : 0;
            AppPaths.Log($"Directory watcher started on {_watchers.Count} root(s), missing={_missing.Count}, failed={_failed.Count}, polling={(_pollingFallback ? "on" : "off")}");
        }
    }

    /// <summary>供 /api/sync/status 暴露监听健康状态与最近错误（仅供本机界面/诊断读取）。</summary>
    public object StatusSnapshot()
    {
        lock (_gate)
        {
            return new
            {
                configured = _configured.Count,
                active = _watchers.Count,
                missing = _missing.ToArray(),
                failed = _failed.Select(kv => new { path = kv.Key, error = kv.Value }).ToArray(),
                polling = _pollingFallback,
                pending = _dirty || _timerArmed,
                running = _running,
                last_error = _lastError,
                last_error_ms = _lastErrorMs,
            };
        }
    }

    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private static bool IsNetworkPath(string path)
    {
        try
        {
            if (path.StartsWith(@"\\", StringComparison.Ordinal)) return true;
            string? root = Path.GetPathRoot(path);
            if (!string.IsNullOrEmpty(root)) return new DriveInfo(root).DriveType == DriveType.Network;
        }
        catch { }
        return false;
    }

    private void DisposeWatchersLocked()
    {
        foreach (var entry in _watchers)
        {
            entry.Active = false;
            var w = entry.Watcher;
            entry.Watcher = null;
            if (w == null) continue;
            try { w.EnableRaisingEvents = false; } catch { }
            try { w.Dispose(); } catch { }
        }
        _watchers.Clear();
    }

    private void OnWatcherEvent(WatchedRoot entry)
    {
        lock (_gate)
        {
            if (_disposed || !entry.Active) return;
            _dirty = true;
            _followUps = 0;
            ArmLocked(DebounceMs);
        }
    }

    private void OnWatcherError(WatchedRoot entry, ErrorEventArgs e)
    {
        lock (_gate)
        {
            if (_disposed || !entry.Active) return;
            entry.NeedsRebuild = true;
            _pollingFallback = true;
            string msg = e.GetException()?.Message ?? "unknown";
            RecordErrorLocked($"Watch error on {entry.Root}: {msg}");
            AppPaths.Log($"Watch error on {entry.Root}: {msg}; will rebuild");
            _followUps = 0;
            _dirty = true;
            ArmLocked(DebounceMs);
        }
    }

    private void RecordErrorLocked(string message)
    {
        _lastError = message;
        _lastErrorMs = NowMs();
    }

    /// <summary>
    /// 安排一次防抖同步。若同步正在执行，只置脏标记，由当前同步结束后的逻辑补排一次防抖同步。
    /// 注意：只有确实有事件/补扫/重试需求时才调用，不允许无条件自续期。
    /// </summary>
    private void ArmLocked(int delayMs)
    {
        if (_disposed || _debounce == null) return;
        if (_running) return;
        try
        {
            _debounce.Change(delayMs, Timeout.Infinite);
            _timerArmed = true;
        }
        catch { }
    }

    private void OnDebounce()
    {
        SyncAttemptResult result;
        lock (_gate)
        {
            if (_disposed) return;
            _timerArmed = false;
            if (_running || !_dirty) return;
            _running = true;
            _dirty = false;
        }

        try
        {
            result = _sync.TrySync();
        }
        catch (Exception ex)
        {
            AppPaths.Log("Watcher sync error: " + ex.Message);
            result = new SyncAttemptResult(SyncOutcome.Failed, 0);
        }

        lock (_gate)
        {
            _running = false;
            if (_disposed) return;
            switch (result.Outcome)
            {
                case SyncOutcome.Completed:
                    if (_dirty)
                    {
                        // 同步期间又收到了新事件：再走一轮 900ms 防抖
                        _followUps = 0;
                        ArmLocked(DebounceMs);
                    }
                    else if (result.PendingWrites > 0 && _followUps < MaxFollowUps)
                    {
                        // 文件可能还在写入（Sync 会跳过 IoError），有限次补扫，避免永久无法读取的文件导致死循环
                        _followUps++;
                        _dirty = true;
                        ArmLocked(FollowUpMs);
                    }
                    else
                    {
                        _followUps = 0;
                    }
                    break;
                case SyncOutcome.SkippedBusy:
                    // 手动同步/前端定时同步正占用 Sync 锁：稍后重试，避免漏掉本轮事件
                    _dirty = true;
                    ArmLocked(FollowUpMs);
                    break;
                case SyncOutcome.Failed:
                    if (_dirty)
                    {
                        ArmLocked(DebounceMs);
                    }
                    else if (_followUps < 2)
                    {
                        _followUps++;
                        _dirty = true;
                        ArmLocked(5000);
                    }
                    else
                    {
                        _followUps = 0;
                    }
                    break;
            }
        }
    }

    /// <summary>健康检查：监听出错、目录被移除、之前缺失/失败的目录恢复可用时自动重建监听。</summary>
    private void OnHealthTick()
    {
        if (Interlocked.Exchange(ref _healthBusy, 1) == 1) return;
        try
        {
            bool needRefresh = false;
            lock (_gate)
            {
                if (_disposed) return;
                long now = NowMs();
                foreach (var entry in _watchers)
                {
                    if (!entry.Active) continue;
                    if (entry.NeedsRebuild || !Directory.Exists(entry.Root))
                    {
                        needRefresh = true;
                        break;
                    }
                }
                if (!needRefresh && _missing.Count > 0 && _missing.Any(Directory.Exists)) needRefresh = true;
                if (!needRefresh && _failed.Count > 0 && now - _lastFailedAttemptMs >= FailedRetryMs && _failed.Keys.Any(Directory.Exists)) needRefresh = true;
            }
            if (needRefresh)
            {
                Refresh();
                lock (_gate)
                {
                    if (_disposed) return;
                    // 监听重建/目录恢复后补扫一次，避免离线期间新增或改写的文件要等到低频巡检才入库
                    _dirty = true;
                    _followUps = 0;
                    ArmLocked(0);
                }
            }
        }
        finally
        {
            Interlocked.Exchange(ref _healthBusy, 0);
        }
    }

    /// <summary>后端低频补扫：网络盘/目录缺失/监听失败时每 30 秒补齐；本地监听正常时仅每 5 分钟做一次静默核对。</summary>
    private void OnReconcileTick()
    {
        if (Interlocked.Exchange(ref _reconcileBusy, 1) == 1) return;
        try
        {
            lock (_gate)
            {
                if (_disposed || _debounce == null) return;
                long now = NowMs();
                long interval = _pollingFallback ? ReconcileIntervalMs : HealthyReconcileMs;
                if (now - _lastReconcileMs < interval) return;
                _lastReconcileMs = now;
                _dirty = true;
                _followUps = 0;
                ArmLocked(0);
            }
        }
        finally
        {
            Interlocked.Exchange(ref _reconcileBusy, 0);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            try { _debounce?.Dispose(); } catch { }
            try { _healthTimer?.Dispose(); } catch { }
            try { _reconcileTimer?.Dispose(); } catch { }
            _debounce = null;
            _healthTimer = null;
            _reconcileTimer = null;
            DisposeWatchersLocked();
            _timerArmed = false;
            _dirty = false;
        }
    }
}
