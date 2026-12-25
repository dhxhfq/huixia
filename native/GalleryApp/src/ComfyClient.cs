using System.Collections.Concurrent;
using System.Net;
using System.Text.Json;

namespace GalleryApp;

/// <summary>
/// ComfyUI HTTP 客户端。本机存在 HTTP_PROXY 环境变量，访问本机 8188 必须 UseProxy=false。
/// 只按具体 class_type 拉取 /object_info/&lt;ClassType&gt;（缓存 30 秒），绝不拉全量 /object_info。
/// </summary>
public sealed class ComfyClient
{
    public const string DefaultOrigin = "http://127.0.0.1:8188";
    private static readonly HttpClient Http = CreateClient();
    private readonly ConcurrentDictionary<string, (DateTime AtUtc, string Json)> _objCache = new(StringComparer.OrdinalIgnoreCase);

    private static HttpClient CreateClient()
    {
        var handler = new HttpClientHandler { UseProxy = false, AllowAutoRedirect = true };
        return new HttpClient(handler) { Timeout = TimeSpan.FromSeconds(8) };
    }

    public static string GetOrigin(GalleryDb db)
    {
        string? saved = db.GetMeta("comfy_origin");
        return NormalizeOrigin(saved ?? DefaultOrigin) ?? DefaultOrigin;
    }

    public static string? NormalizeOrigin(string? origin)
    {
        if (string.IsNullOrWhiteSpace(origin)) return null;
        string s = origin.Trim().TrimEnd('/');
        if (!s.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !s.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
            return null;
        if (!Uri.TryCreate(s, UriKind.Absolute, out var uri)) return null;
        return uri.GetLeftPart(UriPartial.Authority);
    }

    public static void SaveOrigin(GalleryDb db, string origin)
    {
        string? norm = NormalizeOrigin(origin);
        if (norm == null) throw new ArgumentException("ComfyUI 服务地址无效，需形如 http://127.0.0.1:8188");
        db.SetMeta("comfy_origin", norm);
        _ = norm;
    }

    public async Task<(bool Ok, string Json, string Error)> GetRawAsync(string origin, string path)
    {
        try
        {
            using var resp = await Http.GetAsync(origin + path);
            string text = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode) return (false, "", $"HTTP {(int)resp.StatusCode}");
            return (true, text, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
        {
            return (false, "", ex.Message);
        }
    }

    public async Task<object> GetStatusAsync(string origin)
    {
        var sys = await GetRawAsync(origin, "/system_stats");
        if (!sys.Ok)
            return new { online = false, origin, version = "", ram_free_gb = 0, queue_running = 0, queue_pending = 0, queue_remaining = 0, error = "无法连接 ComfyUI：" + sys.Error };

        string version = "";
        double ramFreeGb = 0;
        try
        {
            using var doc = JsonDocument.Parse(sys.Json);
            var s = doc.RootElement.GetProperty("system");
            version = s.TryGetProperty("comfyui_version", out var v) ? v.GetString() ?? "" : "";
            if (s.TryGetProperty("ram_free", out var rf) && rf.ValueKind == JsonValueKind.Number)
                ramFreeGb = Math.Round(rf.GetDouble() / 1024.0 / 1024.0 / 1024.0, 1);
        }
        catch { }

        int running = 0, pending = 0, remaining = 0;
        var q = await GetRawAsync(origin, "/queue");
        if (q.Ok)
        {
            try
            {
                using var qd = JsonDocument.Parse(q.Json);
                if (qd.RootElement.TryGetProperty("queue_running", out var qr) && qr.ValueKind == JsonValueKind.Array) running = qr.GetArrayLength();
                if (qd.RootElement.TryGetProperty("queue_pending", out var qp) && qp.ValueKind == JsonValueKind.Array) pending = qp.GetArrayLength();
            }
            catch { }
        }
        remaining = running + pending;
        return new { online = true, origin, version, ram_free_gb = ramFreeGb, queue_running = running, queue_pending = pending, queue_remaining = remaining, error = "" };
    }

    public async Task<string?> GetObjectInfoAsync(string origin, string classType)
    {
        if (string.IsNullOrWhiteSpace(classType) || classType.Length > 120) return null;
        string key = origin + "|" + classType;
        if (_objCache.TryGetValue(key, out var hit) && (DateTime.UtcNow - hit.AtUtc).TotalSeconds < 30)
            return hit.Json;

        string path = "/object_info/" + Uri.EscapeDataString(classType);
        var r = await GetRawAsync(origin, path);
        if (!r.Ok) return null;
        _objCache[key] = (DateTime.UtcNow, r.Json);
        return r.Json;
    }

    public async Task<(bool Ok, string Json, string Error)> PostPromptAsync(string origin, object body)
    {
        try
        {
            using var content = new StringContent(JsonSerializer.Serialize(body, HttpApiHelpers.JsonOpts), System.Text.Encoding.UTF8, "application/json");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            using var resp = await Http.PostAsync(origin + "/prompt", content, cts.Token);
            string text = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode) return (false, text, $"ComfyUI 返回 HTTP {(int)resp.StatusCode}：{Shorten(text)}");
            return (true, text, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidOperationException)
        {
            return (false, "", "发送失败：" + ex.Message);
        }
    }

    public async Task<string?> GetHistoryAsync(string origin, string promptId)
    {
        if (string.IsNullOrWhiteSpace(promptId) || promptId.Length > 64) return null;
        var r = await GetRawAsync(origin, "/history/" + Uri.EscapeDataString(promptId));
        return r.Ok ? r.Json : null;
    }

    private static string Shorten(string s) => s.Length > 300 ? s[..300] + "…" : s;
}
