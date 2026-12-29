namespace GalleryApp;

/// <summary>
/// 目录监听（出图自动入库）：对绑定的扫描目录（含子目录）与系统托管细化结果目录挂 FileSystemWatcher，
/// 发现 PNG 新增/改写/改名/删除后做 900ms 防抖再触发一次增量 Sync；写入未完成的文件由 Sync 跳过并在 1.5 秒后补扫一次。
/// 只读监听，不修改、不移动任何原图；失败时退化为前端定时探测，不影响手动「同步新图」。
/// </summary>
public sealed class DirectoryWatcherService : IDisposable
{
    private readonly GalleryDb _db;
    private readonly SyncService _sync;
    private readonly object _gate = new();
    private readonly List<FileSystemWatcher> _watchers = new();
    private System.Threading.Timer? _debounce;
    private int _scheduled;
    private bool _disposed;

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
            _debounce ??= new System.Threading.Timer(_ => OnDebounce(), null, Timeout.Infinite, Timeout.Infinite);
        }
    }

    /// <summary>绑定目录变化后重建监听列表。</summary>
    public void Refresh()
    {
        lock (_gate)
        {
            if (_disposed) return;
            foreach (var w in _watchers)
            {
                try { w.EnableRaisingEvents = false; w.Dispose(); } catch { }
            }
            _watchers.Clear();

            var dirs = new List<string>();
            try { dirs.AddRange(PathSafety.GetGalleryRoots(_db)); } catch { }
            if (!string.IsNullOrWhiteSpace(PathSafety.RefinedDir)) dirs.Add(PathSafety.RefinedDir);

            foreach (string raw in dirs.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                try
                {
                    if (string.IsNullOrWhiteSpace(raw) || !Directory.Exists(raw)) continue;
                    var w = new FileSystemWatcher(raw)
                    {
                        IncludeSubdirectories = true,
                        Filter = "*.png",
                        NotifyFilter = NotifyFilters.FileName | NotifyFilters.LastWrite | NotifyFilters.Size | NotifyFilters.CreationTime,
                        InternalBufferSize = 64 * 1024,
                    };
                    w.Created += (_, _) => Schedule();
                    w.Changed += (_, _) => Schedule();
                    w.Renamed += (_, _) => Schedule();
                    w.Deleted += (_, _) => Schedule();
                    w.Error += (_, _) => Schedule();
                    w.EnableRaisingEvents = true;
                    _watchers.Add(w);
                }
                catch (Exception ex)
                {
                    AppPaths.Log($"Watch dir failed {raw}: {ex.Message}");
                }
            }
            AppPaths.Log($"Directory watcher started on {_watchers.Count} root(s)");
        }
    }

    private void Schedule()
    {
        lock (_gate)
        {
            if (_disposed || _debounce == null) return;
            if (Interlocked.Exchange(ref _scheduled, 1) == 1) return;
            try { _debounce.Change(900, Timeout.Infinite); } catch { }
        }
    }

    private void OnDebounce()
    {
        try
        {
            _sync.Sync();
        }
        catch (Exception ex) { AppPaths.Log("Watcher sync error: " + ex.Message); }
        // 文件可能还在写入（Sync 会跳过 IoError）：1.5 秒后允许再触发一次补扫
        try
        {
            lock (_gate) { _debounce?.Change(1500, Timeout.Infinite); }
        }
        catch { }
        finally
        {
            Interlocked.Exchange(ref _scheduled, 0);
        }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
            try { _debounce?.Dispose(); } catch { }
            _debounce = null;
            foreach (var w in _watchers)
            {
                try { w.EnableRaisingEvents = false; w.Dispose(); } catch { }
            }
            _watchers.Clear();
        }
    }
}