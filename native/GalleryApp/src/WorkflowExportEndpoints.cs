using System.Net;
using System.Text;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 第 6 步接口：ComfyUI 工作流读取/详情/导出 .json，以及无损去元数据干净导出。
/// 红线：绝不修改、覆盖或移动原图；干净导出只向目标导出目录写入新副本，文件名冲突自动追加序号。
/// </summary>
public static class WorkflowExportEndpoints
{
    private const int MaxCleanBatch = 1000;

    public static string DefaultCleanDir => Path.Combine(AppPaths.ExportsDir, "clean");
    public static string DefaultWorkflowDir => Path.Combine(AppPaths.ExportsDir, "workflows");

    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db)
    {
        routes["GET /api/export/defaults"] = async ctx =>
            await WriteJsonAsync(ctx, new { clean_dir = DefaultCleanDir, workflow_dir = DefaultWorkflowDir });

        routes["GET /api/workflow"] = async ctx =>
        {
            string path = Query(ctx, "path");
            if (string.IsNullOrWhiteSpace(path) || !File.Exists(path))
            { await WriteTextAsync(ctx, "文件不存在：" + path, 400); return; }
            if (!PathSafety.IsAllowedImageFile(db, path))
            { await WriteTextAsync(ctx, "路径不在允许范围（绑定目录或回收站）", 403); return; }

            Dictionary<string, string> chunks;
            int w = 0, h = 0;
            try { chunks = PngChunkReader.ReadPngTextChunks(path, out w, out h); }
            catch (Exception ex) { await WriteTextAsync(ctx, "读取 PNG 块失败：" + ex.Message, 400); return; }

            string promptJson = chunks.TryGetValue("prompt", out var pv) ? pv : "";
            string workflowJson = chunks.TryGetValue("workflow", out var wv) ? wv : "";
            string exif = db.GetExif(path) ?? "";
            if (string.IsNullOrWhiteSpace(exif) && promptJson.Length == 0)
            {
                try { exif = MetadataParser.Parse(path).Exif; } catch { }
            }

            using var promptGraph = TryParseObject(promptJson);
            var graphParams = ExtractGraphParams(promptGraph);
            if (promptGraph != null)
            {
                if (graphParams.TryGetValue("width", out var gw) && int.TryParse(gw, out int pw) && pw > 0) w = pw;
                if (graphParams.TryGetValue("height", out var gh) && int.TryParse(gh, out int ph) && ph > 0) h = ph;
            }

            var pairs = WorkflowSummary.ExtractParamsPairs(exif);
            await WriteJsonAsync(ctx, new
            {
                path,
                width = w,
                height = h,
                has_prompt = promptJson.Length > 0 && promptGraph != null,
                prompt_json = promptJson,
                has_ui_workflow = workflowJson.Length > 0,
                workflow_json = workflowJson,
                exif,
                params_pairs = pairs.Select(kv => new { key = kv.Key, value = kv.Value }).ToList(),
                graph_params = graphParams,
                nodes = WorkflowSummary.BuildNodeSummary(promptJson),
            });
        };

        routes["POST /api/workflow/export"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                JsonElement root = doc.RootElement;
                string srcPath = GetStr(root, "path", "");
                string rawJson = GetStr(root, "json", "");
                string dir = GetStr(root, "dir", "").Trim();
                string fileName = GetStr(root, "filename", "").Trim();

                if (rawJson.Length == 0)
                {
                    if (string.IsNullOrWhiteSpace(srcPath) || !File.Exists(srcPath))
                    { await WriteTextAsync(ctx, "未指定有效的工作流 JSON 或源图片路径", 400); return; }
                    if (!PathSafety.IsAllowedImageFile(db, srcPath))
                    { await WriteTextAsync(ctx, "源图片路径不在允许范围（绑定目录或回收站）", 403); return; }
                    var chunks = PngChunkReader.ReadPngTextChunks(srcPath, out _, out _);
                    rawJson = chunks.TryGetValue("prompt", out var pv) ? pv : "";
                    if (rawJson.Length == 0)
                    { await WriteTextAsync(ctx, "该 PNG 内未找到 ComfyUI 可执行工作流（prompt 字段）", 400); return; }
                }

                using var parsed = TryParseObject(rawJson);
                if (parsed == null)
                { await WriteTextAsync(ctx, "工作流内容不是合法的 JSON 对象，已中止导出", 400); return; }

                if (dir.Length == 0) dir = DefaultWorkflowDir;
                if (!ValidateDir(dir, out string fullDir, out string dirErr))
                { await WriteTextAsync(ctx, dirErr, 400); return; }

                if (fileName.Length == 0)
                    fileName = (srcPath.Length > 0 ? Path.GetFileNameWithoutExtension(srcPath) : "workflow") + "_workflow";
                string cleanBase = SanitizeFileName(Path.GetFileNameWithoutExtension(fileName));
                if (cleanBase.Length == 0) cleanBase = "workflow";

                Directory.CreateDirectory(fullDir);
                string dest = UniquePath(fullDir, cleanBase, ".json");
                string pretty = JsonSerializer.Serialize(parsed.RootElement, new JsonSerializerOptions { WriteIndented = true });
                await File.WriteAllTextAsync(dest, pretty, new UTF8Encoding(false));
                await WriteJsonAsync(ctx, new { ok = true, file_path = dest, dir = fullDir });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
            catch (Exception ex) { await WriteTextAsync(ctx, "导出工作流失败：" + ex.Message, 500); }
        };

        routes["POST /api/export/clean"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            var rawPaths = GetStrList(root, "paths").Where(p => !string.IsNullOrWhiteSpace(p)).ToList();
            string dir = GetStr(root, "dir", "").Trim();

            if (rawPaths.Count == 0) { await WriteTextAsync(ctx, "未选择要导出的图片", 400); return; }
            if (rawPaths.Count > MaxCleanBatch)
            { await WriteTextAsync(ctx, $"单次干净导出最多 {MaxCleanBatch} 张，请分批选择（当前 {rawPaths.Count} 张）", 400); return; }
            foreach (string src in rawPaths)
            {
                if (!PathSafety.IsAllowedImageFile(db, src))
                { await WriteTextAsync(ctx, $"源图片路径不在允许范围（绑定目录或回收站）：{Path.GetFileName(src)}", 403); return; }
            }
            var paths = rawPaths.Distinct(StringComparer.OrdinalIgnoreCase).ToList();

            if (dir.Length == 0) dir = DefaultCleanDir;
            if (!ValidateDir(dir, out string fullDir, out string dirErr))
            { await WriteTextAsync(ctx, dirErr, 400); return; }

            Directory.CreateDirectory(fullDir);
            var exported = new List<object>();
            var failed = new List<object>();

            foreach (string src in paths)
            {
                try
                {
                    if (!File.Exists(src)) { failed.Add(new { path = src, reason = "源文件不存在" }); continue; }
                    if (!src.EndsWith(".png", StringComparison.OrdinalIgnoreCase))
                    { failed.Add(new { path = src, reason = "非 PNG 文件，不支持无损块净化" }); continue; }

                    string dest = UniquePath(fullDir, SanitizeFileName(Path.GetFileNameWithoutExtension(src)) + "_clean", ".png");
                    if (string.Equals(Path.GetFullPath(dest), Path.GetFullPath(src), StringComparison.OrdinalIgnoreCase))
                    { failed.Add(new { path = src, reason = "目标路径与源图冲突，已保护性跳过" }); continue; }

                    long size = PngChunkReader.WriteCleanCopy(src, dest);
                    exported.Add(new { source = src, output = dest, bytes = size });
                }
                catch (Exception ex)
                {
                    failed.Add(new { path = src, reason = ex.Message });
                }
            }

            AppPaths.Log($"Clean export: {exported.Count} ok, {failed.Count} failed -> {fullDir}");
            await WriteJsonAsync(ctx, new
            {
                ok = failed.Count == 0,
                exported = exported.Count,
                files = exported,
                failed,
                dir = fullDir,
            });
        };
    }

    internal static Dictionary<string, string> ExtractGraphParams(JsonDocument? doc)
    {
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var loras = new List<string>();
        if (doc == null || doc.RootElement.ValueKind != JsonValueKind.Object) return result;

        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            string cls = prop.Value.TryGetProperty("class_type", out var ct) ? ct.GetString() ?? "" : "";
            if (!prop.Value.TryGetProperty("inputs", out var inp) || inp.ValueKind != JsonValueKind.Object) continue;

            string GetS(string k) => inp.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";
            string GetN(string k)
            {
                if (!inp.TryGetProperty(k, out var v) || v.ValueKind != JsonValueKind.Number) return "";
                return v.GetRawText();
            }

            if (GetS("unet_name") != "" && !result.ContainsKey("model")) result["model"] = GetS("unet_name");
            if (GetS("ckpt_name") != "" && !result.ContainsKey("model")) result["model"] = GetS("ckpt_name");
            if (GetS("vae_name") != "" && !result.ContainsKey("vae")) result["vae"] = GetS("vae_name");
            if (GetS("clip_name") != "" && !result.ContainsKey("clip")) result["clip"] = GetS("clip_name");

            if (cls is "LoraLoader" or "LoraLoaderModelOnly")
            {
                string ln = GetS("lora_name");
                string w = GetN("strength_model") != "" ? GetN("strength_model") : GetN("strength_clip");
                if (ln.Length > 0) loras.Add($"{ln}@{w}");
            }
            if (cls is "KSampler" or "KSamplerAdvanced" or "SamplerCustomAdvanced" or "SamplerCustom")
            {
                if (GetN("steps") != "") result["steps"] = GetN("steps");
                if (GetN("cfg") != "") result["cfg"] = GetN("cfg");
                if (GetS("sampler_name") != "") result["sampler"] = GetS("sampler_name");
                if (GetS("scheduler") != "") result["scheduler"] = GetS("scheduler");
                string seed = GetN("seed") != "" ? GetN("seed") : GetN("noise_seed");
                if (seed != "") result["seed"] = seed;
                if (GetN("denoise") != "") result["denoise"] = GetN("denoise");
            }
            if (inp.TryGetProperty("width", out var wv) && wv.ValueKind == JsonValueKind.Number && !result.ContainsKey("width"))
                result["width"] = wv.GetRawText();
            if (inp.TryGetProperty("height", out var hv) && hv.ValueKind == JsonValueKind.Number && !result.ContainsKey("height"))
                result["height"] = hv.GetRawText();
        }
        if (loras.Count > 0) result["loras"] = string.Join(" + ", loras);
        return result;
    }

    internal static JsonDocument? TryParseObject(string json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try
        {
            var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) { doc.Dispose(); return null; }
            return doc;
        }
        catch { return null; }
    }

    private static string SanitizeFileName(string name)
    {
        var sb = new StringBuilder();
        foreach (char c in name) sb.Append(Path.GetInvalidFileNameChars().Contains(c) ? '_' : c);
        string s = sb.ToString().Trim(' ', '.');
        return s.Length > 120 ? s[..120] : s;
    }

    private static string UniquePath(string dir, string baseName, string ext)
    {
        string candidate = Path.Combine(dir, baseName + ext);
        for (int i = 1; File.Exists(candidate) && i < 10000; i++)
            candidate = Path.Combine(dir, $"{baseName}_{i}{ext}");
        return candidate;
    }

    internal static bool ValidateDir(string dir, out string fullDir, out string err)
    {
        fullDir = ""; err = "";
        if (dir.Contains('\0')) { err = "导出目录包含非法字符"; return false; }
        if (!Path.IsPathRooted(dir)) { err = "导出目录必须是完整绝对路径（例如 C:\\Export）"; return false; }
        try
        {
            fullDir = Path.GetFullPath(dir);
            string root = Path.GetPathRoot(fullDir) ?? "";
            if (root.Length == 0 || string.Equals(fullDir.TrimEnd('\\'), root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
            { err = "不允许直接导出到磁盘根目录，请指定具体子文件夹"; return false; }
            return true;
        }
        catch (Exception ex) { err = "导出目录无效：" + ex.Message; return false; }
    }
}
