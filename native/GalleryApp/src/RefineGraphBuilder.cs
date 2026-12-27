using System.Text.Json;
using System.Text.Json.Nodes;

namespace GalleryApp;

public sealed class RefineLora
{
    public string Name { get; set; } = "";
    public double Weight { get; set; } = 1.0;
}

/// <summary>细化任务参数（服务端解析后原样存入 refine_jobs.params_json，重试/复现都以它为准）。</summary>
public sealed class RefineParams
{
    public string Mode { get; set; } = "img2img";
    // 轻量重绘（img2img）
    public string Checkpoint { get; set; } = "";
    public string Positive { get; set; } = "";
    public string Negative { get; set; } = "";
    public int Steps { get; set; } = 20;
    public double Cfg { get; set; } = 7.0;
    public string SamplerName { get; set; } = "euler";
    public string Scheduler { get; set; } = "normal";
    public long Seed { get; set; } = 0;
    public bool RandomSeed { get; set; } = true;
    public double Denoise { get; set; } = 0.35;
    public bool UseLoras { get; set; } = true;
    public List<RefineLora> Loras { get; set; } = new();
    // 模型放大（upscale）
    public string UpscaleModel { get; set; } = "";
    public double Scale { get; set; } = 2.0;
    public int MaxSide { get; set; } = 1536;
    public string UpscaleMethod { get; set; } = "lanczos";

    public Dictionary<string, object?> ToDict() => new()
    {
        ["mode"] = Mode,
        ["checkpoint"] = Checkpoint,
        ["positive"] = Positive,
        ["negative"] = Negative,
        ["steps"] = Steps,
        ["cfg"] = Cfg,
        ["sampler_name"] = SamplerName,
        ["scheduler"] = Scheduler,
        ["seed"] = Seed,
        ["random_seed"] = RandomSeed,
        ["denoise"] = Denoise,
        ["use_loras"] = UseLoras,
        ["loras"] = Loras.Select(l => new Dictionary<string, object?> { ["name"] = l.Name, ["weight"] = l.Weight }).ToList(),
        ["upscale_model"] = UpscaleModel,
        ["scale"] = Scale,
        ["max_side"] = MaxSide,
        ["upscale_method"] = UpscaleMethod,
    };

    public static RefineParams FromJson(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(json) ? "{}" : json);
            return Parse(doc.RootElement, null);
        }
        catch { return new RefineParams(); }
    }

    /// <summary>从请求体 params 对象解析；缺省字段沿用 baseline（为空则用内置默认）。</summary>
    public static RefineParams Parse(JsonElement el, RefineParams? baseline)
    {
        var p = baseline != null ? Clone(baseline) : new RefineParams();
        if (el.ValueKind != JsonValueKind.Object) return p;
        string S(string k, string def) => el.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? def : def;
        bool Has(string k) => el.TryGetProperty(k, out var v) && v.ValueKind != JsonValueKind.Null && v.ValueKind != JsonValueKind.Undefined;
        double D(string k, double def) => el.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out double d) ? d : def;
        int I(string k, int def) => el.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out int i) ? i : def;
        long L(string k, long def) => el.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out long l) ? l : def;
        bool B(string k, bool def) => el.TryGetProperty(k, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False) ? v.GetBoolean() : def;

        if (Has("mode")) p.Mode = S("mode", p.Mode).Trim().ToLowerInvariant();
        if (Has("checkpoint")) p.Checkpoint = S("checkpoint", p.Checkpoint).Trim();
        if (Has("positive")) p.Positive = S("positive", p.Positive);
        if (Has("negative")) p.Negative = S("negative", p.Negative);
        p.Steps = I("steps", p.Steps);
        p.Cfg = D("cfg", p.Cfg);
        if (Has("sampler_name")) p.SamplerName = S("sampler_name", p.SamplerName).Trim();
        if (Has("scheduler")) p.Scheduler = S("scheduler", p.Scheduler).Trim();
        p.Seed = L("seed", p.Seed);
        p.RandomSeed = B("random_seed", p.RandomSeed);
        p.Denoise = D("denoise", p.Denoise);
        p.UseLoras = B("use_loras", p.UseLoras);
        if (el.TryGetProperty("loras", out var larr) && larr.ValueKind == JsonValueKind.Array)
        {
            var list = new List<RefineLora>();
            foreach (var l in larr.EnumerateArray())
            {
                if (l.ValueKind != JsonValueKind.Object) continue;
                string name = l.TryGetProperty("name", out var ne) && ne.ValueKind == JsonValueKind.String ? (ne.GetString() ?? "").Trim() : "";
                double weight = l.TryGetProperty("weight", out var we) && we.ValueKind == JsonValueKind.Number && we.TryGetDouble(out double wd) ? wd : 1.0;
                if (name.Length > 0) list.Add(new RefineLora { Name = name, Weight = Math.Round(weight, 3) });
            }
            p.Loras = list;
        }
        if (Has("upscale_model")) p.UpscaleModel = S("upscale_model", p.UpscaleModel).Trim();
        p.Scale = D("scale", p.Scale);
        p.MaxSide = I("max_side", p.MaxSide);
        if (Has("upscale_method")) p.UpscaleMethod = S("upscale_method", p.UpscaleMethod).Trim();
        return p;
    }

    private static RefineParams Clone(RefineParams b) => new()
    {
        Mode = b.Mode, Checkpoint = b.Checkpoint, Positive = b.Positive, Negative = b.Negative,
        Steps = b.Steps, Cfg = b.Cfg, SamplerName = b.SamplerName, Scheduler = b.Scheduler,
        Seed = b.Seed, RandomSeed = b.RandomSeed, Denoise = b.Denoise, UseLoras = b.UseLoras,
        Loras = b.Loras.Select(l => new RefineLora { Name = l.Name, Weight = l.Weight }).ToList(),
        UpscaleModel = b.UpscaleModel, Scale = b.Scale, MaxSide = b.MaxSide, UpscaleMethod = b.UpscaleMethod,
    };
}

/// <summary>从源图元数据里提取的细化默认值。</summary>
public sealed class SourceDefaults
{
    public bool HasPrompt { get; set; }
    public string Checkpoint { get; set; } = "";
    public string Positive { get; set; } = "";
    public string Negative { get; set; } = "";
    public int Steps { get; set; } = 20;
    public double Cfg { get; set; } = 7.0;
    public string SamplerName { get; set; } = "euler";
    public string Scheduler { get; set; } = "normal";
    public double Denoise { get; set; } = 0.35;
    public List<RefineLora> Loras { get; set; } = new();
}

/// <summary>
/// 细化工作流模板（只用 ComfyUI 核心节点，不依赖第三方插件）：
///   img2img：CheckpointLoaderSimple → (LoraLoader 链) → LoadImage → VAEEncode → KSampler → VAEDecode → SaveImage
///   upscale：LoadImage → UpscaleModelLoader → ImageUpscaleWithModel → ImageScale → SaveImage
/// 与 ComfyGraphBuilder 的「改源图工作流」不同：细化不假设源图工作流结构，模板参数全部来自源图元数据 + 用户确认值。
/// </summary>
public static class RefineGraphBuilder
{
    public const string ModeImg2Img = "img2img";
    public const string ModeUpscale = "upscale";
    public static readonly string[] Modes = { ModeImg2Img, ModeUpscale };
    public const int MinSide = 16;
    public const int MaxOutputSide = 4096;

    public static string ModeLabel(string mode) => mode switch
    {
        ModeImg2Img => "轻量重绘",
        ModeUpscale => "模型放大",
        _ => mode,
    };

    public static string MakeFilenamePrefix(DateTime now, string token) => $"huixia/refine/{now:yyyyMMdd}_{token}";

    public static (int Width, int Height) ComputeUpscaleTarget(int srcW, int srcH, double scale, int maxSide)
    {
        if (srcW <= 0 || srcH <= 0) return (0, 0);
        double factor = Math.Clamp(scale, 1.0, 8.0);
        int cap = Math.Clamp(maxSide, MinSide, MaxOutputSide);
        double maxAfter = Math.Max(srcW, srcH) * factor;
        if (maxAfter > cap) factor = (double)cap / Math.Max(srcW, srcH); // 注意：cap 与边长为 int，必须先转 double 再除
        int Round8(double v) => Math.Max(MinSide, (int)Math.Round(v / 8.0) * 8);
        return (Round8(srcW * factor), Round8(srcH * factor));
    }

    public static JsonObject BuildImg2Img(RefineParams p, string uploadName, string filenamePrefix, out long resolvedSeed)
    {
        var g = new JsonObject();
        int next = 1;
        string Add(string cls, JsonObject inputs)
        {
            string id = (next++).ToString();
            g[id] = new JsonObject { ["class_type"] = cls, ["inputs"] = inputs };
            return id;
        }

        string ckpt = Add("CheckpointLoaderSimple", new JsonObject { ["ckpt_name"] = p.Checkpoint });
        string modelSrc = ckpt, clipSrc = ckpt;
        if (p.UseLoras)
        {
            foreach (var l in p.Loras.Where(x => !string.IsNullOrWhiteSpace(x.Name)))
            {
                string lid = Add("LoraLoader", new JsonObject
                {
                    ["model"] = new JsonArray(modelSrc, 0),
                    ["clip"] = new JsonArray(clipSrc, 1),
                    ["lora_name"] = l.Name,
                    ["strength_model"] = l.Weight,
                    ["strength_clip"] = l.Weight,
                });
                modelSrc = lid;
                clipSrc = lid;
            }
        }

        string pos = Add("CLIPTextEncode", new JsonObject { ["text"] = p.Positive ?? "", ["clip"] = new JsonArray(clipSrc, 1) });
        string neg = Add("CLIPTextEncode", new JsonObject { ["text"] = p.Negative ?? "", ["clip"] = new JsonArray(clipSrc, 1) });
        string load = Add("LoadImage", new JsonObject { ["image"] = uploadName });
        string enc = Add("VAEEncode", new JsonObject { ["pixels"] = new JsonArray(load, 0), ["vae"] = new JsonArray(ckpt, 2) });

        resolvedSeed = p.RandomSeed ? Random.Shared.NextInt64(0, 9_000_000_000_000_000) : Math.Max(0, p.Seed);
        string ks = Add("KSampler", new JsonObject
        {
            ["model"] = new JsonArray(modelSrc, 0),
            ["positive"] = new JsonArray(pos, 0),
            ["negative"] = new JsonArray(neg, 0),
            ["latent_image"] = new JsonArray(enc, 0),
            ["seed"] = resolvedSeed,
            ["steps"] = p.Steps,
            ["cfg"] = p.Cfg,
            ["sampler_name"] = p.SamplerName,
            ["scheduler"] = p.Scheduler,
            ["denoise"] = p.Denoise,
        });
        string dec = Add("VAEDecode", new JsonObject { ["samples"] = new JsonArray(ks, 0), ["vae"] = new JsonArray(ckpt, 2) });
        Add("SaveImage", new JsonObject { ["filename_prefix"] = filenamePrefix, ["images"] = new JsonArray(dec, 0) });
        return g;
    }

    public static JsonObject BuildUpscale(RefineParams p, string uploadName, string filenamePrefix, int srcW, int srcH)
    {
        var (tw, th) = ComputeUpscaleTarget(srcW, srcH, p.Scale, p.MaxSide);
        if (tw <= 0 || th <= 0) { tw = 1024; th = 1024; }
        var g = new JsonObject();
        string load = "1", loader = "2", up = "3", scale = "4", save = "5";
        g[load] = new JsonObject { ["class_type"] = "LoadImage", ["inputs"] = new JsonObject { ["image"] = uploadName } };
        g[loader] = new JsonObject { ["class_type"] = "UpscaleModelLoader", ["inputs"] = new JsonObject { ["model_name"] = p.UpscaleModel } };
        g[up] = new JsonObject
        {
            ["class_type"] = "ImageUpscaleWithModel",
            ["inputs"] = new JsonObject { ["upscale_model"] = new JsonArray(loader, 0), ["image"] = new JsonArray(load, 0) },
        };
        g[scale] = new JsonObject
        {
            ["class_type"] = "ImageScale",
            ["inputs"] = new JsonObject
            {
                ["image"] = new JsonArray(up, 0),
                ["upscale_method"] = p.UpscaleMethod,
                ["width"] = tw,
                ["height"] = th,
                ["crop"] = "disabled",
            },
        };
        g[save] = new JsonObject { ["class_type"] = "SaveImage", ["inputs"] = new JsonObject { ["filename_prefix"] = filenamePrefix, ["images"] = new JsonArray(scale, 0) } };
        return g;
    }

    /// <summary>参数合法性校验（返回错误列表；空列表表示通过）。在线预检还会对照 /object_info 校验枚举与数值范围。</summary>
    public static List<string> ValidateParams(RefineParams p, int srcW, int srcH)
    {
        var errs = new List<string>();
        if (!Modes.Contains(p.Mode)) { errs.Add("不支持的细化模式：" + p.Mode); return errs; }
        if (p.Mode == ModeImg2Img)
        {
            if (string.IsNullOrWhiteSpace(p.Checkpoint)) errs.Add("请选择用于重绘的主模型（checkpoint）");
            if (p.Steps is < 1 or > 150) errs.Add("采样步数 steps 需在 1–150 之间");
            if (double.IsNaN(p.Cfg) || p.Cfg < 0 || p.Cfg > 30) errs.Add("CFG 需在 0–30 之间");
            if (double.IsNaN(p.Denoise) || p.Denoise < 0.05 || p.Denoise > 1.0) errs.Add("重绘幅度 denoise 需在 0.05–1.0 之间");
            if (string.IsNullOrWhiteSpace(p.SamplerName)) errs.Add("缺少采样器 sampler_name");
            if (string.IsNullOrWhiteSpace(p.Scheduler)) errs.Add("缺少调度器 scheduler");
            if ((p.Positive ?? "").Length > 8000) errs.Add("正向提示词过长（上限 8000 字符）");
            if ((p.Negative ?? "").Length > 4000) errs.Add("负向提示词过长（上限 4000 字符）");
            if (p.Loras.Count > 20) errs.Add("LoRA 数量过多（上限 20 个）");
        }
        else
        {
            if (string.IsNullOrWhiteSpace(p.UpscaleModel)) errs.Add("请选择放大模型（UpscaleModelLoader 可选列表为空时请先在 ComfyUI 安装放大模型）");
            if (double.IsNaN(p.Scale) || p.Scale < 1.0 || p.Scale > 4.0) errs.Add("放大倍数 scale 需在 1.0–4.0 之间");
            if (p.MaxSide < 256 || p.MaxSide > MaxOutputSide) errs.Add($"输出长边上限 max_side 需在 256–{MaxOutputSide} 之间");
            if (string.IsNullOrWhiteSpace(p.UpscaleMethod)) errs.Add("缺少缩放方式 upscale_method");
            var (tw, th) = ComputeUpscaleTarget(srcW, srcH, p.Scale, p.MaxSide);
            if (srcW > 0 && srcH > 0 && tw * th > 4096 * 4096) errs.Add($"目标尺寸 {tw}×{th} 过大（上限约 4096×4096），请降低倍数或长边上限");
        }
        return errs;
    }

    /// <summary>从源图 PNG 的 ComfyUI prompt 元数据（优先）或 exif 文本（A1111 / 干净图）提取默认值。</summary>
    public static SourceDefaults ExtractDefaults(string? promptJson, string? exif)
    {
        var d = new SourceDefaults();
        if (!string.IsNullOrWhiteSpace(promptJson))
        {
            try
            {
                using var doc = JsonDocument.Parse(promptJson);
                if (doc.RootElement.ValueKind == JsonValueKind.Object && FillFromPrompt(doc.RootElement, d))
                {
                    d.HasPrompt = true;
                    return d;
                }
            }
            catch { /* 回退 exif */ }
        }
        if (!string.IsNullOrWhiteSpace(exif))
        {
            d.Positive = WorkflowSummary.ComputePositiveFromExif(exif);
            string[] lines = exif.Split('\n');
            string neg = "";
            var negLines = new List<string>();
            bool inNeg = false;
            foreach (string raw in lines)
            {
                string line = raw.TrimEnd('\r');
                if (line.StartsWith("Negative prompt:", StringComparison.OrdinalIgnoreCase))
                {
                    inNeg = true;
                    negLines.Add(line["Negative prompt:".Length..].Trim());
                    continue;
                }
                if (line.StartsWith("Steps:", StringComparison.OrdinalIgnoreCase)) { inNeg = false; break; }
                if (inNeg) negLines.Add(line);
            }
            neg = string.Join("\n", negLines).Trim();
            d.Negative = neg;
            foreach (var (k, v) in WorkflowSummary.ExtractParamsPairs(exif))
            {
                if (k.Equals("Steps", StringComparison.OrdinalIgnoreCase) && int.TryParse(v, out int st)) d.Steps = Math.Clamp(st, 1, 150);
                else if (k.Equals("CFG scale", StringComparison.OrdinalIgnoreCase) && double.TryParse(v, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double cfg)) d.Cfg = cfg;
                else if (k.Equals("Sampler", StringComparison.OrdinalIgnoreCase) && v.Length > 0) d.SamplerName = v;
                else if (k.Equals("Schedule type", StringComparison.OrdinalIgnoreCase) && v.Length > 0) d.Scheduler = v;
            }
        }
        return d;
    }

    private static bool FillFromPrompt(JsonElement root, SourceDefaults d)
    {
        var nodes = new Dictionary<string, (string Cls, JsonElement Inputs)>(StringComparer.Ordinal);
        var order = new List<string>();
        foreach (var prop in root.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            string cls = prop.Value.TryGetProperty("class_type", out var ct) && ct.ValueKind == JsonValueKind.String ? ct.GetString() ?? "" : "";
            if (cls.Length == 0) continue;
            JsonElement inputs = prop.Value.TryGetProperty("inputs", out var inp) && inp.ValueKind == JsonValueKind.Object ? inp : default;
            nodes[prop.Name] = (cls, inputs);
            order.Add(prop.Name);
        }
        if (nodes.Count == 0) return false;

        foreach (string id in order)
        {
            var (cls, inputs) = nodes[id];
            if (inputs.ValueKind != JsonValueKind.Object) continue;
            if (cls is "CheckpointLoaderSimple" or "CheckpointLoader")
            {
                string ck = GetStr(inputs, "ckpt_name");
                if (ck.Length > 0 && d.Checkpoint.Length == 0) d.Checkpoint = ck;
            }
            if (cls is "LoraLoader" or "LoraLoaderModelOnly")
            {
                string ln = GetStr(inputs, "lora_name");
                if (ln.Length > 0)
                {
                    double w = 1.0;
                    if (inputs.TryGetProperty("strength_model", out var we) && we.ValueKind == JsonValueKind.Number) w = we.GetDouble();
                    d.Loras.Add(new RefineLora { Name = ln, Weight = Math.Round(w, 3) });
                }
            }
        }

        string? samplerId = null;
        foreach (string preferred in new[] { "KSampler", "KSamplerAdvanced" })
        {
            samplerId = order.FirstOrDefault(id => nodes[id].Cls == preferred);
            if (samplerId != null) break;
        }
        if (samplerId != null && nodes[samplerId].Inputs.ValueKind == JsonValueKind.Object)
        {
            var si = nodes[samplerId].Inputs;
            int steps = GetInt(si, "steps"); if (steps > 0) d.Steps = Math.Clamp(steps, 1, 150);
            if (si.TryGetProperty("cfg", out var cf) && cf.ValueKind == JsonValueKind.Number) d.Cfg = cf.GetDouble();
            string? sampler = GetStrOrNull(si, "sampler_name"); if (!string.IsNullOrWhiteSpace(sampler)) d.SamplerName = sampler!;
            string? sched = GetStrOrNull(si, "scheduler"); if (!string.IsNullOrWhiteSpace(sched)) d.Scheduler = sched!;
            if (si.TryGetProperty("positive", out var pe)) d.Positive = ResolveText(nodes, pe, 0);
            if (si.TryGetProperty("negative", out var ne)) d.Negative = ResolveText(nodes, ne, 0);
        }
        if (string.IsNullOrWhiteSpace(d.Positive))
        {
            // 没有采样器的残图：找第一个带 text 的 CLIPTextEncode
            string? te = order.FirstOrDefault(id => nodes[id].Cls == "CLIPTextEncode");
            if (te != null) d.Positive = GetStr(nodes[te].Inputs, "text");
        }
        return true;
    }

    private static string ResolveText(Dictionary<string, (string Cls, JsonElement Inputs)> nodes, JsonElement v, int depth)
    {
        if (depth > 10) return "";
        if (v.ValueKind == JsonValueKind.String) return v.GetString() ?? "";
        string? target = v.ValueKind == JsonValueKind.Array && v.GetArrayLength() >= 1 ? v[0].ToString() : null;
        if (target == null || !nodes.TryGetValue(target, out var node) || node.Inputs.ValueKind != JsonValueKind.Object) return "";
        if (node.Inputs.TryGetProperty("text", out var t)) return ResolveText(nodes, t, depth + 1);
        if (node.Inputs.TryGetProperty("text_g", out var tg)) return ResolveText(nodes, tg, depth + 1);
        if (node.Inputs.TryGetProperty("value", out var val)) return ResolveText(nodes, val, depth + 1);
        if (node.Inputs.TryGetProperty("prompt", out var pr)) return ResolveText(nodes, pr, depth + 1);
        return "";
    }

    private static string GetStr(JsonElement obj, string name) => obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() ?? "" : "";
    private static string? GetStrOrNull(JsonElement obj, string name) => obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() : null;
    private static int GetInt(JsonElement obj, string name) => obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out int v) ? v : 0;
}