using System.Text.Json;
using System.Text.Json.Nodes;

namespace GalleryApp;

public sealed record PreflightReport(bool Ok, List<string> Issues, List<string> Warnings, List<string> CheckedNodes);

/// <summary>
/// 对照 ComfyUI 在线 /object_info/&lt;ClassType&gt; 做真实预检：节点类是否存在、必填连接是否缺失、
/// 下拉枚举值与模型/LoRA 文件名是否在可选列表中、数值范围是否合法。
/// </summary>
public static class ComfyPreflight
{
    private static readonly HashSet<string> LinkTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        "MODEL", "CLIP", "VAE", "CONDITIONING", "LATENT", "IMAGE", "MASK", "SAMPLER", "SIGMAS",
        "GUIDER", "NOISE", "UPSCALE_MODEL", "CONTROL_NET", "STYLE_MODEL", "GLIGEN", "HOOKS", "CLIP_VISION",
    };

    /// <param name="deferredUploads">
/// 即将上传但尚未写入 ComfyUI input 目录的源图文件名（如远程 ComfyUI 在用户确认前不预上传）。
/// 预检时对 LoadImage 的 image 下拉枚举跳过这些值，其余节点/参数照常校验。
/// </param>
    public static async Task<PreflightReport> RunAsync(ComfyClient client, string origin, JsonObject graph, IReadOnlyCollection<string>? deferredUploads = null)
    {
        var issues = new List<string>();
        var warnings = new List<string>();
        var checkedNodes = new List<string>();

        if (graph.Count == 0) { issues.Add("工作流为空（没有任何节点）"); return new PreflightReport(false, issues, warnings, checkedNodes); }
        if (graph.Count > 500) { issues.Add($"节点数量异常（{graph.Count} 个），超出单次任务合理上限"); return new PreflightReport(false, issues, warnings, checkedNodes); }

        var sys = await client.GetRawAsync(origin, "/system_stats");
        if (!sys.Ok)
        {
            // 预检失败原因只给结论与下一步，底层异常文本不进界面
            issues.Add($"无法连接 ComfyUI（{origin}）。请确认 ComfyUI 已启动，或在设置里检查服务地址。");
            return new PreflightReport(false, issues, warnings, checkedNodes);
        }

        bool hasOutput = false;
        foreach (string nodeId in graph.Select(kv => kv.Key))
        {
            JsonNode? node = graph[nodeId];
            string cls = node?["class_type"]?.GetValue<string>() ?? "";
            JsonNode? inputs = node?["inputs"];
            string label = $"节点 {nodeId}（{cls}）";

            if (string.IsNullOrWhiteSpace(cls))
            {
                issues.Add($"{label} 缺少 class_type");
                continue;
            }
            if (cls is "SaveImage" or "PreviewImage" or "SaveImageWebsocket" or "SaveAnimatedWEBP" or "VHS_VideoCombine")
                hasOutput = true;

            string? infoJson = await client.GetObjectInfoAsync(origin, cls);
            if (infoJson == null)
            {
                issues.Add($"{label} 的节点定义无法从 ComfyUI 获取（/object_info/{cls} 请求失败）");
                continue;
            }

            JsonNode? infoRoot = JsonNode.Parse(infoJson);
            if (infoRoot?[cls] is not JsonObject info || info.Count == 0)
            {
                issues.Add($"{label} 节点类型在当前 ComfyUI 中不存在或未安装插件");
                continue;
            }
            checkedNodes.Add($"{cls}#{nodeId}");

            JsonObject? required = info["input"]?["required"] as JsonObject;
            if (required != null)
            {
                foreach (var req in required)
                {
                    string key = req.Key;
                    JsonNode? spec = req.Value;
                    JsonNode? val = (inputs as JsonObject)?[key];
                    bool isLink = val is JsonArray arr && arr.Count >= 2;

                    if (val == null || (val is JsonValue jv && jv.GetValueKind() == JsonValueKind.Null))
                    {
                        string typeName = spec is JsonArray sa && sa.Count > 0 ? sa[0]?.ToString() ?? "" : "";
                        if (LinkTypes.Contains(typeName)) issues.Add($"{label} 缺少必填连线输入「{key}」（类型 {typeName}）");
                        else issues.Add($"{label} 缺少必填参数「{key}」");
                        continue;
                    }
                    if (isLink) continue;
                    bool deferred = deferredUploads is { Count: > 0 } && cls == "LoadImage" && key == "image"
                        && val is JsonValue dv && dv.TryGetValue<string>(out string? dvName) && deferredUploads.Contains(dvName);
                    CheckValueAgainstSpec(label, key, val, spec, issues, deferred);
                }
            }

            if (inputs is JsonObject inputObj)
            {
                foreach (var kv in inputObj)
                {
                    if (kv.Value is JsonArray la && la.Count >= 2 && la[0] is JsonValue lid)
                    {
                        string target = lid.ToJsonString().Trim('"');
                        if (!graph.ContainsKey(target)) issues.Add($"{label} 的输入「{kv.Key}」连线指向不存在的节点 #{target}");
                    }
                }
            }
        }

        if (!hasOutput) warnings.Add("工作流中没有检测到 SaveImage / PreviewImage 等保存输出节点，出图后可能无法自动收集到图片文件。");
        return new PreflightReport(issues.Count == 0, issues, warnings, checkedNodes);
    }

    private static void CheckValueAgainstSpec(string label, string key, JsonNode val, JsonNode? spec, List<string> issues, bool skipEnumCheck = false)
    {
        if (spec is not JsonArray sa || sa.Count == 0) return;
        JsonNode? first = sa[0];

        // 组合下拉框：[ [option1, option2...], { optional metadata } ]
        if (first is JsonArray options)
        {
            if (skipEnumCheck) return;
            string actual = ScalarText(val);
            if (options.Count == 0)
            {
                issues.Add($"{label} 参数「{key}」当前可选列表为空（值 {actual}）：ComfyUI 对应目录/插件未提供可选项");
                return;
            }
            bool found = options.Any(o => OptionEquals(o, val));
            if (!found)
            {
                string sample = string.Join("、", options.Take(4).Select(o => o?.ToString() ?? ""));
                issues.Add($"{label} 参数「{key}」值「{actual}」不在当前 ComfyUI 可选列表中（共 {options.Count} 项，例如：{sample}…）");
            }
            return;
        }

        // 基础标量类型："INT" / "FLOAT" 带可选 min/max
        string scalarType = first?.GetValue<string>() ?? "";
        if ((scalarType == "INT" || scalarType == "FLOAT") && sa.Count > 1 && sa[1] is JsonObject opts)
        {
            if (double.TryParse(ScalarText(val), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out double num))
            {
                double? min = opts["min"] is JsonValue mn && mn.TryGetValue<double>(out double mnV) ? mnV : null;
                double? max = opts["max"] is JsonValue mx && mx.TryGetValue<double>(out double mxV) ? mxV : null;
                if (min.HasValue && num < min.Value) issues.Add($"{label} 参数「{key}」={num} 小于允许最小值 {min.Value}");
                if (max.HasValue && num > max.Value) issues.Add($"{label} 参数「{key}」={num} 大于允许最大值 {max.Value}");
            }
            else
            {
                issues.Add($"{label} 参数「{key}」值「{ScalarText(val)}」不是有效数值");
            }
        }
    }

    private static bool OptionEquals(JsonNode? opt, JsonNode val)
    {
        if (opt == null) return false;
        if (opt.ToJsonString() == val.ToJsonString()) return true;
        string os = opt.ToString(), vs = ScalarText(val);
        if (os == vs) return true;
        if (double.TryParse(os, out double od) && double.TryParse(vs, out double vd)) return Math.Abs(od - vd) < 1e-9;
        return false;
    }

    private static string ScalarText(JsonNode val) => val is JsonValue ? val.ToJsonString().Trim('"') : val.ToJsonString();
}
