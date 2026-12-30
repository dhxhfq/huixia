namespace GalleryApp;

public enum SyncOutcome
{
    Completed,
    SkippedBusy,
    Failed,
}

public readonly record struct SyncAttemptResult(SyncOutcome Outcome, int PendingWrites);

public sealed class SyncService
{
    private readonly GalleryDb _db;
    private readonly object _gate = new();
    private bool _initialCleanupDone;
    private long _version;
    private long _lastSyncMs;

    public SyncService(GalleryDb db) { _db = db; }

    /// <summary>图库内容版本号：每次扫描新增/更新/移除了图片都会递增，供前端轻量探测自动刷新。</summary>
    public long Version => Interlocked.Read(ref _version);
    public long LastSyncMs => Interlocked.Read(ref _lastSyncMs);

    /// <summary>兼容原调用：执行一次同步并忽略执行结果（异常会在内部记录日志）。</summary>
    public void Sync() { _ = TrySync(); }

    /// <summary>执行一次同步，供目录监听区分「完成/被占用跳过/异常」，并返回本轮因文件写入中而跳过的数量。</summary>
    public SyncAttemptResult TrySync()
    {
        if (!Monitor.TryEnter(_gate)) return new SyncAttemptResult(SyncOutcome.SkippedBusy, 0);
        int pendingWrites = 0;
        try
        {
            var boundDirs = PathSafety.GetGalleryRoots(_db).Where(d => !string.IsNullOrWhiteSpace(d)).ToList();
            var current = new Dictionary<string, FileInfo>(StringComparer.OrdinalIgnoreCase);
            var opts = new EnumerationOptions { IgnoreInaccessible = true, RecurseSubdirectories = true, AttributesToSkip = 0 };

            foreach (var dir in boundDirs)
            {
                if (!Directory.Exists(dir)) continue;
                try
                {
                    foreach (var filePath in Directory.EnumerateFiles(dir, "*.png", opts))
                    {
                        try
                        {
                            string full = Path.GetFullPath(filePath);
                            if (PathSafety.IsInRecycle(full)) continue;
                            var fi = new FileInfo(full);
                            current[full] = fi;
                        }
                        catch { }
                    }
                }
                catch (Exception ex)
                {
                    AppPaths.Log($"Scan dir failed {dir}: {ex.Message}");
                }
            }

            var known = _db.GetAllImageMtimes();
            var knownFps = _db.GetAllFingerprints();

            // 外部改名/移动识别：磁盘上消失的旧路径与新增路径按 (size, 快速内容指纹) 匹配，重连用户数据
            var disappeared = known.Keys.Where(p => !current.ContainsKey(p)).ToList();
            var appeared = current.Keys.Where(p => !known.ContainsKey(p)).ToList();
            if (disappeared.Count > 0 && appeared.Count > 0 && disappeared.Count <= 5000)
            {
                var newByKey = new Dictionary<string, List<string>>(StringComparer.Ordinal);
                foreach (var np in appeared)
                {
                    try
                    {
                        var fi = current[np];
                        string k = fi.Length + ":" + GalleryDb.ComputeFastHash(np, fi.Length);
                        if (!newByKey.TryGetValue(k, out var l)) newByKey[k] = l = new List<string>();
                        l.Add(np);
                    }
                    catch { }
                }
                var reconnect = new Dictionary<string, string>();
                var consumedNew = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (var oldPath in disappeared)
                {
                    if (!knownFps.TryGetValue(oldPath, out var ofp)) continue;
                    string k = ofp.Size + ":" + ofp.Hash;
                    if (newByKey.TryGetValue(k, out var cands))
                    {
                        var target = cands.FirstOrDefault(c => !consumedNew.Contains(c));
                        if (target != null) { reconnect[oldPath] = target; consumedNew.Add(target); }
                    }
                }
                if (reconnect.Count > 0)
                {
                    int n = _db.ReconnectMovedFiles(reconnect);
                    AppPaths.Log($"External rename/move reconnected {n} items metadata");
                    foreach (var oldP in reconnect.Keys) known.Remove(oldP);
                }
            }

            var stillStale = known.Keys.Where(p => !current.ContainsKey(p)).ToList();
            if (stillStale.Count > 0)
            {
                _db.RemoveImages(stillStale);
                _db.RemoveLineageForChildren(stillStale); // 结果图文件已不在磁盘上：移除其血缘记录
            }

            int added = 0;
            foreach (var (path, fi) in current)
            {
                long mtime = fi.LastWriteTimeUtc.Ticks;
                if (known.TryGetValue(path, out long oldMtime) && oldMtime == mtime) continue;

                var meta = MetadataParser.Parse(path);
                if (meta.IoError) { pendingWrites++; continue; } // 文件还在写入，下轮自动重试

                _db.UpsertImage(new ParsedFile(
                    Path: path,
                    Name: fi.Name,
                    Folder: fi.DirectoryName ?? "",
                    Date: fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss"),
                    Mtime: mtime,
                    Size: fi.Length,
                    Exif: meta.Exif,
                    Tags: meta.Tags,
                    Width: meta.Width,
                    Height: meta.Height,
                    ArchHash: meta.ArchHash,
                    PromptHash: meta.PromptHash
                ));
                try { _db.UpsertFingerprint(path, fi.Length, GalleryDb.ComputeFastHash(path, fi.Length)); } catch { }
                added++;
            }

            BackfillMissingMeta();
            if (added > 0 || stillStale.Count > 0)
                Interlocked.Increment(ref _version);
            Interlocked.Exchange(ref _lastSyncMs, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            if (!_initialCleanupDone || added > 0 || stillStale.Count > 0)
            {
                int removedThumbs = ThumbnailService.CleanupOrphans(current.Keys);
                _initialCleanupDone = true;
                AppPaths.Log($"Sync done: added/updated={added}, removed={stillStale.Count}, total={current.Count}, thumbs_cleaned={removedThumbs}");
            }
            DbBackupService.EnsureDailyBackup(_db);
            return new SyncAttemptResult(SyncOutcome.Completed, pendingWrites);
        }
        catch (Exception ex)
        {
            AppPaths.Log("Sync exception: " + ex);
            return new SyncAttemptResult(SyncOutcome.Failed, pendingWrites);
        }
        finally
        {
            Monitor.Exit(_gate);
        }
    }

    private void BackfillMissingMeta()
    {
        try
        {
            var rows = _db.GetImagesNeedingMetaBackfill();
            foreach (var (path, exif, size) in rows)
            {
                if (!File.Exists(path)) continue;
                var (w, h) = PngChunkReader.ReadPngSize(path);
                string arch = "";
                string ph = WorkflowSummary.ComputePromptHash(WorkflowSummary.ComputePositiveFromExif(exif));
                try
                {
                    var texts = PngChunkReader.ReadPngTextChunks(path, out _, out _);
                    if (texts.TryGetValue("prompt", out var pj)) arch = WorkflowSummary.ComputeArchHash(pj);
                    if (string.IsNullOrEmpty(ph) && texts.TryGetValue("parameters", out var pt)) ph = WorkflowSummary.ComputePromptHash(pt);
                }
                catch { }
                _db.BackfillMeta(path, w, h, arch, ph);
            }
            foreach (var (path, size) in _db.GetMissingFingerprints())
            {
                try { _db.UpsertFingerprint(path, size, GalleryDb.ComputeFastHash(path, size)); } catch { }
            }
        }
        catch (Exception ex)
        {
            AppPaths.Log("Backfill meta error: " + ex.Message);
        }
    }
}
