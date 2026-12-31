using System.Net;
using System.Net.Sockets;
using System.Reflection;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

public sealed class LocalServer
{
    private const string ApiPrefix = "/infinite_image_browsing";
    private const string StaticPrefix = ApiPrefix + "/fe-static/gallery/";
    private static readonly Assembly Assembly = typeof(LocalServer).Assembly;

    private readonly GalleryDb _db;
    private readonly SyncService _sync;
    private readonly Dictionary<string, Func<HttpListenerContext, Task>> _routes = new(StringComparer.OrdinalIgnoreCase);
    private readonly ComfyClient _comfyClient = new();
    private readonly ComfyServiceManager _comfyServices;
    private readonly RefineJobTracker _refineTracker;
    private readonly DirectoryWatcherService _watcher;
    private readonly DuplicateService _duplicates;
    private HttpListener? _listener;
    private CancellationTokenSource _cts = new();
    private int _port;

    public string Origin => $"http://127.0.0.1:{_port}";

    public LocalServer(GalleryDb db, SyncService sync)
    {
        _db = db;
        _sync = sync;
        _comfyServices = new ComfyServiceManager(db);
        _refineTracker = new RefineJobTracker(db);
        _watcher = new DirectoryWatcherService(db, sync);
        _duplicates = new DuplicateService(db);
        ImageEndpoints.Register(_routes, _db, _sync);
        LibraryEndpoints.Register(_routes, _db, _sync, _watcher);
        SettingsEndpoints.Register(_routes, _db, _sync, _watcher);
        LoraAndStatsEndpoints.Register(_routes, _db, _sync);
        RecipeEndpoints.Register(_routes, _db);
        WorkflowExportEndpoints.Register(_routes, _db);
        ComfyEndpoints.Register(_routes, _db, _comfyServices);
        RefineEndpoints.Register(_routes, _db, _refineTracker, _comfyClient);
        OrganizeEndpoints.Register(_routes, _db, _comfyClient, _duplicates);
    }

    public int Start()
    {
        var tcp = new TcpListener(IPAddress.Loopback, 0);
        tcp.Start();
        _port = ((IPEndPoint)tcp.LocalEndpoint).Port;
        tcp.Stop();

        _listener = new HttpListener();
        _listener.Prefixes.Add($"http://127.0.0.1:{_port}/");
        _listener.Start();
        _refineTracker.Start();
        _watcher.Start();
        _ = Task.Run(AcceptLoopAsync);
        return _port;
    }

    public void Stop()
    {
        _watcher.Dispose();
        _refineTracker.Stop();
        try { _cts.Cancel(); } catch { }
        try { _listener?.Stop(); _listener?.Close(); } catch { }
    }

    private async Task AcceptLoopAsync()
    {
        while (!_cts.IsCancellationRequested && _listener != null)
        {
            HttpListenerContext ctx;
            try { ctx = await _listener.GetContextAsync(); }
            catch { break; }
            _ = Task.Run(() => HandleSafeAsync(ctx));
        }
    }

    private async Task HandleSafeAsync(HttpListenerContext ctx)
    {
        try
        {
            await HandleAsync(ctx);
        }
        catch (Exception ex)
        {
            AppPaths.Log($"HTTP error {ctx.Request.HttpMethod} {ctx.Request.Url?.LocalPath}: {ex}");
            try { await WriteTextAsync(ctx, "处理请求失败：" + ex.Message, 500); } catch { }
        }
        finally
        {
            try { ctx.Response.Close(); } catch { }
        }
    }

    private async Task HandleAsync(HttpListenerContext ctx)
    {
        string path = ctx.Request.Url?.LocalPath ?? "/";
        string method = ctx.Request.HttpMethod.ToUpperInvariant();

        ctx.Response.Headers["X-Content-Type-Options"] = "nosniff";
        ctx.Response.Headers["X-Frame-Options"] = "DENY";
        ctx.Response.Headers["Referrer-Policy"] = "no-referrer";
        ctx.Response.Headers["Cross-Origin-Resource-Policy"] = "same-origin";

        // 本地 HTTP 服务防跨站/DNS 重绑定：只接受发往 127.0.0.1/localhost 本端口的请求；
        // 浏览器请求必须同源（无头脚本/curl 不带 Origin 时仍允许本地自动化调用）。
        string? host = ctx.Request.Headers["Host"];
        string expectedHost = $"127.0.0.1:{_port}";
        string altHost = $"localhost:{_port}";
        if (!string.IsNullOrEmpty(host)
            && !host.Equals(expectedHost, StringComparison.OrdinalIgnoreCase)
            && !host.Equals(altHost, StringComparison.OrdinalIgnoreCase))
        {
            await WriteTextAsync(ctx, "Forbidden: invalid Host", 403); return;
        }
        string? originHeader = ctx.Request.Headers["Origin"];
        if (!string.IsNullOrEmpty(originHeader)
            && !originHeader.TrimEnd('/').Equals(Origin, StringComparison.OrdinalIgnoreCase))
        {
            await WriteTextAsync(ctx, "Forbidden: cross-origin request rejected", 403); return;
        }
        string? fetchSite = ctx.Request.Headers["Sec-Fetch-Site"];
        if (!string.IsNullOrEmpty(fetchSite)
            && !fetchSite.Equals("same-origin", StringComparison.OrdinalIgnoreCase)
            && !fetchSite.Equals("none", StringComparison.OrdinalIgnoreCase))
        {
            await WriteTextAsync(ctx, "Forbidden: cross-site request rejected", 403); return;
        }
        bool hasBody = ctx.Request.ContentLength64 > 0;
        if (hasBody && method is not ("GET" or "HEAD"))
        {
            string contentType = ctx.Request.ContentType ?? "";
            if (!contentType.StartsWith("application/json", StringComparison.OrdinalIgnoreCase))
            {
                await WriteTextAsync(ctx, "Unsupported Media Type: expected application/json", 415); return;
            }
            if (ctx.Request.ContentLength64 > 64 * 1024 * 1024)
            {
                await WriteTextAsync(ctx, "Payload Too Large", 413); return;
            }
        }

        if (path == "/favicon.ico")
        {
            byte[]? icon = await ReadResourceAsync("GalleryWeb.icon.png");
            if (icon != null) { await WriteBytesAsync(ctx, icon, "image/png"); return; }
            ctx.Response.StatusCode = 204; return;
        }

        if (path == "/" || path == ApiPrefix || path == ApiPrefix + "/")
        {
            ctx.Response.StatusCode = 302;
            ctx.Response.RedirectLocation = StaticPrefix + "index.html";
            return;
        }

        if (path.StartsWith(StaticPrefix, StringComparison.OrdinalIgnoreCase))
        {
            string rel = path.Substring(StaticPrefix.Length).TrimStart('/');
            if (string.IsNullOrEmpty(rel)) rel = "index.html";
            // 防目录穿越：静态资源只允许映射到已注册的嵌入资源名
            if (rel.Contains("..") || rel.Contains('\\')) { await WriteTextAsync(ctx, "Forbidden", 403); return; }
            string logical = "GalleryWeb." + rel.Replace('/', '.');
            byte[]? bytes = await ReadResourceAsync(logical);
            if (bytes == null) { await WriteTextAsync(ctx, "Not Found", 404); return; }
            string mime = rel switch
            {
                var s when s.EndsWith(".html", StringComparison.OrdinalIgnoreCase) => "text/html; charset=utf-8",
                var s when s.EndsWith(".css", StringComparison.OrdinalIgnoreCase) => "text/css; charset=utf-8",
                var s when s.EndsWith(".js", StringComparison.OrdinalIgnoreCase) => "text/javascript; charset=utf-8",
                var s when s.EndsWith(".png", StringComparison.OrdinalIgnoreCase) => "image/png",
                _ => "application/octet-stream",
            };
            ctx.Response.Headers["Cache-Control"] = "no-cache";
            await WriteBytesAsync(ctx, bytes, mime);
            return;
        }

        string sub = path.StartsWith(ApiPrefix, StringComparison.OrdinalIgnoreCase)
            ? path.Substring(ApiPrefix.Length)
            : path;

        ctx.Response.Headers["Cache-Control"] = "no-store";
        if (_routes.TryGetValue(method + " " + sub, out var handler))
        {
            await handler(ctx);
            return;
        }

        await WriteTextAsync(ctx, "Not Found: " + sub, 404);
    }

    private static async Task<byte[]?> ReadResourceAsync(string name)
    {
        using var stream = Assembly.GetManifestResourceStream(name);
        if (stream == null) return null;
        using var ms = new MemoryStream();
        await stream.CopyToAsync(ms);
        return ms.ToArray();
    }
}
