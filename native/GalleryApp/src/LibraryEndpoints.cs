using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>
/// 管理系统接口：高级检索分页、文件夹树、评分/状态/备注/自定义标签、虚拟相册、绑定目录增删。
/// 所有参数校验失败统一返回 HTTP 400 + 中文原因，由前端弹层/错误条显示。
/// </summary>
public static class LibraryEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db, SyncService sync, DirectoryWatcherService? watcher = null)
    {
        routes["POST /api/search"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            var q = new SearchQuery
            {
                Keyword = GetStr(root, "keyword", ""),
                FolderPaths = GetStrList(root, "folder_paths").Count > 0 ? GetStrList(root, "folder_paths") : PathSafety.GetGalleryRoots(db),
                Folder = GetStr(root, "folder", ""),
                CollectionId = root.TryGetProperty("collection_id", out var cidEl) && cidEl.ValueKind == JsonValueKind.Number && cidEl.TryGetInt64(out long cid) ? cid : null,
                AndTagIds = GetLongList(root, "and_tags"),
                NotTagIds = GetLongList(root, "not_tags"),
                Statuses = GetIntList(root, "statuses"),
                Ratings = GetIntList(root, "ratings"),
                DateFrom = GetStr(root, "date_from", ""),
                DateTo = GetStr(root, "date_to", ""),
                MinPixels = GetLong(root, "min_pixels", 0),
                FavoriteOnly = GetBool(root, "favorite_only", false),
                Sort = GetStr(root, "sort", "newest"),
                ArchHash = GetStr(root, "arch_hash", ""),
                PromptHash = GetStr(root, "prompt_hash", ""),
                LoraName = GetStr(root, "lora_name", ""),
                Offset = Math.Max(0, GetInt(root, "offset", 0)),
                Limit = Math.Clamp(GetInt(root, "limit", 200), 1, 200),
            };
            // 即便前端显式传入 folder_paths，也强制限定在图库扫描根目录内（已绑定目录 + 系统托管细化目录；未传则取全部）
            var galleryRoots = PathSafety.GetGalleryRoots(db);
            q.FolderPaths = FilterToBound(q.FolderPaths, galleryRoots);
            if (q.FolderPaths.Count == 0 && string.IsNullOrEmpty(q.Folder)) q.FolderPaths = galleryRoots;

            var res = db.SearchAdvanced(q);
            var files = res.Items.Select(ToFileDto).ToList();
            await WriteJsonAsync(ctx, new
            {
                files,
                total = res.Total,
                offset = q.Offset,
                limit = q.Limit,
                has_more = q.Offset + files.Count < res.Total,
            });
        };

        routes["POST /api/grouped_search"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            JsonElement root = doc.RootElement;
            string groupBy = GetStr(root, "group_by", "lora");
            if (groupBy is not ("lora" or "arch" or "prompt")) { await WriteTextAsync(ctx, "group_by 仅支持 lora/arch/prompt", 400); return; }
            var q = new SearchQuery
            {
                Keyword = GetStr(root, "keyword", ""),
                FolderPaths = FilterToBound(GetStrList(root, "folder_paths").Count > 0 ? GetStrList(root, "folder_paths") : PathSafety.GetGalleryRoots(db), PathSafety.GetGalleryRoots(db)),
                Folder = GetStr(root, "folder", ""),
                CollectionId = root.TryGetProperty("collection_id", out var cidEl) && cidEl.ValueKind == JsonValueKind.Number && cidEl.TryGetInt64(out long cid) ? cid : null,
                AndTagIds = GetLongList(root, "and_tags"),
                NotTagIds = GetLongList(root, "not_tags"),
                Statuses = GetIntList(root, "statuses"),
                Ratings = GetIntList(root, "ratings"),
                DateFrom = GetStr(root, "date_from", ""),
                DateTo = GetStr(root, "date_to", ""),
                MinPixels = GetLong(root, "min_pixels", 0),
                FavoriteOnly = GetBool(root, "favorite_only", false),
                Sort = GetStr(root, "sort", "newest"),
            };
            if (q.FolderPaths.Count == 0 && string.IsNullOrEmpty(q.Folder)) q.FolderPaths = PathSafety.GetGalleryRoots(db);
            var groups = db.GetGroupedSearch(q, groupBy);
            await WriteJsonAsync(ctx, new
            {
                groups = groups.Select(g => new
                {
                    key = g.Key, title = g.Title, hash = g.Hash, total = g.Total, filter_mode = g.FilterMode,
                    files = g.Items.Select(ToFileDto).ToList(),
                }).ToList(),
            });
        };

        routes["POST /api/favorites/batch"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                bool active = GetStr(doc.RootElement, "op", "add") != "remove";
                db.BatchSetFavorite(GetStrList(doc.RootElement, "paths"), active);
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["GET /api/folders"] = async ctx =>
        {
            var rows = db.GetFolderCounts();
            await WriteJsonAsync(ctx, new { folders = rows.Select(r => new { path = r.Folder, count = r.Count }).ToList() });
        };

        routes["GET /api/asset_detail"] = async ctx =>
        {
            string path = Query(ctx, "path");
            var (rating, status, comment) = db.GetAssetMeta(path);
            var tags = db.GetImageTags(path);
            var cols = db.GetCollectionsOfImage(path);
            await WriteJsonAsync(ctx, new
            {
                rating, status, comment,
                user_tags = tags.Where(t => t.Type == "user_tag").Select(t => t.Name).ToList(),
                all_tags = tags.Select(t => new { id = t.Id, name = t.Name, type = t.Type }).ToList(),
                collections = cols.Select(c => new { id = c.Id, name = c.Name }).ToList(),
            });
        };

        routes["POST /api/asset_meta"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                var paths = GetStrList(root, "paths");
                int? rating = root.TryGetProperty("rating", out var rEl) && rEl.ValueKind == JsonValueKind.Number ? GetInt(root, "rating", 0) : null;
                int? status = root.TryGetProperty("status", out var sEl) && sEl.ValueKind == JsonValueKind.Number ? GetInt(root, "status", 0) : null;
                string? comment = root.TryGetProperty("comment", out var cEl) && cEl.ValueKind == JsonValueKind.String ? cEl.GetString() : null;
                db.UpdateAssetMeta(paths, rating, status, comment);
                await WriteJsonAsync(ctx, new { ok = true, updated = paths.Count });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/user_tags/batch"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                db.BatchUserTags(GetStrList(root, "paths"), GetStr(root, "tag", ""), GetStr(root, "op", "add"));
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["GET /api/collections"] = async ctx =>
        {
            var list = db.GetCollections();
            await WriteJsonAsync(ctx, new { collections = list.Select(c => new { id = c.Id, name = c.Name, note = c.Note, count = c.Count }).ToList() });
        };

        routes["POST /api/collections/create"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                long id = db.CreateCollection(GetStr(doc.RootElement, "name", ""), GetStr(doc.RootElement, "note", ""));
                await WriteJsonAsync(ctx, new { ok = true, id });
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
            {
                await WriteTextAsync(ctx, ex.Message, 400);
            }
        };

        routes["POST /api/collections/update"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                db.UpdateCollection(GetLong(doc.RootElement, "id", 0), GetStr(doc.RootElement, "name", ""), GetStr(doc.RootElement, "note", ""));
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Microsoft.Data.Sqlite.SqliteException)
            {
                await WriteTextAsync(ctx, ex.Message, 400);
            }
        };

        routes["POST /api/collections/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            db.DeleteCollection(GetLong(doc.RootElement, "id", 0));
            await WriteJsonAsync(ctx, new { ok = true });
        };

        routes["POST /api/collections/items"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var root = doc.RootElement;
                db.ModifyCollectionItems(GetLong(root, "collection_id", 0), GetStrList(root, "paths"), GetStr(root, "op", "add"));
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
            {
                await WriteTextAsync(ctx, ex.Message, 400);
            }
        };

        routes["POST /api/settings/bound_dirs"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                string p = GetStr(doc.RootElement, "path", "").Trim();
                string op = GetStr(doc.RootElement, "op", "add");
                if (string.IsNullOrWhiteSpace(p)) throw new ArgumentException("目录路径不能为空");
                string full = Path.GetFullPath(p).TrimEnd('\\', '/');
                if (PathSafety.IsSameOrUnder(full, PathSafety.RecycleDir))
                    throw new ArgumentException("回收站目录不能加入图库扫描范围");
                if (PathSafety.IsInRefined(full))
                    throw new ArgumentException("细化结果目录由绘匣自动管理，无需手动绑定");
                var dirs = db.GetBoundDirs().ToList();
                if (op == "add")
                {
                    if (!Directory.Exists(full)) throw new ArgumentException("目录在磁盘上不存在：" + full);
                    if (!dirs.Contains(full, StringComparer.OrdinalIgnoreCase)) dirs.Add(full);
                }
                else if (op == "remove")
                {
                    dirs.RemoveAll(d => string.Equals(d, full, StringComparison.OrdinalIgnoreCase));
                    if (dirs.Count == 0) throw new ArgumentException("至少保留一个扫描目录（否则相册将没有任何来源）");
                }
                else throw new ArgumentException("op 仅支持 add 或 remove");
                db.UpdateBoundDirs(dirs);
                watcher?.Refresh();
                sync.Sync();
                await WriteJsonAsync(ctx, new { ok = true, bound_dirs = db.GetBoundDirs() });
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
            {
                await WriteTextAsync(ctx, ex.Message, 400);
            }
        };
    }

    internal static object ToFileDto(ImageRow f) => new
    {
        name = f.Name, fullpath = f.Path, type = "file", date = f.Date, size = f.Size,
        width = f.Width, height = f.Height, rating = f.Rating, status = f.Status, comment = f.Comment,
        favorite = f.Favorite, arch_hash = f.ArchHash, prompt_hash = f.PromptHash, user_tags = f.UserTags,
    };

    private static List<string> FilterToBound(List<string> requested, List<string> boundDirs)
    {
        var clean = new List<string>();
        foreach (string req in requested)
        {
            if (string.IsNullOrWhiteSpace(req)) continue;
            string full = Path.GetFullPath(req).TrimEnd('\\', '/');
            foreach (string b in boundDirs)
            {
                string nb = b.TrimEnd('\\', '/');
                if (full.Equals(nb, StringComparison.OrdinalIgnoreCase) || full.StartsWith(nb + "\\", StringComparison.OrdinalIgnoreCase))
                {
                    clean.Add(full);
                    break;
                }
            }
        }
        return clean.Distinct(StringComparer.OrdinalIgnoreCase).ToList();
    }
}
