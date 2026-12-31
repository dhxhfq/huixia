using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 整理与效率接口：重复/变体检测、细化预设、智能相册、ComfyUI 实时队列（只读）、模型健康检查。
/// 全部只读整理或参数化存储，不提供自动重命名/自动删除；原图清理仍走回收站接口。
/// </summary>
public static class OrganizeEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, ComfyClient client, DuplicateService dup)
    {
        // ---- 重复 / 近似重复 / 同提示词变体 ----
        routes["GET /api/duplicates/status"] = async ctx => await WriteJsonAsync(ctx, dup.GetStatus());

        routes["POST /api/duplicates/scan"] = async ctx => await WriteJsonAsync(ctx, dup.StartScan());

        routes["GET /api/duplicates"] = async ctx =>
        {
            int threshold = QueryInt(ctx, "threshold", 8);
            await WriteJsonAsync(ctx, dup.GetGroups(threshold, 0));
        };

        // 忽略 / 取消忽略一组（误报不再提示）。只记录组签名，不移动、不删除任何图片。
        routes["POST /api/duplicates/ignore"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var paths = GetStrList(doc.RootElement, "paths");
                if (paths.Count < 2 || paths.Count > 500) { await WriteTextAsync(ctx, "paths 需包含 2..500 张图片路径", 400); return; }
                string kind = GetStr(doc.RootElement, "kind", "");
                if (kind is not ("exact" or "near" or "variants")) kind = "";
                var res = dup.IgnoreGroup(paths, kind);
                if (!res.Ok) { await WriteTextAsync(ctx, res.Error, 400); return; }
                await WriteJsonAsync(ctx, new { ok = true, signature = res.Signature });
            }
            catch (JsonException) { await WriteTextAsync(ctx, "请求体不是合法 JSON", 400); }
        };

        routes["POST /api/duplicates/unignore"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var paths = GetStrList(doc.RootElement, "paths");
                if (paths.Count < 2 || paths.Count > 500) { await WriteTextAsync(ctx, "paths 需包含 2..500 张图片路径", 400); return; }
                var res = dup.UnignoreGroup(paths);
                if (!res.Ok) { await WriteTextAsync(ctx, res.Error, 400); return; }
                await WriteJsonAsync(ctx, new { ok = true, signature = res.Signature, removed = res.Removed });
            }
            catch (JsonException) { await WriteTextAsync(ctx, "请求体不是合法 JSON", 400); }
        };

        // ---- 细化参数预设 ----
        routes["GET /api/refine/presets"] = async ctx => await WriteJsonAsync(ctx, new { presets = db.ListRefinePresets() });

        routes["POST /api/refine/presets/save"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                long id = GetLong(root, "id", 0);
                string name = GetStr(root, "name", "").Trim();
                string mode = GetStr(root, "mode", "").Trim();
                if (name.Length == 0 || name.Length > 60) { await WriteTextAsync(ctx, "预设名称不能为空且不超过 60 字", 400); return; }
                if (!RefineGraphBuilder.Modes.Contains(mode)) { await WriteTextAsync(ctx, "mode 仅支持 img2img / upscale", 400); return; }
                string paramsJson = root.TryGetProperty("params", out var pel) && pel.ValueKind == JsonValueKind.Object
                    ? pel.GetRawText()
                    : "{}";
                if (paramsJson.Length > 20000) { await WriteTextAsync(ctx, "预设参数过大", 400); return; }
                long saved = db.SaveRefinePreset(id, name, mode, paramsJson);
                await WriteJsonAsync(ctx, new { ok = true, id = saved, presets = db.ListRefinePresets() });
            }
            catch (JsonException) { await WriteTextAsync(ctx, "请求体不是合法 JSON", 400); }
            catch (Microsoft.Data.Sqlite.SqliteException) { await WriteTextAsync(ctx, "已存在同名预设，请换个名称", 400); }
            catch (InvalidOperationException ex) { await WriteTextAsync(ctx, ex.Message, 404); }
        };

        routes["POST /api/refine/presets/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            long id = GetLong(doc.RootElement, "id", 0);
            if (id <= 0) { await WriteTextAsync(ctx, "缺少预设 id", 400); return; }
            bool removed = db.DeleteRefinePreset(id);
            await WriteJsonAsync(ctx, new { ok = true, removed, presets = db.ListRefinePresets() });
        };

        // ---- 智能相册（保存筛选条件，点开时动态重新检索） ----
        routes["GET /api/smart_albums"] = async ctx => await WriteJsonAsync(ctx, new { albums = db.ListSmartAlbums() });

        routes["POST /api/smart_albums/save"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                long id = GetLong(root, "id", 0);
                string name = GetStr(root, "name", "").Trim();
                if (name.Length == 0 || name.Length > 60) { await WriteTextAsync(ctx, "智能相册名称不能为空且不超过 60 字", 400); return; }
                if (!root.TryGetProperty("query", out var qel) || qel.ValueKind != JsonValueKind.Object)
                {
                    await WriteTextAsync(ctx, "缺少筛选条件 query", 400); return;
                }
                string queryJson = qel.GetRawText();
                if (queryJson.Length > 20000) { await WriteTextAsync(ctx, "筛选条件过大", 400); return; }
                long saved = db.SaveSmartAlbum(id, name, queryJson);
                await WriteJsonAsync(ctx, new { ok = true, id = saved, albums = db.ListSmartAlbums() });
            }
            catch (JsonException) { await WriteTextAsync(ctx, "请求体不是合法 JSON", 400); }
            catch (Microsoft.Data.Sqlite.SqliteException) { await WriteTextAsync(ctx, "已存在同名智能相册，请换个名称", 400); }
            catch (InvalidOperationException ex) { await WriteTextAsync(ctx, ex.Message, 404); }
        };

        routes["POST /api/smart_albums/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            long id = GetLong(doc.RootElement, "id", 0);
            if (id <= 0) { await WriteTextAsync(ctx, "缺少相册 id", 400); return; }
            bool removed = db.DeleteSmartAlbum(id);
            await WriteJsonAsync(ctx, new { ok = true, removed, albums = db.ListSmartAlbums() });
        };

        // ---- ComfyUI 实时队列（只读） ----
        routes["GET /api/refine/queue_detail"] = async ctx =>
        {
            string origin = ComfyClient.GetOrigin(db);
            var q = await client.GetRawAsync(origin, "/queue");
            if (!q.Ok)
            {
                // 离线是常态（引擎未启动）：只回结论与错误码，底层异常文本放 error_detail，不在界面直接显示
                await WriteJsonAsync(ctx, new { online = false, origin, error_code = "unreachable", error = $"无法连接 ComfyUI（{origin}）", error_detail = q.Error, running = Array.Empty<object>(), pending = Array.Empty<object>(), running_count = 0, pending_count = 0 });
                return;
            }
            var ours = new Dictionary<string, RefineJobRow>(StringComparer.OrdinalIgnoreCase);
            foreach (var j in db.ListRefineJobs(80))
                if (!string.IsNullOrWhiteSpace(j.ComfyPromptId) && j.Status is "queued" or "running") ours[j.ComfyPromptId] = j;

            var running = new List<object>();
            var pending = new List<object>();
            string version = "";
            double ramFree = 0;
            var st = await client.GetStatusAsync(origin);
            try
            {
                using var sd = JsonDocument.Parse(JsonSerializer.Serialize(st, JsonOpts));
                version = GetStr(sd.RootElement, "version", "");
                if (sd.RootElement.TryGetProperty("ram_free_gb", out var rf) && rf.ValueKind == JsonValueKind.Number) ramFree = rf.GetDouble();
            }
            catch { }
            try
            {
                using var qd = JsonDocument.Parse(q.Json);
                if (qd.RootElement.TryGetProperty("queue_running", out var qr) && qr.ValueKind == JsonValueKind.Array)
                    foreach (var item in qr.EnumerateArray()) running.Add(DescribeQueueItem(item, ours));
                if (qd.RootElement.TryGetProperty("queue_pending", out var qp) && qp.ValueKind == JsonValueKind.Array)
                    foreach (var item in qp.EnumerateArray()) pending.Add(DescribeQueueItem(item, ours));
            }
            catch { }
            await WriteJsonAsync(ctx, new
            {
                online = true, origin, version, ram_free_gb = ramFree,
                running, pending, running_count = running.Count, pending_count = pending.Count,
            });
        };

        // ---- 模型 / LoRA 健康检查（对照当前 ComfyUI 可用清单，只提示不下载） ----
        routes["GET /api/health/models"] = async ctx =>
        {
            string origin = ComfyClient.GetOrigin(db);
            var counts = db.GetTagUsageCounts(new[] { "Model", "lora" });
            var checkpoints = await ReadOptionListAsync(client, origin, "CheckpointLoaderSimple", "ckpt_name");
            var loras = await ReadOptionListAsync(client, origin, "LoraLoader", "lora_name");
            if (checkpoints == null && loras == null)
            {
                await WriteJsonAsync(ctx, new { online = false, origin, error = "无法连接 ComfyUI 或未找到 CheckpointLoaderSimple / LoraLoader 节点定义", models = Array.Empty<object>(), loras = Array.Empty<object>(), missing_count = 0 });
                return;
            }
            checkpoints ??= new List<string>();
            loras ??= new List<string>();
            // 标签侧保存的是去掉目录与扩展名的名称（LoRA 还会把 -/_ 归一为空格），
            // ComfyUI /object_info 返回的是原始相对路径文件名；两侧必须按同一口径归一后比较，
            // 否则会把全部模型/LoRA 误报为缺失。
            static string StripPathAndExt(string raw, bool cleanLora)
            {
                string s = (raw ?? "").Replace('\\', '/').Trim();
                int slash = s.LastIndexOf('/');
                if (slash >= 0) s = s[(slash + 1)..];
                foreach (string ext in new[] { ".safetensors", ".ckpt", ".pt", ".bin", ".gguf", ".pth" })
                {
                    if (s.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) { s = s[..^ext.Length]; break; }
                }
                return cleanLora ? MetadataParser.CleanLoraTagName(s) : s.Trim();
            }
            static bool Match(string name, List<string> options, bool cleanLora)
            {
                string key = StripPathAndExt(name, cleanLora);
                if (key.Length == 0) return true;
                foreach (string o in options)
                {
                    if (string.Equals(StripPathAndExt(o, cleanLora), key, StringComparison.OrdinalIgnoreCase)) return true;
                }
                return false;
            }
            var models = counts.Where(c => c.Type == "Model").Select(c => new { name = c.Name, count = c.Count, missing = !Match(c.Name, checkpoints, false) }).ToList();
            var loraList = counts.Where(c => c.Type == "lora").Select(c => new { name = c.Name, count = c.Count, missing = !Match(c.Name, loras, true) }).ToList();
            int missing = models.Count(m => m.missing) + loraList.Count(l => l.missing);
            await WriteJsonAsync(ctx, new
            {
                online = true, origin, error = "",
                models, loras = loraList, missing_count = missing,
                available_models = checkpoints.Count, available_loras = loras.Count,
                checked_at = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            });
        };
    }

    private static object DescribeQueueItem(JsonElement item, Dictionary<string, RefineJobRow> ours)
    {
        long number = 0;
        string promptId = "";
        int nodeCount = 0;
        if (item.ValueKind == JsonValueKind.Array)
        {
            if (item.GetArrayLength() >= 1 && item[0].ValueKind == JsonValueKind.Number) item[0].TryGetInt64(out number);
            if (item.GetArrayLength() >= 2)
            {
                promptId = item[1].ValueKind == JsonValueKind.String ? item[1].GetString() ?? "" : item[1].GetRawText();
            }
            if (item.GetArrayLength() >= 3 && item[2].ValueKind == JsonValueKind.Object)
                nodeCount = item[2].EnumerateObject().Count();
        }
        RefineJobRow? job = null;
        bool isOurs = promptId.Length > 0 && ours.TryGetValue(promptId, out job);
        return new
        {
            number,
            prompt_id = promptId,
            node_count = nodeCount,
            is_our_job = isOurs,
            job_id = isOurs ? job!.Id : 0,
            job_source_name = isOurs ? Path.GetFileName(job!.SourcePath) : "",
            job_mode_label = isOurs ? RefineGraphBuilder.ModeLabel(job!.Mode) : "",
        };
    }

    private static async Task<List<string>?> ReadOptionListAsync(ComfyClient client, string origin, string classType, string inputName)
    {
        string? json = await client.GetObjectInfoAsync(origin, classType);
        if (json == null) return null;
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (!doc.RootElement.TryGetProperty(classType, out var node)) return null;
            if (!node.TryGetProperty("input", out var input)) return null;
            if (!input.TryGetProperty("required", out var req)) return null;
            if (!req.TryGetProperty(inputName, out var spec) || spec.ValueKind != JsonValueKind.Array || spec.GetArrayLength() == 0) return null;
            var first = spec[0];
            var list = new List<string>();
            if (first.ValueKind == JsonValueKind.Array)
                foreach (var opt in first.EnumerateArray()) if (opt.ValueKind == JsonValueKind.String) list.Add(opt.GetString()!);
            else if (first.ValueKind == JsonValueKind.Object && first.TryGetProperty("options", out var opts) && opts.ValueKind == JsonValueKind.Array)
                foreach (var opt2 in opts.EnumerateArray()) if (opt2.ValueKind == JsonValueKind.String) list.Add(opt2.GetString()!);
            return list;
        }
        catch { return null; }
    }
}