using System.Text.Json;
using System.Text.Json.Nodes;

namespace GalleryApp;

public sealed class GraphBuildOverrides
{
    public string? Positive;
    public string? Negative;
    public int? Steps;
    public double? Cfg;
    public string? SamplerName;
    public string? Scheduler;
    public long? Seed;
    public bool RandomSeed;
    public double? Denoise;
    public int? Width;
    public int? Height;
    public string? ModelName;
    public bool HasLoraOverride;
    public List<(string Name, double Weight)> Loras = new();
}

/// <summary>
/// 从源图或配方的真实 ComfyUI prompt 工作流快照改参数。
/// 只修改/移除已有节点，不凭空捏造跨架构节点结构（避免 CLIP/VAE 不匹配）。
/// </summary>
public static class ComfyGraphBuilder
{
    public static JsonObject? BuildFromRaw(string rawPromptJson, GraphBuildOverrides ov, List<string> warnings)
    {
        JsonObject root;
        try
        {
            if (JsonNode.Parse(rawPromptJson) is not JsonObject parsed) return null;
            root = parsed;
        }
        catch { return null; }

        string? samplerKey = FindSamplerKey(root);
        var (posKey, negKey) = ResolvePromptNodeKeys(root, samplerKey);

        if (ov.Positive != null && posKey != null) SetText(root, posKey, ov.Positive);
        if (ov.Negative != null && negKey != null) SetText(root, negKey, ov.Negative);

        if (samplerKey != null && root[samplerKey]?["inputs"] is JsonObject sinp)
        {
            long seedVal = ov.RandomSeed ? Random.Shared.NextInt64(0, 9_000_000_000_000_000) : (ov.Seed ?? long.MinValue);
            if (sinp.ContainsKey("seed") && seedVal != long.MinValue) sinp["seed"] = seedVal;
            else if (sinp.ContainsKey("noise_seed") && seedVal != long.MinValue) sinp["noise_seed"] = seedVal;

            if (ov.Steps is > 0 && sinp.ContainsKey("steps")) sinp["steps"] = ov.Steps.Value;
            if (ov.Cfg is >= 0 && sinp.ContainsKey("cfg")) sinp["cfg"] = ov.Cfg.Value;
            if (!string.IsNullOrWhiteSpace(ov.SamplerName) && sinp.ContainsKey("sampler_name")) sinp["sampler_name"] = ov.SamplerName;
            if (!string.IsNullOrWhiteSpace(ov.Scheduler) && sinp.ContainsKey("scheduler")) sinp["scheduler"] = ov.Scheduler;
            if (ov.Denoise is >= 0 and <= 1 && sinp.ContainsKey("denoise")) sinp["denoise"] = ov.Denoise.Value;
        }

        string latentKey = FindLatentKey(root);
        if (latentKey != null && root[latentKey]?["inputs"] is JsonObject linp)
        {
            if (ov.Width is >= 8 and <= 16384 && linp.ContainsKey("width")) linp["width"] = ov.Width.Value;
            if (ov.Height is >= 8 and <= 16384 && linp.ContainsKey("height")) linp["height"] = ov.Height.Value;
        }

        if (!string.IsNullOrWhiteSpace(ov.ModelName))
        {
            foreach (string key in SortedKeys(root))
            {
                if (root[key]?["inputs"] is not JsonObject inp) continue;
                if (inp.ContainsKey("unet_name")) { inp["unet_name"] = ov.ModelName.Trim(); break; }
                if (inp.ContainsKey("ckpt_name")) { inp["ckpt_name"] = ov.ModelName.Trim(); break; }
            }
        }

        if (ov.HasLoraOverride) ApplyLoras(root, ov.Loras, warnings);
        return root;
    }

    public static Dictionary<string, object> ExtractInitial(JsonObject root)
    {
        string? samplerKey = FindSamplerKey(root);
        var (posKey, negKey) = ResolvePromptNodeKeys(root, samplerKey);
        JsonObject sinp = samplerKey != null && root[samplerKey]?["inputs"] is JsonObject si ? si : new JsonObject();

        string S(string k) => sinp[k]?.GetValue<string>() ?? "";
        double? N(string k) => sinp[k] is JsonValue v && v.TryGetValue<double>(out double d) ? d : null;

        string width = "", height = "";
        string latentKey = FindLatentKey(root);
        if (latentKey != null && root[latentKey]?["inputs"] is JsonObject li)
        {
            width = li["width"]?.ToJsonString() ?? "";
            height = li["height"]?.ToJsonString() ?? "";
        }

        string modelName = "";
        var loras = new List<object>();
        foreach (string key in SortedKeys(root))
        {
            string cls = root[key]?["class_type"]?.GetValue<string>() ?? "";
            if (root[key]?["inputs"] is not JsonObject inp) continue;
            if (modelName == "")
            {
                if (inp["unet_name"] is JsonValue uv && uv.TryGetValue<string>(out var us)) modelName = us;
                else if (inp["ckpt_name"] is JsonValue cv && cv.TryGetValue<string>(out var cs)) modelName = cs;
            }
            if (cls is "LoraLoader" or "LoraLoaderModelOnly")
            {
                string ln = inp["lora_name"]?.GetValue<string>() ?? "";
                double weight = inp["strength_model"] is JsonValue wv && wv.TryGetValue<double>(out double wd) ? wd : 1.0;
                if (ln.Length > 0) loras.Add(new { name = ln, weight });
            }
        }

        return new Dictionary<string, object>
        {
            ["positive"] = GetText(root, posKey),
            ["negative"] = GetText(root, negKey),
            ["steps"] = N("steps") ?? 20,
            ["cfg"] = N("cfg") ?? 7.0,
            ["sampler_name"] = S("sampler_name"),
            ["scheduler"] = S("scheduler"),
            ["seed"] = N("seed") ?? N("noise_seed") ?? 0,
            ["denoise"] = N("denoise") ?? 1.0,
            ["width"] = int.TryParse(width, out int w) ? w : 0,
            ["height"] = int.TryParse(height, out int h) ? h : 0,
            ["model_name"] = modelName,
            ["loras"] = loras,
            ["sampler_node_id"] = samplerKey ?? "",
        };
    }

    private static void ApplyLoras(JsonObject root, List<(string Name, double Weight)> loras, List<string> warnings)
    {
        var existing = SortedKeys(root).Where(k =>
        {
            string c = root[k]?["class_type"]?.GetValue<string>() ?? "";
            return c is "LoraLoader" or "LoraLoaderModelOnly";
        }).ToList();

        int matched = Math.Min(existing.Count, loras.Count);
        for (int i = 0; i < matched; i++)
        {
            if (root[existing[i]]?["inputs"] is not JsonObject inp) continue;
            string name = loras[i].Name.Trim();
            if (name.Length == 0) continue;
            if (!name.EndsWith(".safetensors", StringComparison.OrdinalIgnoreCase)) name += ".safetensors";
            inp["lora_name"] = name;
            if (inp.ContainsKey("strength_model")) inp["strength_model"] = loras[i].Weight;
            if (inp.ContainsKey("strength_clip")) inp["strength_clip"] = loras[i].Weight;
        }

        // 多出的已有 LoRA 节点：把其下游 model 连线改接到它的上游 model 后移除，避免残留空节点
        for (int i = matched; i < existing.Count; i++)
        {
            string extraKey = existing[i];
            if (root[extraKey]?["inputs"] is not JsonObject einp) continue;
            if (einp["model"] is JsonArray upstreamLink) ReplaceLinks(root, extraKey, upstreamLink);
            root.Remove(extraKey);
        }

        if (loras.Count > existing.Count)
            warnings.Add($"原图/配方只有 {existing.Count} 个 LoRA 节点，已填入前 {matched} 个；多出的 {loras.Count - existing.Count} 个未自动插入（为保持连线结构可靠），如需更多请复制工作流 JSON 到 ComfyUI 手动添加。");
    }

    private static void ReplaceLinks(JsonObject root, string oldKey, JsonArray replacement)
    {
        foreach (var kv in root)
        {
            if (kv.Value?["inputs"] is not JsonObject inp) continue;
            foreach (var inputKv in inp.ToList())
            {
                if (inputKv.Value is JsonArray arr && arr.Count >= 1)
                {
                    string target = arr[0]?.ToJsonString().Trim('"') ?? "";
                    if (target == oldKey) inp[inputKv.Key] = replacement.DeepClone();
                }
            }
        }
    }

    private static string? FindSamplerKey(JsonObject root)
    {
        string[] pref = { "KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", "SamplerCustom" };
        foreach (string p in pref)
            foreach (string k in SortedKeys(root))
                if (root[k]?["class_type"]?.GetValue<string>() == p) return k;
        return SortedKeys(root).FirstOrDefault(k => (root[k]?["class_type"]?.GetValue<string>() ?? "").Contains("Sampler"));
    }

    private static (string?, string?) ResolvePromptNodeKeys(JsonObject root, string? samplerKey)
    {
        string? Follow(string inputName)
        {
            if (samplerKey == null || root[samplerKey]?["inputs"] is not JsonObject si) return null;
            if (si[inputName] is JsonArray arr && arr.Count >= 1)
            {
                string target = arr[0]?.ToJsonString().Trim('"') ?? "";
                if (target.Length > 0 && root[target]?["inputs"] is JsonObject tinp && tinp.ContainsKey("text")) return target;
            }
            return null;
        }

        string? pos = Follow("positive");
        string? neg = Follow("negative");
        var textNodes = SortedKeys(root).Where(k =>
            (root[k]?["class_type"]?.GetValue<string>() ?? "").Contains("TextEncode")
            && root[k]?["inputs"] is JsonObject ti && ti.ContainsKey("text")).ToList();

        pos ??= textNodes.FirstOrDefault();
        neg ??= textNodes.FirstOrDefault(t => t != pos);
        return (pos, neg);
    }

    private static string FindLatentKey(JsonObject root)
    {
        foreach (string k in SortedKeys(root))
        {
            string cls = root[k]?["class_type"]?.GetValue<string>() ?? "";
            if (cls is "EmptyLatentImage" or "EmptySD3LatentImage" or "EmptyHunyuanLatentVideo" && root[k]?["inputs"] is JsonObject inp && inp.ContainsKey("width") && inp.ContainsKey("height"))
                return k;
        }
        foreach (string k in SortedKeys(root))
        {
            string cls = root[k]?["class_type"]?.GetValue<string>() ?? "";
            if (cls.Contains("LatentImage") && root[k]?["inputs"] is JsonObject inp && inp.ContainsKey("width") && inp.ContainsKey("height"))
                return k;
        }
        return "";
    }

    private static string GetText(JsonObject root, string? key) =>
        key != null && root[key]?["inputs"]?["text"] is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";

    private static void SetText(JsonObject root, string key, string text)
    {
        if (root[key]?["inputs"] is JsonObject inp) inp["text"] = text;
    }

    private static List<string> SortedKeys(JsonObject root) => root.Select(kv => kv.Key)
        .OrderBy(k => int.TryParse(k, out int n) ? 0 : 1).ThenBy(k => int.TryParse(k, out int n) ? n : 0).ThenBy(k => k, StringComparer.Ordinal).ToList();
}
