using System.Net;
using Microsoft.VisualBasic.FileIO;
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

        routes["POST /api/loras/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            var root = doc.RootElement;
            var requested = GetStrList(root, "paths")
                .Where(p => !string.IsNullOrWhiteSpace(p))
                .Select(PathSafety.Normalize)
                .Where(p => p.Length > 0)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();
            bool confirmed = GetBool(root, "confirmed", false);

            if (requested.Count == 0)
            {
                await WriteTextAsync(ctx, "请选择要删除的 LoRA 权重文件", 400);
                return;
            }
            if (requested.Count > 100)
            {
                await WriteTextAsync(ctx, "单次最多删除 100 个 LoRA 文件", 400);
                return;
            }

            // 所有路径先完成白名单、扩展名和文件状态校验，避免前几个已进回收站后才发现非法路径。
            var targets = new List<string>();
            foreach (string full in requested)
            {
                if (!PathSafety.IsInLoraDirs(db, full))
                {
                    await WriteTextAsync(ctx, $"权重文件不在允许的 LoRA 目录内：{Path.GetFileName(full)}", 403);
                    return;
                }
                if (!full.EndsWith(".safetensors", StringComparison.OrdinalIgnoreCase))
                {
                    await WriteTextAsync(ctx, $"仅允许删除 .safetensors 权重文件：{Path.GetFileName(full)}", 400);
                    return;
                }
                if (Directory.Exists(full))
                {
                    await WriteTextAsync(ctx, $"目标是目录而不是权重文件：{Path.GetFileName(full)}", 400);
                    return;
                }
                if (!File.Exists(full))
                {
                    await WriteTextAsync(ctx, $"权重文件不存在：{Path.GetFileName(full)}", 404);
                    return;
                }
                targets.Add(full);
            }

            if (!confirmed)
            {
                await WriteJsonAsync(ctx, new
                {
                    requires_confirm = true,
                    scope = "lora_weights_only",
                    deletes_images = false,
                    count = targets.Count,
                    files = targets.Select(p => new { path = p, name = Path.GetFileName(p), size = new FileInfo(p).Length }),
                });
                return;
            }

            var deleted = new List<string>();
            var errors = new List<string>();
            foreach (string full in targets)
            {
                try
                {
                    // 删除前再校验一次白名单与扩展名（防预检后路径被替换）；本接口只处理 .safetensors，
                    // 绝不触碰图片索引、缩略图、图片标签、使用统计或 lora_meta。
                    if (!PathSafety.IsInLoraDirs(db, full)
                        || !full.EndsWith(".safetensors", StringComparison.OrdinalIgnoreCase)
                        || !File.Exists(full))
                    {
                        errors.Add($"{Path.GetFileName(full)}：路径或文件状态已变化，已跳过");
                        continue;
                    }
                    // 走 Windows 系统回收站而不是永久删除；用户仍可在资源管理器回收站中还原。
                    FileSystem.DeleteFile(
                        full,
                        UIOption.OnlyErrorDialogs,
                        RecycleOption.SendToRecycleBin,
                        UICancelOption.ThrowException);
                    deleted.Add(full);
                }
                catch (OperationCanceledException)
                {
                    errors.Add($"{Path.GetFileName(full)}：已取消");
                }
                catch (Exception ex)
                {
                    errors.Add($"{Path.GetFileName(full)}：{ex.Message}");
                }
            }

            if (deleted.Count > 0)
            {
                string names = string.Join("; ", deleted.Take(10).Select(p => Path.GetFileName(p) ?? p));
                string more = deleted.Count > 10 ? $"; +{deleted.Count - 10} more" : "";
                AppPaths.Log($"LoRA weights moved to recycle bin: count={deleted.Count}, files=[{names}{more}]; scope=lora_weights_only, images_deleted=0");
            }
            if (errors.Count > 0)
            {
                string firstErrors = string.Join("; ", errors.Take(3));
                AppPaths.Log($"LoRA weight delete errors: count={errors.Count}, first=[{firstErrors}]");
            }

            await WriteJsonAsync(ctx, new
            {
                ok = errors.Count == 0,
                scope = "lora_weights_only",
                images_deleted = 0,
                history_preserved = true,
                deleted_count = deleted.Count,
                deleted,
                errors,
            });
        };

        routes["GET /api/analytics"] = async ctx =>
        {
            await WriteJsonAsync(ctx, LoraAndStatsService.BuildAnalytics(db));
        };
    }
}
