using System.Net;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

public static class LoraAndStatsEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, SyncService sync)
    {
        routes["GET /api/loras"] = async ctx =>
        {
            var list = LoraAndStatsService.BuildLoraLibrary(db);
            await WriteJsonAsync(ctx, new { loras = list, lora_dirs = db.GetLoraDirs() });
        };

        routes["GET /api/loras/header"] = async ctx =>
        {
            string p = Query(ctx, "path");
            if (string.IsNullOrWhiteSpace(p) || !File.Exists(p)) { await WriteTextAsync(ctx, "权重文件不存在", 404); return; }
            if (!PathSafety.IsInLoraDirs(db, p)) { await WriteTextAsync(ctx, "权重文件不在允许的 LoRA 目录内", 403); return; }
            if (!p.EndsWith(".safetensors", StringComparison.OrdinalIgnoreCase)) { await WriteTextAsync(ctx, "仅支持读取 .safetensors 文件", 400); return; }
            var meta = SafetensorsReader.ReadHeaderMetadata(p);
            await WriteJsonAsync(ctx, new { path = p, metadata = meta });
        };

        routes["POST /api/loras/save"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var r = doc.RootElement;
                db.SaveLoraMeta(
                    GetStr(r, "key"), GetStr(r, "alias"), GetStr(r, "trigger_words"), GetStr(r, "notes"),
                    GetBool(r, "favorite", false), GetStr(r, "cover_path"), GetStr(r, "tags_text"));
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["GET /api/analytics"] = async ctx =>
        {
            await WriteJsonAsync(ctx, LoraAndStatsService.BuildAnalytics(db));
        };
    }
}
