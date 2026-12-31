using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 第 7 步接口：ComfyUI 连接状态与设置、工作流参数预填、在线预检、确认后提交与队列/历史状态轮询。
/// 安全约束：/api/comfy/queue 服务端强制重新预检；预检不过返回 400 且绝不请求 ComfyUI /prompt。
/// </summary>
public static class ComfyEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, ComfyServiceManager services)
    {
        var client = new ComfyClient();

        routes["GET /api/comfy/status"] = async ctx =>
        {
            string origin = ComfyClient.GetOrigin(db);
            await WriteJsonAsync(ctx, await client.GetStatusAsync(origin));
        };

        routes["GET /api/comfy/service"] = async ctx =>
        {
            string origin = ComfyClient.GetOrigin(db);
            object status = await client.GetStatusAsync(origin);
            var node = JsonSerializer.SerializeToNode(status, HttpApiHelpers.JsonOpts)?.AsObject()
                ?? new JsonObject();
            node["service"] = services.Describe();
            await WriteJsonAsync(ctx, node);
        };

        routes["GET /api/comfy/detect"] = async ctx =>
        {
            // 只读探测（可能遍历磁盘），放到线程池执行，避免占住请求线程
            var result = await Task.Run(() => services.DetectCandidates());
            await WriteJsonAsync(ctx, result);
        };

        routes["POST /api/comfy/config"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                var config = services.SaveConfig(
                    GetStr(root, "dir", ""),
                    GetStr(root, "python", ""),
                    GetStr(root, "args", ""));
                await WriteJsonAsync(ctx, new { ok = true, service = config });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/comfy/start"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                if (root.ValueKind == JsonValueKind.Object
                    && (root.TryGetProperty("dir", out _) || root.TryGetProperty("python", out _) || root.TryGetProperty("args", out _)))
                {
                    services.SaveConfig(GetStr(root, "dir", ""), GetStr(root, "python", ""), GetStr(root, "args", ""));
                }
                var result = services.Start();
                await WriteJsonAsync(ctx, result);
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
            catch (InvalidOperationException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/comfy/stop"] = async ctx =>
        {
            try
            {
                bool force = false;
                if (ctx.Request.ContentLength64 > 0)
                {
                    using var doc = await ReadJsonAsync(ctx);
                    force = doc.RootElement.TryGetProperty("force", out var f) && f.GetBoolean();
                }
                await WriteJsonAsync(ctx, services.Stop(force));
            }
            catch (InvalidOperationException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/comfy/settings"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                string origin = GetStr(doc.RootElement, "origin", "").Trim();
                ComfyClient.SaveOrigin(db, origin);
                await WriteJsonAsync(ctx, await client.GetStatusAsync(ComfyClient.GetOrigin(db)));
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/comfy/prepare"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string sourceLabel = "";
            string rawPrompt = ResolveRawPrompt(db, root, out sourceLabel, out string err);
            if (rawPrompt.Length == 0) { await WriteTextAsync(ctx, err, 400); return; }

            var warnings = new List<string>();
            var ov = ParseOverrides(root);
            JsonObject? built = ComfyGraphBuilder.BuildFromRaw(rawPrompt, ov, warnings);
            if (built == null) { await WriteTextAsync(ctx, "原始工作流 JSON 解析失败，无法构建任务图", 400); return; }

            string origin = ComfyClient.GetOrigin(db);
            var report = await ComfyPreflight.RunAsync(client, origin, built);
            await WriteJsonAsync(ctx, new
            {
                ok = report.Ok,
                origin,
                source_label = sourceLabel,
                graph_json = built.ToJsonString(HttpApiHelpers.JsonOpts),
                initial = ComfyGraphBuilder.ExtractInitial(built),
                preflight = new { ok = report.Ok, issues = report.Issues, warnings = report.Warnings.Concat(warnings).ToList(), checked_nodes = report.CheckedNodes },
            });
        };

        routes["POST /api/comfy/queue"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string graphText = GetStr(root, "graph_json", "");
            if (graphText.Length == 0 && root.TryGetProperty("graph", out var gEl)) graphText = gEl.GetRawText();
            if (graphText.Length == 0) { await WriteTextAsync(ctx, "缺少 graph_json 工作流内容", 400); return; }

            JsonObject? graph;
            try { graph = JsonNode.Parse(graphText) as JsonObject; }
            catch { graph = null; }
            if (graph == null) { await WriteTextAsync(ctx, "graph_json 不是合法的 JSON 对象", 400); return; }

            string origin = ComfyClient.GetOrigin(db);
            var report = await ComfyPreflight.RunAsync(client, origin, graph);
            if (!report.Ok)
            {
                AppPaths.Log($"Comfy preflight rejected queue submission: {string.Join("; ", report.Issues)}");
                await WriteJsonAsync(ctx, new { error = "预检未通过，已拒绝发送（未向 ComfyUI 提交任何任务）", issues = report.Issues }, 400);
                return;
            }

            string title = GetStr(root, "title", "相册预检出图");
            var sent = await client.PostPromptAsync(origin, new { prompt = graph, client_id = "ai-gallery-native" });
            if (!sent.Ok)
            {
                await WriteTextAsync(ctx, sent.Error, 502);
                return;
            }
            string promptId = "";
            long number = 0;
            try
            {
                using var pd = JsonDocument.Parse(sent.Json);
                promptId = pd.RootElement.TryGetProperty("prompt_id", out var pid) ? pid.GetString() ?? "" : "";
                if (pd.RootElement.TryGetProperty("number", out var num) && num.ValueKind == JsonValueKind.Number) number = num.GetInt64();
            }
            catch { }
            if (promptId.Length > 0) RememberJob(db, promptId, title);
            AppPaths.Log($"Comfy prompt submitted by user confirmation: prompt_id={promptId}");
            await WriteJsonAsync(ctx, new { ok = true, prompt_id = promptId, number });
        };

        routes["GET /api/comfy/jobs"] = async ctx =>
        {
            string origin = ComfyClient.GetOrigin(db);
            var recent = ReadRecentJobs(db);
            var runningIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var pendingIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            var q = await client.GetRawAsync(origin, "/queue");
            if (q.Ok)
            {
                try
                {
                    using var qd = JsonDocument.Parse(q.Json);
                    CollectQueueIds(qd.RootElement, "queue_running", runningIds);
                    CollectQueueIds(qd.RootElement, "queue_pending", pendingIds);
                }
                catch { }
            }

            var items = new List<object>();
            // 输出图本地路径只从当前已绑定的扫描目录中解析（不再内置任何默认 ComfyUI 路径）
            var outputDirs = db.GetBoundDirs().ToList();
            foreach (var job in recent.Take(15))
            {
                string pid = job.Id;
                string status = "unknown";
                var images = new List<object>();
                if (runningIds.Contains(pid)) status = "running";
                else if (pendingIds.Contains(pid)) status = "queued";
                else
                {
                    string? hJson = await client.GetHistoryAsync(origin, pid);
                    if (hJson != null)
                    {
                        try
                        {
                            using var hd = JsonDocument.Parse(hJson);
                            if (hd.RootElement.TryGetProperty(pid, out var entry))
                            {
                                string sstr = entry.TryGetProperty("status", out var st) && st.TryGetProperty("status_str", out var ss) ? ss.GetString() ?? "" : "";
                                status = sstr == "success" ? "success" : (sstr.Length > 0 ? sstr : "done");
                                CollectOutputImages(entry, origin, images, outputDirs);
                            }
                        }
                        catch { }
                    }
                }
                items.Add(new { prompt_id = pid, title = job.Title, status, created_at = job.CreatedAt, images });
            }
            await WriteJsonAsync(ctx, new { origin, jobs = items });
        };
    }

    private static string ResolveRawPrompt(GalleryDb db, JsonElement root, out string sourceLabel, out string err)
    {
        sourceLabel = ""; err = "";
        string path = GetStr(root, "path", "").Trim();
        long recipeId = GetLong(root, "recipe_id", 0);

        if (recipeId > 0)
        {
            var r = db.GetRecipe(recipeId);
            if (r == null) { err = "配方不存在（id=" + recipeId + "）"; return ""; }
            sourceLabel = "配方：" + r.Title;
            try
            {
                using var pd = JsonDocument.Parse(r.ParamsJson);
                string raw = GetStr(pd.RootElement, "raw_prompt", "");
                if (raw.Length > 0) return raw;
            }
            catch { }
            if (!string.IsNullOrEmpty(r.SourceImage) && File.Exists(r.SourceImage))
            {
                var chunks = PngChunkReader.ReadPngTextChunks(r.SourceImage, out _, out _);
                if (chunks.TryGetValue("prompt", out var raw2) && raw2.Length > 0) return raw2;
            }
            err = "该配方未包含原始工作流 JSON 快照，且参考图中也找不到 prompt 字段。请使用「复制提示词」或「导出工作流」保底。";
            return "";
        }

        if (path.Length == 0 || !File.Exists(path)) { err = "图片文件不存在：" + path; return ""; }
        if (!PathSafety.IsAllowedImageFile(db, path)) { err = "图片路径不在允许范围（绑定目录或回收站）"; return ""; }
        sourceLabel = Path.GetFileName(path);
        var c = PngChunkReader.ReadPngTextChunks(path, out _, out _);
        if (c.TryGetValue("prompt", out var rawPrompt) && rawPrompt.Length > 0) return rawPrompt;
        err = "该图片 PNG 内不含 ComfyUI 可执行工作流（prompt）元数据，无法自动预检出图。";
        return "";
    }

    private static GraphBuildOverrides ParseOverrides(JsonElement root)
    {
        var ov = new GraphBuildOverrides();
        if (!root.TryGetProperty("overrides", out var o) || o.ValueKind != JsonValueKind.Object) return ov;
        if (o.TryGetProperty("positive", out var p) && p.ValueKind == JsonValueKind.String) ov.Positive = p.GetString();
        if (o.TryGetProperty("negative", out var n) && n.ValueKind == JsonValueKind.String) ov.Negative = n.GetString();
        if (o.TryGetProperty("steps", out var st) && st.ValueKind == JsonValueKind.Number) ov.Steps = st.GetInt32();
        if (o.TryGetProperty("cfg", out var cf) && cf.ValueKind == JsonValueKind.Number) ov.Cfg = cf.GetDouble();
        if (o.TryGetProperty("sampler_name", out var sn) && sn.ValueKind == JsonValueKind.String) ov.SamplerName = sn.GetString();
        if (o.TryGetProperty("scheduler", out var sc) && sc.ValueKind == JsonValueKind.String) ov.Scheduler = sc.GetString();
        if (o.TryGetProperty("seed", out var sd) && sd.ValueKind == JsonValueKind.Number) ov.Seed = sd.GetInt64();
        ov.RandomSeed = GetBool(o, "random_seed", false);
        if (o.TryGetProperty("denoise", out var dn) && dn.ValueKind == JsonValueKind.Number) ov.Denoise = dn.GetDouble();
        if (o.TryGetProperty("width", out var w) && w.ValueKind == JsonValueKind.Number) ov.Width = w.GetInt32();
        if (o.TryGetProperty("height", out var h) && h.ValueKind == JsonValueKind.Number) ov.Height = h.GetInt32();
        if (o.TryGetProperty("model_name", out var mn) && mn.ValueKind == JsonValueKind.String) ov.ModelName = mn.GetString();

        if (o.TryGetProperty("loras", out var larr) && larr.ValueKind == JsonValueKind.Array)
        {
            ov.HasLoraOverride = true;
            foreach (var l in larr.EnumerateArray())
            {
                string name = GetStr(l, "name", "");
                double weight = l.TryGetProperty("weight", out var wEl) && wEl.ValueKind == JsonValueKind.Number ? wEl.GetDouble() : 1.0;
                if (name.Length > 0) ov.Loras.Add((name, weight));
            }
        }
        return ov;
    }

    private sealed record RecentJob(string Id, string Title, string CreatedAt);

    private static void RememberJob(GalleryDb db, string promptId, string title)
    {
        var list = ReadRecentJobs(db);
        list.RemoveAll(j => j.Id == promptId);
        list.Insert(0, new RecentJob(promptId, title, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss")));
        if (list.Count > 30) list.RemoveRange(30, list.Count - 30);
        db.SetMeta("comfy_recent_jobs", JsonSerializer.Serialize(list));
    }

    private static List<RecentJob> ReadRecentJobs(GalleryDb db)
    {
        string? json = db.GetMeta("comfy_recent_jobs");
        if (string.IsNullOrWhiteSpace(json)) return new List<RecentJob>();
        try
        {
            var list = new List<RecentJob>();
            using var doc = JsonDocument.Parse(json);
            foreach (var el in doc.RootElement.EnumerateArray())
            {
                string id = GetStr(el, "Id", "");
                if (id.Length == 0) id = GetStr(el, "id", "");
                if (id.Length > 0) list.Add(new RecentJob(id, GetStr(el, "Title", "出图任务"), GetStr(el, "CreatedAt", "")));
            }
            return list;
        }
        catch { return new List<RecentJob>(); }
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

    private static void CollectOutputImages(JsonElement entry, string origin, List<object> images, IReadOnlyList<string> outputDirs)
    {
        if (!entry.TryGetProperty("outputs", out var outs) || outs.ValueKind != JsonValueKind.Object) return;
        foreach (var nodeOut in outs.EnumerateObject())
        {
            if (!nodeOut.Value.TryGetProperty("images", out var imgs) || imgs.ValueKind != JsonValueKind.Array) continue;
            foreach (var im in imgs.EnumerateArray())
            {
                string fn = GetStr(im, "filename", "");
                string sub = GetStr(im, "subfolder", "");
                string type = GetStr(im, "type", "output");
                if (fn.Length == 0) continue;
                string local = "";
                foreach (string dir in outputDirs)
                {
                    string cand = Path.Combine(dir, sub, fn);
                    if (File.Exists(cand)) { local = cand; break; }
                }
                images.Add(new
                {
                    filename = fn, subfolder = sub, type, local_path = local,
                    preview_url = $"{origin}/view?filename={Uri.EscapeDataString(fn)}&subfolder={Uri.EscapeDataString(sub)}&type={Uri.EscapeDataString(type)}",
                });
            }
        }
    }
}
