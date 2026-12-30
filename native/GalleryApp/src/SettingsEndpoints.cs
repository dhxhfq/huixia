using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 外观偏好与回收站原路径映射接口：原生版端口每次启动随机，原来存 localStorage 的映射/主题重启即丢，
/// 现统一由服务端数据库持久化（GET/POST /api/prefs，GET /api/recycle/origins）。
/// </summary>
public static class SettingsEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, SyncService sync, DirectoryWatcherService? watcher = null)
    {
        routes["GET /api/sync/status"] = async ctx => await WriteJsonAsync(ctx, new
        {
            version = sync.Version,
            last_sync_ms = sync.LastSyncMs,
            watcher = watcher?.StatusSnapshot(),
        });

        routes["GET /api/version"] = async ctx => await WriteJsonAsync(ctx, new
        {
            name = "绘匣",
            version = VersionInfo.Version,
        });

        routes["GET /api/prefs"] = async ctx => await WriteJsonAsync(ctx, ReadPrefs(db));

        routes["POST /api/prefs"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                if (root.TryGetProperty("theme", out var themeEl) && themeEl.ValueKind == JsonValueKind.String)
                {
                    string theme = themeEl.GetString() ?? "";
                    if (theme is not ("light" or "dark")) { await WriteTextAsync(ctx, "theme 仅支持 light 或 dark", 400); return; }
                    db.SetSetting("theme", theme);
                }
                if (root.TryGetProperty("thumb_size", out var sizeEl) && sizeEl.ValueKind == JsonValueKind.Number && sizeEl.TryGetInt32(out int sz))
                {
                    sz = Math.Clamp(sz, 140, 320);
                    db.SetSetting("thumb_size", sz.ToString());
                }
                await WriteJsonAsync(ctx, ReadPrefs(db));
            }
            catch (JsonException)
            {
                await WriteTextAsync(ctx, "请求体不是合法 JSON", 400);
            }
        };

        routes["GET /api/recycle/origins"] = async ctx =>
        {
            var origins = db.GetRecycleOrigins();
            await WriteJsonAsync(ctx, new
            {
                origins = origins.Select(kv => new { recycle_path = kv.Key, origin_path = kv.Value }).ToList(),
            });
        };
    }

    private static object ReadPrefs(GalleryDb db)
    {
        string theme = db.GetSetting("theme", "light");
        if (theme is not ("light" or "dark")) theme = "light";
        int thumbSize = int.TryParse(db.GetSetting("thumb_size", "210"), out int v) ? Math.Clamp(v, 140, 320) : 210;
        return new { theme, thumb_size = thumbSize, recycle_dir = PathSafety.RecycleDir, refined_dir = PathSafety.RefinedDir };
    }
}