using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace GalleryApp;

public sealed class RefineException : Exception
{
    public int Status { get; }
    public RefineException(string message, int status = 400) : base(message) { Status = status; }
}

public sealed class RefineBuildResult
{
    public bool Ok => Error.Length == 0 && Report is { Ok: true };
    public string Error { get; set; } = "";
    public int Status { get; set; } = 400;
    public string UploadName { get; set; } = "";
    public JsonObject? Graph { get; set; }
    public RefineParams Resolved { get; set; } = new();
    public PreflightReport? Report { get; set; }
    public int TargetWidth { get; set; }
    public int TargetHeight { get; set; }
    public List<string> Warnings { get; set; } = new();
}

/// <summary>
/// ComfyUI 细化服务：可用模式/默认值探测（options）、上传源图+模板构图+预检（prepare）、
/// 服务端重建+二次预检+落库+提交（queue）。永不修改源图；提交前必过二次预检。
/// </summary>
public static class RefineService
{
    public const long MaxSourceBytes = 64L * 1024 * 1024;
    private static readonly string[] Img2ImgClasses = { "CheckpointLoaderSimple", "LoraLoader", "CLIPTextEncode", "LoadImage", "VAEEncode", "KSampler", "VAEDecode", "SaveImage" };
    private static readonly string[] UpscaleClasses = { "LoadImage", "UpscaleModelLoader", "ImageUpscaleWithModel", "ImageScale", "SaveImage" };
    private static readonly string[] PreferredUpscaleModels =
    {
        "4x-UltraSharp.pth", "RealESRGAN_x4plus.pth", "4x_NMKD-Siax_200k.pth", "4x_foolhardy_Remacri.pth",
        "RealESRGAN_x2plus.pth", "2x_Newton.pth", "4x-AnimeSharp.pth", "4x_RealisticRescaler_100000_G.pth",
    };

    public static string ValidateSourcePath(GalleryDb db, string path)
    {
        if (string.IsNullOrWhiteSpace(path)) throw new RefineException("缺少源图路径");
        string full;
        try { full = Path.GetFullPath(path.Trim()); } catch { throw new RefineException("源图路径非法"); }
        if (!full.EndsWith(".png", StringComparison.OrdinalIgnoreCase)) throw new RefineException("细化仅支持 PNG 图片");
        if (!PathSafety.IsAllowedImageFile(db, full)) throw new RefineException("源图路径不在允许范围（绑定目录、回收站或细化结果目录）", 403);
        if (!File.Exists(full)) throw new RefineException("源图文件不存在：" + full);
        long size = new FileInfo(full).Length;
        if (size <= 0) throw new RefineException("源图文件为空");
        if (size > MaxSourceBytes) throw new RefineException($"源图过大（{size / 1024 / 1024} MB），上限 {MaxSourceBytes / 1024 / 1024} MB");
        return full;
    }

    public static string ComputeSha16(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        byte[] hash = SHA256.HashData(fs);
        return Convert.ToHexString(hash)[..16].ToLowerInvariant();
    }

    public static async Task<JsonNode?> LoadNodeInfoAsync(ComfyClient client, string origin, string cls)
    {
        string? json = await client.GetObjectInfoAsync(origin, cls);
        if (json == null) return null;
        try
        {
            var root = JsonNode.Parse(json) as JsonObject;
            if (root?[cls] is JsonObject def && def.Count > 0) return def;
        }
        catch { }
        return null;
    }

    public static List<string> OptionsFromInfo(JsonNode? def, string key)
    {
        var list = new List<string>();
        if (def is not JsonObject obj || obj["input"] is not JsonObject input) return list;
        foreach (string section in new[] { "required", "optional" })
        {
            if (input[section] is JsonObject sec && sec[key] is JsonArray spec && spec.Count > 0 && spec[0] is JsonArray opts)
            {
                foreach (var o in opts)
                {
                    string s = o?.ToString() ?? "";
                    if (s.Length > 0) list.Add(s);
                }
            }
        }
        return list;
    }

    public static SourceDefaults ReadSourceDefaults(GalleryDb db, string path)
    {
        string prompt = "";
        try
        {
            var chunks = PngChunkReader.ReadPngTextChunks(path, out _, out _);
            if (chunks.TryGetValue("prompt", out var pj)) prompt = pj;
        }
        catch { }
        string exif = "";
        try { exif = db.GetExif(path) ?? ""; } catch { }
        if (exif.Length == 0)
        {
            try { exif = MetadataParser.Parse(path).Exif; } catch { }
        }
        return RefineGraphBuilder.ExtractDefaults(prompt.Length > 0 ? prompt : null, exif);
    }

    public static RefineParams DefaultsToParams(SourceDefaults d, string mode, List<string> samplers, List<string> schedulers)
    {
        string sampler = samplers.Count == 0 ? d.SamplerName : (samplers.Contains(d.SamplerName, StringComparer.OrdinalIgnoreCase) ? d.SamplerName : (samplers.Contains("euler") ? "euler" : samplers[0]));
        string scheduler = schedulers.Count == 0 ? d.Scheduler : (schedulers.Contains(d.Scheduler, StringComparer.OrdinalIgnoreCase) ? d.Scheduler : (schedulers.Contains("normal") ? "normal" : schedulers[0]));
        return new RefineParams
        {
            Mode = mode,
            Checkpoint = d.Checkpoint,
            Positive = d.Positive,
            Negative = d.Negative,
            Steps = Math.Clamp(d.Steps, 1, 150),
            Cfg = Math.Clamp(d.Cfg, 0, 30),
            SamplerName = sampler,
            Scheduler = scheduler,
            Seed = 0,
            RandomSeed = true,
            Denoise = 0.35,
            UseLoras = d.Loras.Count > 0,
            Loras = d.Loras.Select(l => new RefineLora { Name = l.Name, Weight = l.Weight }).ToList(),
        };
    }

    public static async Task<object> GetOptionsAsync(GalleryDb db, ComfyClient client, string rawPath)
    {
        string path = ValidateSourcePath(db, rawPath);
        var (w, h) = PngChunkReader.ReadPngSize(path);
        var fi = new FileInfo(path);
        string origin = ComfyClient.GetOrigin(db);
        bool remote = !ComfyClient.IsLoopbackOrigin(origin);
        var status = await client.GetStatusAsync(origin);
        bool online = status.GetType().GetProperty("online")?.GetValue(status) is true;
        string version = status.GetType().GetProperty("version")?.GetValue(status) as string ?? "";
        var warnings = new List<string>();
        if (!online) warnings.Add("ComfyUI 当前离线，无法细化。请先启动 ComfyUI 或在「设置」里检查地址。");
        if (remote) warnings.Add($"当前 ComfyUI 地址不是本机（{origin}）：提交细化时源图将被上传到该地址。");
        if (w > 0 && h > 0 && (w % 8 != 0 || h % 8 != 0)) warnings.Add($"源图尺寸 {w}×{h} 不是 8 的倍数，轻量重绘边缘可能被轻微裁切，建议先放大规格化。");

        // ---- img2img 能力探测 ----
        var info = new Dictionary<string, JsonNode?>(StringComparer.Ordinal);
        if (online)
            foreach (string cls in Img2ImgClasses.Concat(UpscaleClasses).Distinct())
                info[cls] = await LoadNodeInfoAsync(client, origin, cls);

        var missingImg2Img = Img2ImgClasses.Where(c => info.GetValueOrDefault(c) == null).ToList();
        var checkpoints = OptionsFromInfo(info.GetValueOrDefault("CheckpointLoaderSimple"), "ckpt_name");
        var samplers = OptionsFromInfo(info.GetValueOrDefault("KSampler"), "sampler_name");
        var schedulers = OptionsFromInfo(info.GetValueOrDefault("KSampler"), "scheduler");
        var lorasAvailable = OptionsFromInfo(info.GetValueOrDefault("LoraLoader"), "lora_name");
        var srcDefaults = ReadSourceDefaults(db, path);
        string imgReason = "";
        if (!online) imgReason = "ComfyUI 未连接";
        else if (missingImg2Img.Count > 0) imgReason = "当前 ComfyUI 缺少核心节点：" + string.Join("、", missingImg2Img);
        else if (checkpoints.Count == 0) imgReason = "ComfyUI 的 CheckpointLoaderSimple 没有可用主模型";
        bool imgAvailable = imgReason.Length == 0;

        var imgWarnings = new List<string>();
        string matchedCkpt = "";
        if (!string.IsNullOrWhiteSpace(srcDefaults.Checkpoint))
        {
            matchedCkpt = checkpoints.FirstOrDefault(c => c.Equals(srcDefaults.Checkpoint, StringComparison.OrdinalIgnoreCase))
                ?? checkpoints.FirstOrDefault(c => c.EndsWith("/" + srcDefaults.Checkpoint, StringComparison.OrdinalIgnoreCase) || c.EndsWith("\\" + srcDefaults.Checkpoint, StringComparison.OrdinalIgnoreCase))
                ?? "";
            if (matchedCkpt.Length == 0 && imgAvailable)
                imgWarnings.Add($"源图使用的主模型「{srcDefaults.Checkpoint}」不在当前 ComfyUI 模型列表中，请手动选择主模型。");
        }
        else if (imgAvailable)
        {
            imgWarnings.Add("未从源图元数据识别到主模型，请手动选择主模型。");
        }
        var imgDefaults = DefaultsToParams(srcDefaults, RefineGraphBuilder.ModeImg2Img, samplers, schedulers);
        imgDefaults.Checkpoint = matchedCkpt;
        var loraItems = srcDefaults.Loras.Select(l => new { name = l.Name, weight = l.Weight, available = lorasAvailable.Contains(l.Name, StringComparer.OrdinalIgnoreCase) }).ToList();
        bool anyMissingLora = loraItems.Any(l => !l.available);
        imgDefaults.UseLoras = loraItems.Any(l => l.available);
        if (anyMissingLora && imgAvailable) imgWarnings.Add("源图部分 LoRA 不在当前 ComfyUI 的 LoRA 列表中，已在下方停用，可改选其他 LoRA 或取消勾选。");

        // ---- upscale 能力探测 ----
        var missingUpscale = UpscaleClasses.Where(c => info.GetValueOrDefault(c) == null).ToList();
        var upscaleModels = OptionsFromInfo(info.GetValueOrDefault("UpscaleModelLoader"), "model_name");
        var scaleMethods = OptionsFromInfo(info.GetValueOrDefault("ImageScale"), "upscale_method");
        string upReason = "";
        if (!online) upReason = "ComfyUI 未连接";
        else if (missingUpscale.Count > 0) upReason = "当前 ComfyUI 缺少核心节点：" + string.Join("、", missingUpscale);
        else if (upscaleModels.Count == 0) upReason = "ComfyUI 尚未安装放大模型（UpscaleModelLoader 可选列表为空）";
        bool upAvailable = upReason.Length == 0;
        string defaultModel = PreferredUpscaleModels.FirstOrDefault(m => upscaleModels.Contains(m, StringComparer.OrdinalIgnoreCase))
            ?? upscaleModels.FirstOrDefault() ?? "";
        string defaultMethod = scaleMethods.Contains("lanczos", StringComparer.OrdinalIgnoreCase) ? "lanczos" : (scaleMethods.FirstOrDefault() ?? "lanczos");

        return new
        {
            path,
            name = fi.Name,
            width = w,
            height = h,
            size = fi.Length,
            sha16 = ComputeSha16(path),
            comfy = new { online, version, origin, remote },
            warnings,
            modes = new
            {
                img2img = new
                {
                    available = imgAvailable,
                    reason = imgReason,
                    defaults = new
                    {
                        checkpoint = imgDefaults.Checkpoint,
                        positive = imgDefaults.Positive,
                        negative = imgDefaults.Negative,
                        steps = imgDefaults.Steps,
                        cfg = imgDefaults.Cfg,
                        sampler_name = imgDefaults.SamplerName,
                        scheduler = imgDefaults.Scheduler,
                        seed = 0,
                        random_seed = true,
                        denoise = imgDefaults.Denoise,
                        use_loras = imgDefaults.UseLoras,
                        loras = loraItems,
                    },
                    checkpoints,
                    samplers,
                    schedulers,
                    warnings = imgWarnings,
                },
                upscale = new
                {
                    available = upAvailable,
                    reason = upReason,
                    defaults = new
                    {
                        upscale_model = defaultModel,
                        scale = 2.0,
                        max_side = 1536,
                        upscale_method = defaultMethod,
                    },
                    models = upscaleModels,
                    methods = scaleMethods,
                    warnings = new List<string>(),
                },
            },
        };
    }

    /// <summary>按请求 params 构建细化任务图并预检。uploadNow=false 时不向 ComfyUI 上传（远程地址在用户确认提交前不传源图）。</summary>
    public static async Task<RefineBuildResult> BuildAsync(GalleryDb db, ComfyClient client, string rawPath, string mode, JsonElement paramsEl, bool uploadNow)
    {
        var result = new RefineBuildResult();
        string path;
        try { path = ValidateSourcePath(db, rawPath); }
        catch (RefineException ex) { result.Error = ex.Message; result.Status = ex.Status; return result; }

        mode = (mode ?? "").Trim().ToLowerInvariant();
        if (!RefineGraphBuilder.Modes.Contains(mode)) { result.Error = "不支持的细化模式：" + mode; result.Status = 400; return result; }

        var (w, h) = PngChunkReader.ReadPngSize(path);
        if (w <= 0 || h <= 0) { result.Error = "无法读取源图尺寸（PNG 文件可能已损坏）"; result.Status = 400; return result; }

        var srcDefaults = ReadSourceDefaults(db, path);
        var baseline = DefaultsToParams(srcDefaults, mode, new List<string>(), new List<string>());
        var p = RefineParams.Parse(paramsEl, baseline);
        p.Mode = mode;
        string origin = ComfyClient.GetOrigin(db);
        bool remote = !ComfyClient.IsLoopbackOrigin(origin);

        // 放大模式的默认模型/方法不在源图元数据里：直接按当前 ComfyUI 的可用列表兜底（与 options 的口径一致），
        // 这样未传 params 的 API 调用方与重试都能拿到合法默认值；离线时不查（后续预检会给出明确错误）。
        if (mode == RefineGraphBuilder.ModeUpscale && (string.IsNullOrWhiteSpace(p.UpscaleModel) || string.IsNullOrWhiteSpace(p.UpscaleMethod)))
        {
            try
            {
                if (string.IsNullOrWhiteSpace(p.UpscaleModel))
                {
                    var upModels = OptionsFromInfo(await LoadNodeInfoAsync(client, origin, "UpscaleModelLoader"), "model_name");
                    p.UpscaleModel = PreferredUpscaleModels.FirstOrDefault(m => upModels.Contains(m, StringComparer.OrdinalIgnoreCase))
                        ?? upModels.FirstOrDefault() ?? "";
                }
                if (string.IsNullOrWhiteSpace(p.UpscaleMethod))
                {
                    var methods = OptionsFromInfo(await LoadNodeInfoAsync(client, origin, "ImageScale"), "upscale_method");
                    p.UpscaleMethod = methods.Contains("lanczos", StringComparer.OrdinalIgnoreCase) ? "lanczos" : (methods.FirstOrDefault() ?? "lanczos");
                }
            }
            catch { }
        }

        var errs = RefineGraphBuilder.ValidateParams(p, w, h);
        if (errs.Count > 0) { result.Error = string.Join("；", errs); result.Status = 400; return result; }
        string uploadName = $"huixia_{ComputeSha16(path)}.png";
        result.UploadName = uploadName;

        if (uploadNow)
        {
            var up = await client.UploadImageAsync(origin, path, uploadName);
            if (!up.Ok) { result.Error = up.Error; result.Status = 502; return result; }
            if (!string.IsNullOrWhiteSpace(up.Name)) uploadName = up.Name;
            result.UploadName = uploadName;
            client.InvalidateObjectCache(origin); // 上传后 LoadImage 可选文件列表已变化
        }

        string token = Guid.NewGuid().ToString("N")[..6];
        string prefix = RefineGraphBuilder.MakeFilenamePrefix(DateTime.Now, token);
        int tw = w, th = h;
        if (mode == RefineGraphBuilder.ModeImg2Img)
        {
            var graph = RefineGraphBuilder.BuildImg2Img(p, uploadName, prefix, out long seed);
            p.Seed = seed;
            p.RandomSeed = false; // 落库参数记录实际使用的种子，重试可复现
            result.Graph = graph;
        }
        else
        {
            (tw, th) = RefineGraphBuilder.ComputeUpscaleTarget(w, h, p.Scale, p.MaxSide);
            result.Graph = RefineGraphBuilder.BuildUpscale(p, uploadName, prefix, w, h);
        }
        result.TargetWidth = tw;
        result.TargetHeight = th;
        result.Resolved = p;

        if (remote)
            result.Warnings.Add($"ComfyUI 地址不是本机（{origin}）：提交时源图将上传到该地址。");
        if (mode == RefineGraphBuilder.ModeImg2Img && (w % 8 != 0 || h % 8 != 0))
            result.Warnings.Add($"源图尺寸 {w}×{h} 不是 8 的倍数，重绘结果边缘可能被轻微裁切。");
        if (mode == RefineGraphBuilder.ModeUpscale && tw == w && th == h)
            result.Warnings.Add($"受输出长边上限 {p.MaxSide} 限制，目标尺寸与源图相同（{tw}×{th}），不会实际放大；可提高长边上限或倍数。");

        result.Report = await ComfyPreflight.RunAsync(client, origin, result.Graph, uploadNow ? null : new[] { uploadName });
        return result;
    }
}