using System.Text.Json;
using System.Text.RegularExpressions;

namespace GalleryApp;

public sealed record ImageParseResult(
    string Exif, List<(string Name, string Type)> Tags, bool IoError,
    int Width = 0, int Height = 0, List<(string Name, double Weight)>? Loras = null,
    string ArchHash = "", string PromptHash = "", string ParamsJson = "{}");

public static partial class MetadataParser
{
    public static ImageParseResult Parse(string path)
    {
        try
        {
            var texts = PngChunkReader.ReadPngTextChunks(path, out int ihdrW, out int ihdrH);
            if (texts.TryGetValue("prompt", out var promptJson) && !string.IsNullOrWhiteSpace(promptJson) && promptJson.TrimStart().StartsWith('{'))
            {
                return BuildFromComfyPrompt(promptJson, ihdrW, ihdrH);
            }
            if (texts.TryGetValue("parameters", out var paramsText) && !string.IsNullOrWhiteSpace(paramsText))
            {
                return BuildFromA1111Text(paramsText, ihdrW, ihdrH);
            }
            var (w0, h0) = PngChunkReader.ReadPngSize(path);
            return new ImageParseResult("", new List<(string, string)>(), false, w0, h0);
        }
        catch (IOException)
        {
            return new ImageParseResult("", new List<(string, string)>(), true);
        }
        catch (UnauthorizedAccessException)
        {
            return new ImageParseResult("", new List<(string, string)>(), true);
        }
        catch (Exception ex)
        {
            AppPaths.Log($"Parse metadata failed for {path}: {ex.Message}");
            return new ImageParseResult("", new List<(string, string)>(), false);
        }
    }

    private static ImageParseResult BuildFromA1111Text(string raw, int w, int h)
    {
        var tags = new List<(string, string)>();
        var mSize = Regex.Match(raw, @"Size:\s*(\d+)x(\d+)");
        if (mSize.Success) tags.Add(($"{mSize.Groups[1].Value} × {mSize.Groups[2].Value}", "size"));
        else if (w > 0 && h > 0) tags.Add(($"{w} × {h}", "size"));
        var mModel = Regex.Match(raw, @"Model:\s*([^,\n]+)");
        if (mModel.Success) tags.Add((mModel.Groups[1].Value.Trim(), "Model"));
        var mSampler = Regex.Match(raw, @"Sampler:\s*([^,\n]+)");
        if (mSampler.Success) tags.Add((mSampler.Groups[1].Value.Trim(), "Sampler"));
        foreach (Match m in Regex.Matches(raw, @"<lora:([^:>]+)", RegexOptions.IgnoreCase))
        {
            tags.Add((CleanLoraTagName(LoraNameFromToken(m.Groups[1].Value)), "lora"));
        }
        var mp = WorkflowSummary.ExtractParamsPairs(raw).ToDictionary(kv => kv.Key, kv => (string?)kv.Value, StringComparer.OrdinalIgnoreCase);
        string paramsJson = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["steps"] = mp.TryGetValue("Steps", out var sv) && double.TryParse(sv, out double stn) ? stn : null,
            ["cfg"] = mp.TryGetValue("CFG scale", out var cv) && double.TryParse(cv, out double cn) ? cn : null,
            ["seed"] = mp.TryGetValue("Seed", out var sdv) && long.TryParse(sdv, out long sdn) ? sdn : null,
            ["sampler"] = mp.TryGetValue("Sampler", out var smv) ? smv ?? "" : "",
            ["scheduler"] = mp.TryGetValue("Schedule type", out var scv) ? scv ?? "" : "",
            ["width"] = w,
            ["height"] = h,
            ["model"] = mp.TryGetValue("Model", out var mmv) ? mmv ?? "" : "",
        });
        return new ImageParseResult(raw, tags, false, w, h, null, "", WorkflowSummary.ComputePromptHash(raw), paramsJson);
    }

    private static ImageParseResult BuildFromComfyPrompt(string json, int ihdrW, int ihdrH)
    {
        using var doc = JsonDocument.Parse(json);
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
            return new ImageParseResult("", new List<(string, string)>(), false);

        var nodes = new Dictionary<string, (string ClassType, JsonElement Inputs)>(StringComparer.Ordinal);
        int order = 0;
        var orderedIds = new List<string>();
        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            if (prop.Value.ValueKind != JsonValueKind.Object) continue;
            if (!prop.Value.TryGetProperty("class_type", out var ctEl) || ctEl.ValueKind != JsonValueKind.String) continue;
            prop.Value.TryGetProperty("inputs", out var inputs);
            if (inputs.ValueKind != JsonValueKind.Object) inputs = default;
            nodes[prop.Name] = (ctEl.GetString() ?? "", inputs);
            orderedIds.Add(prop.Name);
            order++;
        }
        if (nodes.Count == 0) return new ImageParseResult("", new List<(string, string)>(), false);

        string? samplerId = FindNodeId(nodes, orderedIds, "KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", "SamplerCustom");
        string positive = "", negative = "";
        string? samplerName = null, scheduler = null;
        string? steps = null, cfg = null, seed = null;
        int width = 0, height = 0;
        string? modelName = null;
        var loras = new List<(string Stem, double Weight)>();

        if (samplerId != null)
        {
            var inputs = nodes[samplerId].Inputs;
            steps = GetScalarString(nodes, GetPropOrNull(inputs, "steps"));
            cfg = GetScalarString(nodes, GetPropOrNull(inputs, "cfg"));
            seed = GetScalarString(nodes, GetPropOrNull(inputs, "seed")) ?? GetScalarString(nodes, GetPropOrNull(inputs, "noise_seed"));
            samplerName = GetPropString(nodes, inputs, "sampler_name") ?? ResolveNamedInput(nodes, GetPropOrNull(inputs, "sampler"), "sampler_name");
            scheduler = GetPropString(nodes, inputs, "scheduler") ?? ResolveNamedInput(nodes, GetPropOrNull(inputs, "scheduler"), "scheduler");

            positive = ResolveText(nodes, GetPropOrNull(inputs, "positive"), 0);
            negative = ResolveText(nodes, GetPropOrNull(inputs, "negative"), 0);

            CollectModelChain(nodes, GetPropOrNull(inputs, "model"), 0, loras, ref modelName);
            CollectLorasFromSamplerInputs(nodes, inputs, loras);

            var (lw, lh) = ResolveLatentSize(nodes, GetPropOrNull(inputs, "latent_image"), 0);
            width = lw > 0 ? lw : 0;
            height = lh > 0 ? lh : 0;
        }

        if (width <= 0 || height <= 0)
        {
            var latentId = FindNodeId(nodes, orderedIds, "EmptyLatentImage", "EmptySD3LatentImage", "EmptyFlux2LatentImage", "EmptyHunyuanLatentImage");
            if (latentId != null)
            {
                width = GetIntProp(nodes[latentId].Inputs, "width");
                height = GetIntProp(nodes[latentId].Inputs, "height");
            }
        }
        if (width <= 0) width = ihdrW;
        if (height <= 0) height = ihdrH;
        if (string.IsNullOrEmpty(modelName))
        {
            var ckptId = FindNodeId(nodes, orderedIds, "CheckpointLoaderSimple", "CheckpointLoader", "UNETLoader");
            if (ckptId != null)
                modelName = GetPropString(nodes, nodes[ckptId].Inputs, "ckpt_name") ?? GetPropString(nodes, nodes[ckptId].Inputs, "unet_name");
        }
        modelName = ModelStem(modelName);

        // 把链路中的 LoRA 以 <lora:stem:w> 形式附到正向提示词（若提示词里尚未包含）
        foreach (var (stem, weight) in loras)
        {
            string tagText = $"<lora:{stem}:{FormatWeight(weight)}>";
            if (!positive.Contains(tagText, StringComparison.OrdinalIgnoreCase))
            {
                if (!positive.EndsWith(' ') && positive.Length > 0 && positive.TrimEnd().Length > 0) positive = positive.TrimEnd() + " " + tagText;
                else positive = (positive + tagText).Trim();
            }
        }

        var lines = new List<string>();
        positive = positive.Trim();
        negative = negative.Trim();
        if (positive.Length > 0) lines.Add(positive);
        if (negative.Length > 0) lines.Add($"Negative prompt: {negative}");

        var parts = new List<string>();
        if (steps != null) parts.Add($"Steps: {steps}");
        if (!string.IsNullOrWhiteSpace(samplerName))
        {
            parts.Add($"Sampler: {samplerName}");
            if (!string.IsNullOrWhiteSpace(scheduler)) parts.Add($"Schedule type: {scheduler}");
        }
        if (cfg != null) parts.Add($"CFG scale: {cfg}");
        if (seed != null) parts.Add($"Seed: {seed}");
        if (width > 0 && height > 0) parts.Add($"Size: {width}x{height}");
        if (!string.IsNullOrWhiteSpace(modelName)) parts.Add($"Model: {modelName}");
        parts.Add("Source Identifier: ComfyUI");
        if (parts.Count > 0) lines.Add(string.Join(", ", parts));

        var tags = new List<(string, string)>();
        if (width > 0 && height > 0) tags.Add(($"{width} × {height}", "size"));
        if (!string.IsNullOrWhiteSpace(modelName)) tags.Add((modelName!, "Model"));
        if (!string.IsNullOrWhiteSpace(samplerName)) tags.Add((samplerName!, "Sampler"));

        var loraNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (stem, _) in loras)
            loraNames.Add(CleanLoraTagName(stem));
        foreach (var ln in ExtractLoraTagNames(positive))
            loraNames.Add(ln);
        foreach (var ln in loraNames) if (!string.IsNullOrWhiteSpace(ln)) tags.Add((ln, "lora"));

        string paramsJson = JsonSerializer.Serialize(new Dictionary<string, object?>
        {
            ["steps"] = steps != null && double.TryParse(steps, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double stNum) ? stNum : null,
            ["cfg"] = cfg != null && double.TryParse(cfg, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double cNum) ? cNum : null,
            ["seed"] = seed != null && long.TryParse(seed, out long sdNum) ? sdNum : null,
            ["sampler"] = samplerName ?? "",
            ["scheduler"] = scheduler ?? "",
            ["width"] = width,
            ["height"] = height,
            ["model"] = modelName ?? "",
        });
        return new ImageParseResult(string.Join("\n", lines), tags, false, width, height, loras.ToList(),
            WorkflowSummary.ComputeArchHash(json), WorkflowSummary.ComputePromptHash(positive), paramsJson);
    }

    private static JsonElement? GetPropOrNull(JsonElement obj, string name)
    {
        if (obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var el)) return el.Clone();
        return null;
    }

    private static string? FindNodeId(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, List<string> orderedIds, params string[] classTypes)
    {
        foreach (var id in orderedIds)
            if (classTypes.Contains(nodes[id].ClassType)) return id;
        return null;
    }

    private static string? LinkTarget(JsonElement? link)
    {
        if (link == null) return null;
        var el = link.Value;
        if (el.ValueKind == JsonValueKind.Array && el.GetArrayLength() >= 1)
        {
            var first = el[0];
            if (first.ValueKind == JsonValueKind.String) return first.GetString();
            if (first.ValueKind == JsonValueKind.Number) return first.GetInt32().ToString();
        }
        if (el.ValueKind == JsonValueKind.String) return el.GetString();
        return null;
    }

    private static string? GetScalarString(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement? el, int depth = 0)
    {
        if (el == null || depth > 12) return null;
        var v = el.Value;
        if (v.ValueKind == JsonValueKind.Number)
        {
            if (v.TryGetInt64(out long l)) return l.ToString();
            return v.GetDouble().ToString("0.###", System.Globalization.CultureInfo.InvariantCulture);
        }
        if (v.ValueKind == JsonValueKind.String) return v.GetString();
        string? target = LinkTarget(el);
        if (target != null && nodes.TryGetValue(target, out var node) && node.Inputs.ValueKind == JsonValueKind.Object)
        {
            foreach (string k in new[] { "value", "int", "float", "steps", "seed", "noise_seed" })
            {
                var r = GetScalarString(nodes, GetPropOrNull(node.Inputs, k), depth + 1);
                if (r != null) return r;
            }
        }
        return null;
    }

    private static string? GetPropString(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement inputs, string key)
        => GetScalarString(nodes, GetPropOrNull(inputs, key));

    private static string? ResolveNamedInput(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement? link, string propName, int depth = 0)
    {
        string? target = LinkTarget(link);
        if (target == null || depth > 12 || !nodes.TryGetValue(target, out var node)) return null;
        return GetPropString(nodes, node.Inputs, propName) ?? ResolveNamedInput(nodes, GetPropOrNull(node.Inputs, "sampler"), propName, depth + 1);
    }

    private static string ResolveText(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement? linkOrText, int depth)
    {
        if (linkOrText == null || depth > 15) return "";
        var el = linkOrText.Value;
        if (el.ValueKind == JsonValueKind.String) return el.GetString() ?? "";
        string? target = LinkTarget(el);
        if (target == null || !nodes.TryGetValue(target, out var node)) return "";
        var inputs = node.Inputs;

        var textProp = GetPropOrNull(inputs, "text");
        if (textProp != null && textProp.Value.ValueKind == JsonValueKind.String)
            return textProp.Value.GetString() ?? "";
        if (textProp != null)
        {
            string t = ResolveText(nodes, textProp, depth + 1);
            if (!string.IsNullOrEmpty(t)) return t;
        }

        var valueProp = GetPropOrNull(inputs, "value");
        if (valueProp != null)
        {
            string t = ResolveText(nodes, valueProp, depth + 1);
            if (!string.IsNullOrEmpty(t)) return t;
        }

        if (node.ClassType.Contains("Concat", StringComparison.OrdinalIgnoreCase) || GetPropOrNull(inputs, "string_a") != null)
        {
            string a = ResolveText(nodes, GetPropOrNull(inputs, "string_a"), depth + 1);
            string b = ResolveText(nodes, GetPropOrNull(inputs, "string_b"), depth + 1);
            string delim = GetPropString(nodes, inputs, "delimiter") ?? "";
            return string.IsNullOrEmpty(b) ? a : (string.IsNullOrEmpty(a) ? b : a + delim + b);
        }

        foreach (string key in new[] { "prompt", "string", "text_g", "text_l" })
        {
            var p = GetPropOrNull(inputs, key);
            if (p != null)
            {
                string t = ResolveText(nodes, p, depth + 1);
                if (!string.IsNullOrEmpty(t)) return t;
            }
        }
        return "";
    }

    private static void CollectModelChain(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement? modelLink, int depth, List<(string, double)> loras, ref string? modelName)
    {
        string? target = LinkTarget(modelLink);
        if (target == null || depth > 30 || !nodes.TryGetValue(target, out var node)) return;
        var inputs = node.Inputs;
        if (node.ClassType is "LoraLoader" or "LoraLoaderModelOnly")
        {
            string? loraName = GetPropString(nodes, inputs, "lora_name");
            if (!string.IsNullOrWhiteSpace(loraName))
            {
                double weight = 1.0;
                string? wStr = GetPropString(nodes, inputs, "strength_model");
                if (wStr != null) double.TryParse(wStr, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out weight);
                loras.Add((ModelStem(loraName), weight));
            }
        }
        string? ckpt = GetPropString(nodes, inputs, "ckpt_name") ?? GetPropString(nodes, inputs, "unet_name") ?? GetPropString(nodes, inputs, "model_name");
        if (!string.IsNullOrWhiteSpace(ckpt) && string.IsNullOrEmpty(modelName) && !node.ClassType.StartsWith("LoraLoader", StringComparison.Ordinal))
            modelName = ckpt;

        CollectModelChain(nodes, GetPropOrNull(inputs, "model"), depth + 1, loras, ref modelName);
    }

    private static void CollectLorasFromSamplerInputs(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement inputs, List<(string, double)> loras)
    {
        // 部分工作流在自定义节点 inputs 中直接带 lora 字段
        foreach (var prop in inputs.EnumerateObject())
        {
            if (prop.Name.Contains("lora", StringComparison.OrdinalIgnoreCase) && prop.Value.ValueKind == JsonValueKind.String)
            {
                string name = prop.Value.GetString() ?? "";
                if (name.EndsWith(".safetensors", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".gguf", StringComparison.OrdinalIgnoreCase))
                    loras.Add((ModelStem(name), 1.0));
            }
        }
    }

    private static (int, int) ResolveLatentSize(Dictionary<string, (string ClassType, JsonElement Inputs)> nodes, JsonElement? latentLink, int depth)
    {
        string? target = LinkTarget(latentLink);
        if (target == null || depth > 15 || !nodes.TryGetValue(target, out var node)) return (0, 0);
        int w = GetIntProp(node.Inputs, "width");
        int h = GetIntProp(node.Inputs, "height");
        if (w > 0 && h > 0) return (w, h);
        return ResolveLatentSize(nodes, GetPropOrNull(node.Inputs, "latent_image"), depth + 1);
    }

    private static int GetIntProp(JsonElement inputs, string name)
    {
        var el = GetPropOrNull(inputs, name);
        if (el == null) return 0;
        if (el.Value.ValueKind == JsonValueKind.Number && el.Value.TryGetInt32(out int v)) return v;
        return 0;
    }

    private static string ModelStem(string? modelName)
    {
        if (string.IsNullOrWhiteSpace(modelName)) return "";
        string normalized = modelName.Replace('\\', '/');
        int slash = normalized.LastIndexOf('/');
        string file = slash >= 0 ? normalized[(slash + 1)..] : normalized;
        int dot = file.LastIndexOf('.');
        return dot > 0 ? file[..dot] : file;
    }

    internal static HashSet<string> ExtractLoraTagNames(string text)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        if (string.IsNullOrWhiteSpace(text)) return names;
        foreach (Match m in LoraRegex().Matches(text))
        {
            string name = CleanLoraTagName(LoraNameFromToken(m.Groups[1].Value));
            if (name.Length > 0) names.Add(name);
        }
        return names;
    }

    // 只剥离真实权重扩展名，不能对 "foo-1.1_rank16" 这类带版本号的名称用 Path.GetFileNameWithoutExtension，
    // 否则会把 ".1_rank16" 当成扩展名截断成 "foo-1"。
    private static string LoraNameFromToken(string raw)
    {
        string s = (raw ?? "").Trim().Replace('\\', '/');
        int slash = s.LastIndexOf('/');
        if (slash >= 0) s = s[(slash + 1)..];
        foreach (string ext in LoraFileExtensions)
        {
            if (s.EndsWith(ext, StringComparison.OrdinalIgnoreCase)) return s[..^ext.Length];
        }
        return s;
    }

    private static readonly string[] LoraFileExtensions = { ".safetensors", ".ckpt", ".pt", ".bin" };

    internal static string CleanLoraTagName(string s)
    {
        s = s.Replace('-', ' ').Replace('_', ' ');
        return Regex.Replace(s, @"\s+", " ").Trim();
    }

    private static string FormatWeight(double w) => w.ToString("0.##", System.Globalization.CultureInfo.InvariantCulture);

    [GeneratedRegex(@"<lora:([^:>]+)(?::([\d.]+))?>", RegexOptions.IgnoreCase | RegexOptions.Compiled)]
    private static partial Regex LoraRegex();
}
