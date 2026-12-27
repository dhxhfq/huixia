using System.Text.Json;

namespace GalleryApp;

/// <summary>
/// 细化任务后台跟踪器：每 ~2.5 秒轮询 ComfyUI 的 /queue 与 /history/&lt;prompt_id&gt;，推进 refine_jobs 状态；
/// 成功时按「本地助手」原则回收输出图：图库目录（绑定目录含 ComfyUI 输出子目录、以及 refined）里能找到就直接认领
/// （先按绑定目录相对路径认领，再按文件名匹配图库索引中的新文件，不含回收站）；找不到才 GET /view 下载到 &lt;数据目录&gt;\refined，
/// 随后立即解析元数据入库并写入血缘 image_lineage。ComfyUI 离线时保持原状态不动。
/// </summary>
public sealed class RefineJobTracker : IDisposable
{
    public const double PollSeconds = 2.5;
    private const int MissingThreshold = 3;

    private readonly GalleryDb _db;
    private readonly ComfyClient _client;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Dictionary<long, int> _missing = new();
    private CancellationTokenSource? _cts;
    private Task? _loop;

    public RefineJobTracker(GalleryDb db, ComfyClient? client = null)
    {
        _db = db;
        _client = client ?? new ComfyClient();
    }

    public void Start()
    {
        if (_loop != null) return;
        _cts = new CancellationTokenSource();
        _loop = Task.Run(() => LoopAsync(_cts.Token));
    }

    public void Stop()
    {
        try { _cts?.Cancel(); } catch { }
        try { _loop?.Wait(1500); } catch { }
        _loop = null;
        try { _cts?.Dispose(); } catch { }
        _cts = null;
    }

    public void Dispose() => Stop();

    /// <summary>提交任务后立即催一次轮询（不阻塞调用方）。</summary>
    public void Kick() { _ = TickAsync(); }

    private async Task LoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try { await TickAsync(); }
            catch (Exception ex) { AppPaths.Log("Refine tracker tick error: " + ex.Message); }
            try { await Task.Delay(TimeSpan.FromSeconds(PollSeconds), ct); }
            catch (OperationCanceledException) { break; }
        }
    }

    public async Task TickAsync()
    {
        if (!await _gate.WaitAsync(0)) return;
        try
        {
            var active = _db.GetActiveRefineJobs();
            if (active.Count == 0) { _missing.Clear(); return; }

            string origin = ComfyClient.GetOrigin(_db);
            var q = await _client.GetRawAsync(origin, "/queue");
            if (!q.Ok) return; // ComfyUI 离线：保持原状态，等恢复后继续

            var running = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pending = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using var qd = JsonDocument.Parse(q.Json);
                CollectQueueIds(qd.RootElement, "queue_running", running);
                CollectQueueIds(qd.RootElement, "queue_pending", pending);
            }
            catch { }

            foreach (var job in active)
            {
                try { await TickJobAsync(job, origin, running, pending); }
                catch (Exception ex) { AppPaths.Log($"Refine tracker job {job.Id} error: {ex.Message}"); }
            }

            var activeIds = active.Select(j => j.Id).ToHashSet();
            foreach (long id in _missing.Keys.Where(k => !activeIds.Contains(k)).ToList()) _missing.Remove(id);
        }
        finally { _gate.Release(); }
    }

    private async Task TickJobAsync(RefineJobRow job, string origin, HashSet<string> running, HashSet<string> pending)
    {
        string pid = job.ComfyPromptId ?? "";
        if (pid.Length == 0)
        {
            if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - job.CreatedAt > 90_000)
                Mark(job.Id, "failed", "提交到 ComfyUI 后未获得任务 ID（提交过程可能被中断）");
            return;
        }

        if (running.Contains(pid))
        {
            _missing[job.Id] = 0;
            if (job.Status != "running") _db.UpdateRefineJobStatus(job.Id, "running");
            return;
        }
        if (pending.Contains(pid))
        {
            _missing[job.Id] = 0;
            if (job.Status != "queued") _db.UpdateRefineJobStatus(job.Id, "queued");
            return;
        }

        string? hJson = await _client.GetHistoryAsync(origin, pid);
        if (hJson != null)
        {
            try
            {
                using var hd = JsonDocument.Parse(hJson);
                if (hd.RootElement.ValueKind == JsonValueKind.Object && hd.RootElement.TryGetProperty(pid, out var entry) && entry.ValueKind == JsonValueKind.Object)
                {
                    _missing[job.Id] = 0;
                    await HandleHistoryAsync(job, entry, origin);
                    return;
                }
            }
            catch (JsonException) { }
        }

        int miss = (_missing.TryGetValue(job.Id, out int m) ? m : 0) + 1;
        _missing[job.Id] = miss;
        if (miss >= MissingThreshold)
        {
            _missing[job.Id] = 0;
            Mark(job.Id, "interrupted", "ComfyUI 队列与历史中都找不到该任务（可能被手动移除、ComfyUI 重启或历史被清空）");
        }
    }

    private async Task HandleHistoryAsync(RefineJobRow job, JsonElement entry, string origin)
    {
        string statusStr = entry.TryGetProperty("status", out var st) && st.ValueKind == JsonValueKind.Object
            && st.TryGetProperty("status_str", out var ss) && ss.ValueKind == JsonValueKind.String ? ss.GetString() ?? "" : "";

        if (statusStr == "success")
        {
            var (outputs, errs) = await CollectResultsAsync(job, entry, origin);
            if (outputs.Count == 0)
            {
                Mark(job.Id, "failed", errs.Count > 0
                    ? "任务完成但结果图回收失败：" + string.Join("；", errs)
                    : "任务完成但 ComfyUI 未返回输出图片（工作流可能没有 SaveImage 节点）");
                return;
            }
            _db.UpdateRefineJobStatus(job.Id, "success",
                error: errs.Count > 0 ? "部分输出回收失败：" + string.Join("；", errs) : "",
                outputsJson: JsonSerializer.Serialize(outputs), finished: true);
            AppPaths.Log($"Refine job {job.Id} success: {outputs.Count} output(s)");
            return;
        }

        // 失败 / 被中断：从 status.messages 提取执行错误摘要
        bool interrupted = false;
        string summary = "";
        if (entry.TryGetProperty("status", out var st2) && st2.ValueKind == JsonValueKind.Object
            && st2.TryGetProperty("messages", out var msgs) && msgs.ValueKind == JsonValueKind.Array)
        {
            foreach (var msg in msgs.EnumerateArray())
            {
                if (msg.ValueKind != JsonValueKind.Array || msg.GetArrayLength() < 2) continue;
                string ev = msg[0].ValueKind == JsonValueKind.String ? msg[0].GetString() ?? "" : "";
                var data = msg[1];
                if (ev == "execution_interrupted") { interrupted = true; continue; }
                if (ev != "execution_error" || data.ValueKind != JsonValueKind.Object) continue;
                string nodeType = data.TryGetProperty("node_type", out var nt) ? nt.ToString() : "";
                string exMsg = data.TryGetProperty("exception_message", out var em) && em.ValueKind == JsonValueKind.String ? em.GetString() ?? "" : "";
                string exType = data.TryGetProperty("exception_type", out var et) && et.ValueKind == JsonValueKind.String ? et.GetString() ?? "" : "";
                summary = string.Join(" ", new[] { exType, exMsg }.Where(s => s.Length > 0));
                if (nodeType.Length > 0) summary = (summary.Length > 0 ? summary + " " : "") + $"（节点 {nodeType}）";
            }
        }
        if (summary.Length == 0) summary = statusStr.Length > 0 ? "ComfyUI 报告任务状态：" + statusStr : "ComfyUI 报告任务失败（无错误详情）";
        if (summary.Length > 500) summary = summary[..500] + "…";
        Mark(job.Id, interrupted ? "cancelled" : "failed", interrupted ? "任务在 ComfyUI 中被中断" : summary);
    }

    private async Task<(List<Dictionary<string, object?>> Outputs, List<string> Errors)> CollectResultsAsync(RefineJobRow job, JsonElement entry, string origin)
    {
        var outputs = new List<Dictionary<string, object?>>();
        var errs = new List<string>();
        if (!entry.TryGetProperty("outputs", out var outs) || outs.ValueKind != JsonValueKind.Object) return (outputs, errs);

        var boundDirs = _db.GetBoundDirs().Select(PathSafety.Normalize).Where(d => d.Length > 0).ToList();
        // 图库 mtime 为文件写入时间（UTC ticks），任务开始后写入的文件都应满足；给 5 秒时钟容差
        long minTicks = DateTimeOffset.FromUnixTimeMilliseconds(job.CreatedAt).UtcDateTime.Ticks - TimeSpan.FromSeconds(5).Ticks;
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

        foreach (var nodeOut in outs.EnumerateObject())
        {
            if (nodeOut.Value.ValueKind != JsonValueKind.Object) continue;
            if (!nodeOut.Value.TryGetProperty("images", out var imgs) || imgs.ValueKind != JsonValueKind.Array) continue;
            foreach (var im in imgs.EnumerateArray())
            {
                string fn = HttpApiHelpers.GetStr(im, "filename", "");
                string sub = HttpApiHelpers.GetStr(im, "subfolder", "");
                string type = HttpApiHelpers.GetStr(im, "type", "output");
                if (fn.Length == 0 || !string.Equals(type, "output", StringComparison.OrdinalIgnoreCase)) continue;
                if (!fn.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
                {
                    errs.Add($"{fn} 不是 PNG，图库暂只索引 PNG 输出");
                    continue;
                }
                if (!seen.Add(fn + "|" + sub)) continue;

                string? local = null;
                string how = "";
                // 1) 先认领已绑定输出目录中的本地文件
                foreach (string dir in boundDirs)
                {
                    string cand;
                    try { cand = Path.GetFullPath(Path.Combine(dir, sub, fn)); } catch { continue; }
                    if (!PathSafety.IsSameOrUnder(cand, dir)) continue;
                    if (File.Exists(cand)) { local = cand; how = "claimed"; break; }
                }
                // 2) 图库目录里按文件名找：只认绑定目录（含任意子目录）与 refined 中已入库的新文件，不认回收站与其它位置
                if (local == null)
                {
                    try
                    {
                        string? found = _db.FindRecentImageByName(fn, minTicks);
                        if (!string.IsNullOrEmpty(found) && File.Exists(found) && PathSafety.IsInGalleryRoots(_db, found))
                        {
                            local = found;
                            how = "matched";
                        }
                    }
                    catch (Exception ex) { AppPaths.Log("Refine find by name error: " + ex.Message); }
                }
                // 3) 仍找不到 → GET /view 下载到系统托管的细化结果目录
                if (local == null)
                {
                    var dl = await _client.GetViewBytesAsync(origin, fn, sub, type);
                    if (!dl.Ok) { errs.Add($"{fn}: {dl.Error}"); continue; }
                    try
                    {
                        string target = BuildRefinedTarget(fn);
                        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
                        File.WriteAllBytes(target, dl.Bytes);
                        local = target;
                        how = "downloaded";
                    }
                    catch (Exception ex) { errs.Add($"{fn}: 写入细化结果目录失败：{ex.Message}"); continue; }
                }

                try
                {
                    EnsureIndexed(local);
                    _db.LinkLineage(local, job.SourcePath, job.Id, job.Mode, job.ParamsJson);
                }
                catch (Exception ex)
                {
                    errs.Add($"{fn}: 入库或写入血缘失败：{ex.Message}");
                }
                outputs.Add(new Dictionary<string, object?>
                {
                    ["filename"] = fn,
                    ["subfolder"] = sub,
                    ["type"] = type,
                    ["local_path"] = local,
                    ["name"] = Path.GetFileName(local),
                    ["source"] = how,
                });
            }
        }
        return (outputs, errs);
    }

    private static string BuildRefinedTarget(string filename)
    {
        string refined = PathSafety.RefinedDir;
        if (refined.Length == 0) throw new InvalidOperationException("细化结果目录未配置");
        string safe = Path.GetFileName(filename);
        foreach (char c in Path.GetInvalidFileNameChars()) safe = safe.Replace(c, '_');
        if (safe.Length == 0) safe = "refined.png";
        string dayDir = Path.Combine(refined, DateTime.Now.ToString("yyyyMMdd"));
        string target = Path.Combine(dayDir, safe);
        string stem = Path.GetFileNameWithoutExtension(safe);
        string ext = Path.GetExtension(safe);
        int n = 2;
        while (File.Exists(target)) target = Path.Combine(dayDir, $"{stem}_{n++}{ext}");
        if (!PathSafety.IsSameOrUnder(target, refined)) throw new InvalidOperationException("细化结果路径越界");
        return target;
    }

    private void EnsureIndexed(string path)
    {
        var meta = MetadataParser.Parse(path);
        if (meta.IoError) throw new IOException("结果文件无法解析（可能写入未完成）");
        var fi = new FileInfo(path);
        _db.UpsertImage(new ParsedFile(
            Path: path,
            Name: fi.Name,
            Folder: fi.DirectoryName ?? "",
            Date: fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss"),
            Mtime: fi.LastWriteTimeUtc.Ticks,
            Size: fi.Length,
            Exif: meta.Exif,
            Tags: meta.Tags,
            Width: meta.Width,
            Height: meta.Height,
            ArchHash: meta.ArchHash,
            PromptHash: meta.PromptHash
        ));
        try { _db.UpsertFingerprint(path, fi.Length, GalleryDb.ComputeFastHash(path, fi.Length)); } catch { }
    }

    private void Mark(long id, string status, string error)
    {
        _db.UpdateRefineJobStatus(id, status, error: error, finished: true);
        AppPaths.Log($"Refine job {id} -> {status}: {error}");
    }

    private static void CollectQueueIds(JsonElement qRoot, string prop, HashSet<string> ids)
    {
        if (!qRoot.TryGetProperty(prop, out var arr) || arr.ValueKind != JsonValueKind.Array) return;
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind == JsonValueKind.Array && item.GetArrayLength() >= 2)
            {
                string pid = item[1].ValueKind == JsonValueKind.String ? item[1].GetString() ?? "" : item[1].GetRawText();
                if (pid.Length > 0) ids.Add(pid);
            }
        }
    }
}