using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace GalleryApp;

public static class WorkflowSummary
{
    private static readonly string[] SamplerTypes = { "KSampler", "KSamplerAdvanced", "SamplerCustomAdvanced", "SamplerCustom" };

    public static string ComputeArchHash(string promptJson)
    {
        if (string.IsNullOrWhiteSpace(promptJson)) return "";
        try
        {
            using var doc = JsonDocument.Parse(promptJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return "";
            var parts = new List<string>();
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.Value.ValueKind != JsonValueKind.Object) continue;
                if (!prop.Value.TryGetProperty("class_type", out var ct)) continue;
                string cls = ct.GetString() ?? "";
                if (cls.Length == 0) continue;
                parts.Add(cls);
                if (prop.Value.TryGetProperty("inputs", out var inp) && inp.ValueKind == JsonValueKind.Object)
                {
                    foreach (string key in new[] { "ckpt_name", "unet_name", "lora_name", "vae_name" })
                    {
                        if (inp.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String)
                            parts.Add(key + "=" + (v.GetString() ?? ""));
                    }
                }
            }
            parts.Sort(StringComparer.OrdinalIgnoreCase);
            byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("|", parts)));
            return Convert.ToHexString(hash)[..10];
        }
        catch { return ""; }
    }

    public static string ComputePromptHash(string positiveText)
    {
        if (string.IsNullOrWhiteSpace(positiveText)) return "";
        string normalized = System.Text.RegularExpressions.Regex.Replace(positiveText.ToLowerInvariant(), @"\s+", " ").Trim();
        byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(normalized));
        return Convert.ToHexString(hash)[..10];
    }

    public static string ComputePositiveFromExif(string exif)
    {
        if (string.IsNullOrWhiteSpace(exif)) return "";
        string content = exif;
        int stepsAt = content.LastIndexOf("\nSteps:");
        if (stepsAt >= 0) content = content[..stepsAt];
        int negAt = content.IndexOf("Negative prompt:", StringComparison.OrdinalIgnoreCase);
        if (negAt >= 0) content = content[..negAt];
        return content.Trim();
    }

    public static List<(string Key, string Value)> ExtractParamsPairs(string exif)
    {
        var list = new List<(string, string)>();
        if (string.IsNullOrWhiteSpace(exif)) return list;
        int stepsAt = exif.LastIndexOf("\nSteps:");
        string line = stepsAt >= 0 ? exif[(stepsAt + 1)..].Trim() : exif.Split('\n').LastOrDefault(l => l.TrimStart().StartsWith("Steps:"))?.Trim() ?? "";
        if (string.IsNullOrEmpty(line)) return list;
        foreach (var part in line.Split(','))
        {
            string p = part.Trim();
            int colon = p.IndexOf(':');
            if (colon > 0) list.Add((p[..colon].Trim(), p[(colon + 1)..].Trim()));
        }
        return list;
    }

    public static List<object> BuildNodeSummary(string promptJson)
    {
        var list = new List<object>();
        if (string.IsNullOrWhiteSpace(promptJson)) return list;
        try
        {
            using var doc = JsonDocument.Parse(promptJson);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return list;
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.Value.ValueKind != JsonValueKind.Object) continue;
                string cls = prop.Value.TryGetProperty("class_type", out var ct) ? ct.GetString() ?? "" : "";
                var brief = new List<string>();
                if (prop.Value.TryGetProperty("inputs", out var inp) && inp.ValueKind == JsonValueKind.Object)
                {
                    foreach (var ip in inp.EnumerateObject())
                    {
                        if (ip.Value.ValueKind == JsonValueKind.String && ip.Name != "text")
                        {
                            string s = ip.Value.GetString() ?? "";
                            if (s.Length > 80) s = s[..80] + "…";
                            brief.Add($"{ip.Name}={s}");
                        }
                    }
                }
                list.Add(new { id = prop.Name, classType = cls, summary = string.Join("，", brief.Take(4)) });
            }
        }
        catch { }
        return list;
    }

    public static string FindSamplerNode(JsonDocument doc)
    {
        if (doc.RootElement.ValueKind != JsonValueKind.Object) return "";
        foreach (string preferred in SamplerTypes)
        {
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.Value.ValueKind == JsonValueKind.Object
                    && prop.Value.TryGetProperty("class_type", out var ct)
                    && ct.GetString() == preferred) return prop.Name;
            }
        }
        return "";
    }
}
