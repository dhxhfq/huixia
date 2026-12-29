using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 细化闭环接口：能力探测（options）、预览准备（prepare）、提交（queue）、任务列表/取消/重试/已读（jobs*）、血缘（lineage）。
/// 安全约束：queue/retry 由服务端按 path+mode+params 重建模板图并强制二次预检，预检不过返回 400 且绝不请求 /prompt。
/// </summary>
public static class RefineEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, RefineJobTracker tracker, ComfyClient client)
    {
        routes["GET /api/refine/options"] = async ctx =>
        {
            try
            {
                var res = await RefineService.GetOptionsAsync(db, client, Query(ctx, "path"));
                await WriteJsonAsync(ctx, res);
            }
            catch (RefineException ex) { await WriteTextAsync(ctx, ex.Message, ex.Status); }
        };

        routes["POST /api/refine/prepare"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string path = GetStr(root, "path", "");
            string mode = GetStr(root, "mode", "");
            JsonElement paramsEl = root.TryGetProperty("params", out var pel) ? pel : default;
            string origin = ComfyClient.GetOrigin(db);
            bool remote = !ComfyClient.IsLoopbackOrigin(origin);
            var build = await RefineService.BuildAsync(db, client, path, mode, paramsEl, uploadNow: !remote);
            if (build.Error.Length > 0) { await WriteTextAsync(ctx, build.Error, build.Status); return; }
            await WriteJsonAsync(ctx, new
            {
                ok = build.Report?.Ok ?? false,
                path = Path.GetFullPath(path.Trim()),
                mode = build.Resolved.Mode,
                mode_label = RefineGraphBuilder.ModeLabel(build.Resolved.Mode),
                origin,
                remote,
                upload_name = build.UploadName,
                graph_json = build.Graph!.ToJsonString(JsonOpts),
                @params = build.Resolved.ToDict(),
                params_summary = BuildSummary(build.Resolved.Mode, build.Resolved),
                target_width = build.TargetWidth,
                target_height = build.TargetHeight,
                preflight = new
                {
                    ok = build.Report?.Ok ?? false,
                    issues = build.Report?.Issues ?? new List<string>(),
                    warnings = build.Warnings.Concat(build.Report?.Warnings ?? new List<string>()).ToList(),
                    checked_nodes = build.Report?.CheckedNodes ?? new List<string>(),
                },
            });
        };

        routes["POST /api/refine/queue"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string path = GetStr(root, "path", "");
            string mode = GetStr(root, "mode", "");
            JsonElement paramsEl = root.TryGetProperty("params", out var pel) ? pel : default;
            await SubmitAsync(ctx, db, client, tracker, path, mode, paramsEl);
        };

        // 批量细化流水线：逐张走同一套「建图 → 预检 → 入队」服务端护栏，预检不过的绝不请求 /prompt；单张失败不阻断其余图片。
        routes["POST /api/refine/batch_queue"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            var paths = GetStrList(root, "paths");
            string mode = GetStr(root, "mode", "");
            JsonElement paramsEl = root.TryGetProperty("params", out var pel) ? pel : default;
            if (paths.Count == 0) { await WriteTextAsync(ctx, "请至少选择 1 张图片", 400); return; }
            if (paths.Count > 50) { await WriteTextAsync(ctx, "单次批量细化最多 50 张，请分批提交", 400); return; }
            var items = new List<object>();
            int queued = 0;
            foreach (string raw in paths.Distinct(StringComparer.OrdinalIgnoreCase))
            {
                string name = "";
                try { name = Path.GetFileName(raw.Trim()); } catch { }
                SubmitOutcome outcome;
                try { outcome = await SubmitCoreAsync(db, client, tracker, raw, mode, paramsEl, kickTracker: false); }
                catch (Exception ex) { outcome = new SubmitOutcome(500, false, null, "提交异常：" + ex.Message); }
                if (outcome.HttpStatus == 200 && outcome.IsJson && outcome.Payload != null)
                {
                    queued++;
                    var dict = new Dictionary<string, object?> { ["path"] = raw, ["name"] = name, ["ok"] = true, ["error"] = "" };
                    try
                    {
                        using var pd = JsonDocument.Parse(JsonSerializer.Serialize(outcome.Payload, JsonOpts));
                        dict["job_id"] = GetLong(pd.RootElement, "job_id");
                        dict["prompt_id"] = GetStr(pd.RootElement, "prompt_id");
                    }
                    catch { }
                    items.Add(dict);
                }
                else
                {
                    string err = outcome.Text;
                    if (string.IsNullOrWhiteSpace(err) && outcome.Payload != null)
                    {
                        try { err = JsonSerializer.Serialize(outcome.Payload, JsonOpts); } catch { }
                    }
                    items.Add(new Dictionary<string, object?> { ["path"] = raw, ["name"] = name, ["ok"] = false, ["error"] = string.IsNullOrWhiteSpace(err) ? "提交失败" : err });
                }
            }
            if (queued > 0) tracker.Kick();
            AppPaths.Log($"Refine batch: total={items.Count}, queued={queued}, failed={items.Count - queued}, mode={mode}");
            await WriteJsonAsync(ctx, new { ok = true, total = items.Count, queued, failed = items.Count - queued, items });
        };

        routes["GET /api/refine/jobs"] = async ctx =>
        {
            int limit = Math.Clamp(QueryInt(ctx, "limit", 30), 1, 200);
            string origin = ComfyClient.GetOrigin(db);
            var jobs = db.ListRefineJobs(limit);
            var items = jobs.Select(ToJobDto).ToList();
            int active = jobs.Count(j => j.Status is "queued" or "running");
            int unnotified = jobs.Count(j => !j.Notified && IsTerminal(j.Status));
            await WriteJsonAsync(ctx, new
            {
                comfy = new { origin, remote = !ComfyClient.IsLoopbackOrigin(origin) },
                jobs = items,
                active_count = active,
                unnotified_count = unnotified,
            });
        };

        routes["POST /api/refine/jobs/cancel"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            long id = GetLong(doc.RootElement, "id");
            var job = db.GetRefineJob(id);
            if (job == null) { await WriteTextAsync(ctx, "任务不存在", 404); return; }
            if (job.Status is not ("queued" or "running")) { await WriteTextAsync(ctx, "该任务已结束，无需取消", 400); return; }
            string pid = job.ComfyPromptId ?? "";
            if (pid.Length == 0) { await WriteTextAsync(ctx, "任务尚未提交到 ComfyUI，请稍后刷新任务列表", 409); return; }

            string origin = ComfyClient.GetOrigin(db);
            var q = await client.GetRawAsync(origin, "/queue");
            if (!q.Ok) { await WriteTextAsync(ctx, "ComfyUI 未连接，无法取消（任务保留在队列中）", 502); return; }
            var running = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pending = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            try
            {
                using var qd = JsonDocument.Parse(q.Json);
                CollectQueueIds(qd.RootElement, "queue_running", running);
                CollectQueueIds(qd.RootElement, "queue_pending", pending);
            }
            catch { }

            if (pending.Contains(pid))
            {
                var r = await client.DeleteFromQueueAsync(origin, pid);
                if (!r.Ok) { await WriteTextAsync(ctx, "从 ComfyUI 队列移除失败：" + r.Error, 502); return; }
                db.UpdateRefineJobStatus(id, "cancelled", error: "已在提交前取消", finished: true);
                await WriteJsonAsync(ctx, new { ok = true, id, status = "cancelled" });
                return;
            }
            if (running.Contains(pid))
            {
                var r = await client.InterruptAsync(origin);
                if (!r.Ok) { await WriteTextAsync(ctx, "请求 ComfyUI 中断失败：" + r.Error, 502); return; }
                db.UpdateRefineJobStatus(id, "cancelled", error: "已请求 ComfyUI 中断", finished: true);
                await WriteJsonAsync(ctx, new { ok = true, id, status = "cancelled" });
                return;
            }
            tracker.Kick();
            await WriteTextAsync(ctx, "该任务已不在 ComfyUI 的等待/运行队列中（可能刚完成或已被移除），请稍后刷新任务列表", 409);
        };

        routes["POST /api/refine/jobs/retry"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            long id = GetLong(doc.RootElement, "id");
            var job = db.GetRefineJob(id);
            if (job == null) { await WriteTextAsync(ctx, "任务不存在", 404); return; }
            if (job.Status is "queued" or "running") { await WriteTextAsync(ctx, "任务仍在进行中，无需重试", 400); return; }
            if (!File.Exists(job.SourcePath)) { await WriteTextAsync(ctx, "源图已不存在，无法重试", 400); return; }
            JsonElement paramsEl;
            try { using var pd = JsonDocument.Parse(string.IsNullOrWhiteSpace(job.ParamsJson) ? "{}" : job.ParamsJson); paramsEl = pd.RootElement.Clone(); }
            catch { paramsEl = default; }
            await SubmitAsync(ctx, db, client, tracker, job.SourcePath, job.Mode, paramsEl);
        };

        routes["POST /api/refine/jobs/ack"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            var ids = GetLongList(doc.RootElement, "ids");
            db.AckRefineJobs(ids);
            await WriteJsonAsync(ctx, new { ok = true, acked = ids.Count });
        };

        routes["GET /api/refine/lineage"] = async ctx =>
        {
            string raw = Query(ctx, "path", "").Trim();
            if (raw.Length == 0) { await WriteTextAsync(ctx, "缺少 path 参数", 400); return; }
            string full;
            try { full = Path.GetFullPath(raw); } catch { await WriteTextAsync(ctx, "路径非法", 400); return; }

            var parent = db.GetLineageByChild(full);
            var children = db.GetLineageByParent(full);

            // 向上追溯整条迭代链（最多 20 层，防止环）
            var chain = new List<object>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { full };
            chain.Add(new { path = full, name = Path.GetFileName(full), exists = File.Exists(full), mode = "", mode_label = "" });
            string cur = full;
            for (int i = 0; i < 20; i++)
            {
                var link = db.GetLineageByChild(cur);
                if (link == null) break;
                string p = link.ParentPath;
                if (!seen.Add(p)) break;
                chain.Add(new { path = p, name = Path.GetFileName(p), exists = File.Exists(p), mode = link.Mode, mode_label = RefineGraphBuilder.ModeLabel(link.Mode) });
                cur = p;
            }
            chain.Reverse();

            await WriteJsonAsync(ctx, new
            {
                path = full,
                parent = parent == null ? null : ToLineageDto(parent, parent.ParentPath),
                children = children.Select(c => ToLineageDto(c, c.ChildPath)).ToList(),
                chain,
            });
        };
    }

    private sealed record SubmitOutcome(int HttpStatus, bool IsJson, object? Payload, string Text);

    private static async Task SubmitAsync(HttpListenerContext ctx, GalleryDb db, ComfyClient client, RefineJobTracker tracker, string path, string mode, JsonElement paramsEl)
    {
        var outcome = await SubmitCoreAsync(db, client, tracker, path, mode, paramsEl, kickTracker: true);
        if (outcome.IsJson && outcome.Payload != null) await WriteJsonAsync(ctx, outcome.Payload, outcome.HttpStatus);
        else await WriteTextAsync(ctx, outcome.Text, outcome.HttpStatus);
    }

    private static async Task<SubmitOutcome> SubmitCoreAsync(GalleryDb db, ComfyClient client, RefineJobTracker tracker, string path, string mode, JsonElement paramsEl, bool kickTracker)
    {
        string origin = ComfyClient.GetOrigin(db);
        var build = await RefineService.BuildAsync(db, client, path, mode, paramsEl, uploadNow: true);
        if (build.Error.Length > 0) return new SubmitOutcome(build.Status, false, null, build.Error);
        if (build.Report is not { Ok: true })
        {
            var issues = build.Report?.Issues ?? new List<string>();
            AppPaths.Log("Refine preflight rejected queue submission: " + string.Join("; ", issues));
            return new SubmitOutcome(400, true, new { error = "预检未通过，已拒绝发送（未向 ComfyUI 提交任何任务）", issues }, "");
        }

        string paramsJson = JsonSerializer.Serialize(build.Resolved.ToDict(), JsonOpts);
        string sourceFull = Path.GetFullPath(path.Trim());
        long jobId = db.InsertRefineJob(sourceFull, build.Resolved.Mode, paramsJson, build.UploadName);

        var sent = await client.PostPromptAsync(origin, new { prompt = build.Graph, client_id = "ai-gallery-native" });
        if (!sent.Ok)
        {
            db.UpdateRefineJobStatus(jobId, "failed", error: sent.Error, finished: true);
            return new SubmitOutcome(502, false, null, sent.Error);
        }
        string promptId = "";
        long number = 0;
        try
        {
            using var pd = JsonDocument.Parse(sent.Json);
            promptId = pd.RootElement.TryGetProperty("prompt_id", out var pid) && pid.ValueKind == JsonValueKind.String ? pid.GetString() ?? "" : "";
            if (pd.RootElement.TryGetProperty("number", out var num) && num.ValueKind == JsonValueKind.Number) number = num.GetInt64();
        }
        catch { }
        if (promptId.Length == 0)
        {
            db.UpdateRefineJobStatus(jobId, "failed", error: "ComfyUI /prompt 未返回 prompt_id", finished: true);
            return new SubmitOutcome(502, false, null, "ComfyUI /prompt 未返回 prompt_id，任务未入队");
        }
        db.SetRefineJobPrompt(jobId, promptId);
        if (kickTracker) tracker.Kick();
        AppPaths.Log($"Refine job {jobId} queued: prompt_id={promptId}, mode={build.Resolved.Mode}");
        return new SubmitOutcome(200, true, new
        {
            ok = true,
            job_id = jobId,
            prompt_id = promptId,
            number,
            status = "queued",
            mode = build.Resolved.Mode,
            mode_label = RefineGraphBuilder.ModeLabel(build.Resolved.Mode),
            target_width = build.TargetWidth,
            target_height = build.TargetHeight,
            upload_name = build.UploadName,
            @params = build.Resolved.ToDict(),
            params_summary = BuildSummary(build.Resolved.Mode, build.Resolved),
            warnings = build.Warnings.Concat(build.Report.Warnings).ToList(),
        }, "");
    }

    private static bool IsTerminal(string status) => status is "success" or "failed" or "cancelled" or "interrupted";

    private static Dictionary<string, object?> ToLineageDto(LineageRow row, string path)
    {
        var p = RefineParams.FromJson(row.ParamsJson);
        return new Dictionary<string, object?>
        {
            ["path"] = path,
            ["name"] = Path.GetFileName(path),
            ["exists"] = File.Exists(path),
            ["job_id"] = row.JobId,
            ["mode"] = row.Mode,
            ["mode_label"] = RefineGraphBuilder.ModeLabel(row.Mode),
            ["created_at"] = row.CreatedAt,
            ["params"] = p.ToDict(),
            ["params_summary"] = BuildSummary(row.Mode, p),
        };
    }

    private static Dictionary<string, object?> ToJobDto(RefineJobRow j)
    {
        var p = RefineParams.FromJson(j.ParamsJson);
        var outputs = new List<Dictionary<string, object?>>();
        try
        {
            using var od = JsonDocument.Parse(string.IsNullOrWhiteSpace(j.OutputsJson) ? "[]" : j.OutputsJson);
            if (od.RootElement.ValueKind == JsonValueKind.Array)
            {
                foreach (var o in od.RootElement.EnumerateArray())
                {
                    string lp = GetStr(o, "local_path", "");
                    outputs.Add(new Dictionary<string, object?>
                    {
                        ["filename"] = GetStr(o, "filename", ""),
                        ["local_path"] = lp,
                        ["name"] = GetStr(o, "name", lp.Length > 0 ? Path.GetFileName(lp) : ""),
                        ["source"] = GetStr(o, "source", ""),
                        ["exists"] = lp.Length > 0 && File.Exists(lp),
                    });
                }
            }
        }
        catch { }
        return new Dictionary<string, object?>
        {
            ["id"] = j.Id,
            ["source_path"] = j.SourcePath,
            ["source_name"] = Path.GetFileName(j.SourcePath),
            ["source_exists"] = File.Exists(j.SourcePath),
            ["mode"] = j.Mode,
            ["mode_label"] = RefineGraphBuilder.ModeLabel(j.Mode),
            ["params"] = p.ToDict(),
            ["params_summary"] = BuildSummary(j.Mode, p),
            ["status"] = j.Status,
            ["error"] = j.Error,
            ["outputs"] = outputs,
            ["created_at"] = j.CreatedAt,
            ["updated_at"] = j.UpdatedAt,
            ["finished_at"] = j.FinishedAt,
            ["notified"] = j.Notified,
        };
    }

    public static string BuildSummary(string mode, RefineParams p)
    {
        if (mode == RefineGraphBuilder.ModeUpscale)
        {
            var list = new List<string> { $"放大 ×{p.Scale:0.##}", $"长边≤{p.MaxSide}" };
            if (!string.IsNullOrWhiteSpace(p.UpscaleModel)) list.Add(p.UpscaleModel);
            if (!string.IsNullOrWhiteSpace(p.UpscaleMethod)) list.Add(p.UpscaleMethod);
            return string.Join(" · ", list);
        }
        var s = new List<string> { $"重绘强度 {p.Denoise:0.##}", $"步数 {p.Steps}", $"CFG {p.Cfg:0.#}", $"{p.SamplerName}/{p.Scheduler}" };
        if (!p.RandomSeed) s.Add($"seed {p.Seed}");
        if (!string.IsNullOrWhiteSpace(p.Checkpoint)) s.Add("模型 " + System.IO.Path.GetFileName(p.Checkpoint));
        if (p.UseLoras && p.Loras.Count > 0) s.Add($"LoRA {p.Loras.Count} 个");
        return string.Join(" · ", s);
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