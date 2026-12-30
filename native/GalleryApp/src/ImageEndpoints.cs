using System.Diagnostics;
using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 原图库接口（与前端 api.js 契约完全兼容）。永久删除只在页面回收站视图触发并二次确认。
/// </summary>
public static class ImageEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, SyncService sync)
    {
        routes["GET /global_setting"] = async ctx =>
            await WriteJsonAsync(ctx, new { extra_paths = PathSafety.GetGalleryRoots(db).Select(d => new { path = d, types = new[] { "scanned" } }).ToList() });

        routes["GET /db/basic_info"] = async ctx =>
            await WriteJsonAsync(ctx, new { tags = db.GetBasicInfoTags().Select(t => new { id = t.Id, name = t.Name, type = t.Type, count = t.Count }).ToList() });

        routes["GET /db/img_selected_custom_tag"] = async ctx =>
        {
            string imgPath = Query(ctx, "path");
            await WriteJsonAsync(ctx, db.GetImageTags(imgPath).Select(t => new { id = t.Id, name = t.Name, type = t.Type }).ToList());
        };

        routes["GET /image_geninfo"] = async ctx =>
        {
            string giPath = Query(ctx, "path");
            if (!IsAllowedImageFile(db, giPath)) { await WriteTextAsync(ctx, "路径不在允许范围", 404); return; }
            string? exif = db.GetExif(giPath);
            if (string.IsNullOrWhiteSpace(exif) && File.Exists(giPath)) exif = MetadataParser.Parse(giPath).Exif;
            await WriteTextAsync(ctx, exif ?? "", 200);
        };

        routes["GET /image-thumbnail"] = async ctx =>
        {
            string thPath = Query(ctx, "path");
            if (!IsAllowedImageFile(db, thPath)) { await WriteTextAsync(ctx, "图片不在允许范围", 404); return; }
            string sizeStr = Query(ctx, "size", "256x256");
            int maxSide = 256;
            var m = System.Text.RegularExpressions.Regex.Match(sizeStr, @"(\d+)");
            if (m.Success) int.TryParse(m.Groups[1].Value, out maxSide);
            byte[]? thumb = ThumbnailService.GetThumbnail(thPath, maxSide);
            if (thumb == null) { await WriteTextAsync(ctx, "图片不存在或缩略图生成失败", 404); return; }
            await WriteBytesAsync(ctx, thumb, "image/jpeg");
        };

        routes["GET /file"] = async ctx =>
        {
            string fPath = Query(ctx, "path");
            if (!IsAllowedImageFile(db, fPath)) { await WriteTextAsync(ctx, "文件不在允许范围", 404); return; }
            if (!File.Exists(fPath)) { await WriteTextAsync(ctx, "文件不存在", 404); return; }
            byte[] data = await ReadFileSharedAsync(fPath);
            string fmime = Path.GetExtension(fPath).ToLowerInvariant() switch
            {
                ".png" => "image/png",
                ".jpg" or ".jpeg" => "image/jpeg",
                ".webp" => "image/webp",
                ".gif" => "image/gif",
                ".mp4" => "video/mp4",
                _ => "application/octet-stream",
            };
            await WriteBytesAsync(ctx, data, fmime);
        };

        routes["GET /files"] = async ctx =>
        {
            string folder = Query(ctx, "folder_path");
            var list = new List<object>();
            // 只允许列出回收站、已绑定扫描目录或系统托管的细化结果目录，防止通过 folder_path 枚举任意磁盘目录
            if (Directory.Exists(folder) && (PathSafety.IsInRecycle(folder) || PathSafety.IsInBoundDir(db, folder) || PathSafety.IsInRefined(folder)))
            {
                foreach (var fp in Directory.EnumerateFiles(folder).OrderByDescending(File.GetLastWriteTime))
                {
                    var fi = new FileInfo(fp);
                    list.Add(new { name = fi.Name, fullpath = fi.FullName, type = "file", date = fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss") });
                }
            }
            await WriteJsonAsync(ctx, new { files = list });
        };

        Func<HttpListenerContext, Task> syncHandler = async ctx =>
        {
            sync.Sync();
            await WriteJsonAsync(ctx, new { ok = true });
        };
        routes["POST /db/update_image_data"] = syncHandler;
        routes["POST /db/rebuild_index"] = syncHandler;

        routes["POST /db/search_by_substr"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string surstr = GetStr(root, "surstr", "");
            var folders = root.TryGetProperty("folder_paths", out var fpEl) && fpEl.ValueKind == JsonValueKind.Array ? GetStrList(root, "folder_paths") : PathSafety.GetGalleryRoots(db);
            var tags = GetLongList(root, "and_tags");
            int.TryParse(GetStr(root, "cursor", "0"), out int offset);
            int size = GetInt(root, "size", 200);
            if (size <= 0 || size > 1000) size = 200;
            var rows = db.SearchImages(surstr, folders, tags, Math.Max(0, offset), size + 1);
            bool hasNext = rows.Count > size;
            var page = rows.Take(size).Select(f => new { name = f.Name, fullpath = f.Path, type = "file", date = f.Date, size = f.Size }).ToList();
            await WriteJsonAsync(ctx, new
            {
                files = page,
                cursor = new { has_next = hasNext, next = hasNext ? (offset + size).ToString() : "" },
            });
        };

        routes["POST /db/toggle_custom_tag_to_img"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            bool nowActive = db.ToggleCustomTag(GetStr(doc.RootElement, "img_path", ""), GetLong(doc.RootElement, "tag_id", 1));
            await WriteJsonAsync(ctx, new { is_remove = nowActive ? 0 : 1 });
        };

        routes["POST /move_files"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            var root = doc.RootElement;
            var paths = GetStrList(root, "file_paths").Where(p => !string.IsNullOrWhiteSpace(p)).ToList();
            string dest = GetStr(root, "dest", "");
            bool createDest = GetBool(root, "create_dest_folder", true);
            bool continueOnError = GetBool(root, "continue_on_error", false);
            var errors = new List<string>();
            int movedCount = 0;

            if (string.IsNullOrWhiteSpace(dest)) { await WriteTextAsync(ctx, "目标目录不能为空", 400); return; }
            string destFull = PathSafety.Normalize(dest);
            if (destFull.Length == 0) { await WriteTextAsync(ctx, "目标目录路径非法", 400); return; }
            if (!IsAllowedDest(db, destFull))
            {
                await WriteTextAsync(ctx, "目标目录不在允许范围（仅绑定扫描目录或回收站）", 400);
                return;
            }
            // 源路径白名单：只允许移动绑定目录、回收站或系统托管细化目录内的文件，杜绝通过接口搬运任意磁盘文件
            // （目标目录仍只允许绑定目录或回收站，不允许把文件移入细化目录）
            foreach (var src in paths)
            {
                string srcFull = PathSafety.Normalize(src);
                if (srcFull.Length == 0 || !(PathSafety.IsInRecycle(srcFull) || PathSafety.IsInBoundDir(db, srcFull) || PathSafety.IsInRefined(srcFull)))
                {
                    await WriteTextAsync(ctx, $"源文件不在允许范围（仅绑定扫描目录、回收站或细化结果目录）：{Path.GetFileName(src)}", 400);
                    return;
                }
            }
            if (createDest) Directory.CreateDirectory(destFull);
            else if (!Directory.Exists(destFull)) { await WriteTextAsync(ctx, "目标文件夹不存在：" + destFull, 400); return; }

            foreach (var src in paths)
            {
                string srcFull = PathSafety.Normalize(src);
                string dst = Path.Combine(destFull, Path.GetFileName(srcFull));
                try
                {
                    if (!File.Exists(srcFull)) { errors.Add($"文件不存在：{Path.GetFileName(srcFull)}"); if (!continueOnError) break; continue; }
                    if (string.Equals(srcFull, dst, StringComparison.OrdinalIgnoreCase)) continue;
                    if (File.Exists(dst)) throw new IOException("目标位置已有同名文件");
                    File.Move(srcFull, dst);
                    // 移入回收站记录原路径（落库，重启后仍可恢复）；从回收站移回则删除记录
                    if (PathSafety.IsInRecycle(dst)) db.UpsertRecycleOrigin(dst, srcFull);
                    else if (PathSafety.IsInRecycle(srcFull)) db.DeleteRecycleOrigin(srcFull);
                    movedCount++;
                }
                catch (Exception ex)
                {
                    errors.Add($"{Path.GetFileName(srcFull)}：{ex.Message}");
                    if (!continueOnError) break;
                }
            }
            sync.Sync();
            await WriteJsonAsync(ctx, new { errors = errors, moved = movedCount });
        };

        routes["POST /delete_files"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            var paths = GetStrList(doc.RootElement, "file_paths").Where(p => !string.IsNullOrWhiteSpace(p)).ToList();
            // 硬约束：永久删除仅允许回收站目录内的文件（前后端双重护栏，未通过时整批拒绝、不删任何文件）
            foreach (var p in paths)
            {
                string full = PathSafety.Normalize(p);
                if (full.Length == 0 || !PathSafety.IsInRecycle(full))
                {
                    await WriteTextAsync(ctx, $"永久删除仅允许回收站目录内的文件：{Path.GetFileName(p)}", 400);
                    return;
                }
            }
            var errors = new List<string>();
            var deleted = new List<string>();
            foreach (var p in paths)
            {
                string full = PathSafety.Normalize(p);
                try
                {
                    if (File.Exists(full)) { File.Delete(full); deleted.Add(full); }
                }
                catch (Exception ex)
                {
                    errors.Add($"{Path.GetFileName(full)}：{ex.Message}");
                }
            }
            sync.Sync();
            db.PurgeUserMetaForPaths(deleted);
            db.DeleteRecycleOrigins(deleted);
            if (errors.Count > 0)
            {
                await WriteTextAsync(ctx, string.Join("；", errors), 500);
                return;
            }
            await WriteJsonAsync(ctx, new { ok = true, deleted = deleted.Count });
        };

        routes["POST /open_with_default_app"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            string p = GetStr(doc.RootElement, "path", "");
            if (!IsAllowedImageFile(db, p)) { await WriteTextAsync(ctx, "路径不在允许范围", 400); return; }
            if (!File.Exists(p)) { await WriteTextAsync(ctx, "文件不存在：" + p, 400); return; }
            Process.Start(new ProcessStartInfo { FileName = p, UseShellExecute = true });
            await WriteJsonAsync(ctx, new { ok = true });
        };

        routes["POST /open_folder"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            string p = GetStr(doc.RootElement, "path", "");
            if (!(IsAllowedImageFile(db, p) || PathSafety.IsInBoundDir(db, p) || PathSafety.IsInRecycle(p) || PathSafety.IsInRefined(p) || PathSafety.IsInLoraDirs(db, p)))
            {
                await WriteTextAsync(ctx, "路径不在允许范围", 400);
                return;
            }
            if (Directory.Exists(p)) Process.Start("explorer.exe", $"\"{p}\"");
            else if (File.Exists(p)) Process.Start("explorer.exe", $"/select,\"{p}\"");
            else
            {
                string parent = Path.GetDirectoryName(p) ?? "";
                if (Directory.Exists(parent)) Process.Start("explorer.exe", $"\"{parent}\"");
            }
            await WriteJsonAsync(ctx, new { ok = true });
        };
    }

    private static bool IsAllowedImageFile(GalleryDb db, string path) => PathSafety.IsAllowedImageFile(db, path);

    private static bool IsAllowedDest(GalleryDb db, string destFull)
    {
        if (PathSafety.IsInRecycle(destFull) || PathSafety.IsInBoundDir(db, destFull)) return true;
        // 回收站恢复：允许回到回收站记录里的原目录（即使用户已取消绑定该目录）
        foreach (string origin in db.GetRecycleOrigins().Values)
        {
            string parent = Path.GetDirectoryName(origin) ?? "";
            if (parent.Length > 0 && PathSafety.IsSameOrUnder(destFull, parent)) return true;
        }
        return false;
    }

    private static async Task<byte[]> ReadFileSharedAsync(string path)
    {
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        await fs.CopyToAsync(ms);
        return ms.ToArray();
    }
}
