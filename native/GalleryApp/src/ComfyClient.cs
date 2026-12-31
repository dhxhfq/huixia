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
    private const long MaxViewBytes = 256L * 1024 * 1024;
    private static readonly HttpClient Http = CreateClient(TimeSpan.FromSeconds(8));
    private static readonly HttpClient LongHttp = CreateClient(TimeSpan.FromMinutes(3));
    private readonly ConcurrentDictionary<string, (DateTime AtUtc, string Json)> _objCache = new(StringComparer.OrdinalIgnoreCase);

    private static HttpClient CreateClient(TimeSpan timeout)
    {
        var handler = new HttpClientHandler { UseProxy = false, AllowAutoRedirect = true };
        return new HttpClient(handler) { Timeout = timeout };
    }

    /// <summary>origin 是否指向本机回环地址（remote 地址意味着源图上传会离开本机，需要在界面显式提示）。</summary>
    public static bool IsLoopbackOrigin(string origin)
    {
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri)) return false;
        if (uri.IsLoopback) return true;
        string host = uri.Host;
        return host.Equals("127.0.0.1", StringComparison.OrdinalIgnoreCase)
            || host.Equals("localhost", StringComparison.OrdinalIgnoreCase)
            || host.Equals("::1", StringComparison.OrdinalIgnoreCase);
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
            // 界面只展示可执行的结论；底层异常文本（套接字/超时）留在 error_detail 里供排查，不直接抛给用户
            return new { online = false, origin, version = "", ram_free_gb = 0, queue_running = 0, queue_pending = 0, queue_remaining = 0, error_code = "unreachable", error = $"无法连接 ComfyUI（{origin}）", error_detail = sys.Error };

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

    /// <summary>清空指定 origin 的 /object_info 缓存（例如刚上传源图后，LoadImage 的可选文件列表需要刷新）。</summary>
    public void InvalidateObjectCache(string origin)
    {
        string prefix = origin + "|";
        foreach (string key in _objCache.Keys)
            if (key.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) _objCache.TryRemove(key, out _);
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

    /// <summary>上传源图到 ComfyUI 的 input 目录（POST /upload/image，multipart）。同名（内容哈希）覆盖写入，天然去重。</summary>
    public async Task<(bool Ok, string Name, string Error)> UploadImageAsync(string origin, string filePath, string uploadName)
    {
        try
        {
            using var content = new MultipartFormDataContent();
            using var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var fileContent = new StreamContent(fs);
            fileContent.Headers.ContentType = new System.Net.Http.Headers.MediaTypeHeaderValue("image/png");
            content.Add(fileContent, "image", uploadName);
            content.Add(new StringContent("true"), "overwrite");
            content.Add(new StringContent("input"), "type");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(120));
            using var resp = await LongHttp.PostAsync(origin + "/upload/image", content, cts.Token);
            string text = await resp.Content.ReadAsStringAsync();
            if (!resp.IsSuccessStatusCode) return (false, "", $"ComfyUI 返回 HTTP {(int)resp.StatusCode}：{Shorten(text)}");
            string name = uploadName;
            try
            {
                using var doc = JsonDocument.Parse(text);
                string n = doc.RootElement.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
                string sub = doc.RootElement.TryGetProperty("subfolder", out var sEl) ? sEl.GetString() ?? "" : "";
                if (n.Length > 0) name = sub.Length > 0 ? sub.TrimEnd('/') + "/" + n : n;
            }
            catch { }
            return (true, name, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or IOException or InvalidOperationException)
        {
            return (false, "", "上传源图到 ComfyUI 失败：" + ex.Message);
        }
    }

    /// <summary>通过 GET /view 把 ComfyUI 输出图取回本地字节（用于输出目录不在绑定范围时的结果回收）。</summary>
    public async Task<(bool Ok, byte[] Bytes, string Error)> GetViewBytesAsync(string origin, string filename, string subfolder, string type)
    {
        try
        {
            string url = $"{origin}/view?filename={Uri.EscapeDataString(filename)}&subfolder={Uri.EscapeDataString(subfolder)}&type={Uri.EscapeDataString(type)}";
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(120));
            using var resp = await LongHttp.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (!resp.IsSuccessStatusCode) return (false, Array.Empty<byte>(), $"下载输出图失败：HTTP {(int)resp.StatusCode}");
            if (resp.Content.Headers.ContentLength is long len && len > MaxViewBytes) return (false, Array.Empty<byte>(), "输出图超过 256MB 上限");
            using var ms = new MemoryStream();
            using var stream = await resp.Content.ReadAsStreamAsync(cts.Token);
            byte[] buf = new byte[81920];
            int read;
            while ((read = await stream.ReadAsync(buf.AsMemory(0, buf.Length), cts.Token)) > 0)
            {
                if (ms.Length + read > MaxViewBytes) return (false, Array.Empty<byte>(), "输出图超过 256MB 上限");
                ms.Write(buf, 0, read);
            }
            return (true, ms.ToArray(), "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or IOException or InvalidOperationException)
        {
            return (false, Array.Empty<byte>(), "下载输出图失败：" + ex.Message);
        }
    }

    /// <summary>从 ComfyUI 等待队列中删除指定任务（POST /queue {"delete":[prompt_id]}），不影响正在运行的任务。</summary>
    public async Task<(bool Ok, string Error)> DeleteFromQueueAsync(string origin, string promptId)
    {
        try
        {
            using var content = new StringContent(JsonSerializer.Serialize(new { delete = new[] { promptId } }), System.Text.Encoding.UTF8, "application/json");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var resp = await Http.PostAsync(origin + "/queue", content, cts.Token);
            if (!resp.IsSuccessStatusCode) return (false, $"ComfyUI 返回 HTTP {(int)resp.StatusCode}");
            return (true, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidOperationException)
        {
            return (false, "连接 ComfyUI 失败：" + ex.Message);
        }
    }

    /// <summary>中断 ComfyUI 当前正在执行的任务（POST /interrupt）。调用方必须先确认运行中的任务属于本软件。</summary>
    public async Task<(bool Ok, string Error)> InterruptAsync(string origin)
    {
        try
        {
            using var content = new StringContent("{}", System.Text.Encoding.UTF8, "application/json");
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var resp = await Http.PostAsync(origin + "/interrupt", content, cts.Token);
            if (!resp.IsSuccessStatusCode) return (false, $"ComfyUI 返回 HTTP {(int)resp.StatusCode}");
            return (true, "");
        }
        catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException or InvalidOperationException)
        {
            return (false, "连接 ComfyUI 失败：" + ex.Message);
        }
    }

    private static string Shorten(string s) => s.Length > 300 ? s[..300] + "…" : s;
}
