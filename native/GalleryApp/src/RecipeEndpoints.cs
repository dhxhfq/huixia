using System.Net;
using System.Text.Json;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

public static class RecipeEndpoints
{
    public static void Register(Dictionary<string, Func<HttpListenerContext, Task>> routes, GalleryDb db)
    {
        db.SeedDefaultSnippetsOnce();

        routes["GET /api/recipes"] = async ctx =>
        {
            string kw = Query(ctx, "keyword", "");
            bool favOnly = Query(ctx, "favorite_only", "false") is "true" or "1";
            int offset = Math.Max(0, QueryInt(ctx, "offset", 0));
            int limit = Math.Clamp(QueryInt(ctx, "limit", 200), 1, 200);
            var items = db.ListRecipes(kw, favOnly, offset, limit, out int total);
            await WriteJsonAsync(ctx, new { recipes = items.Select(RecipeToDto).ToList(), total });
        };

        routes["GET /api/recipes/get"] = async ctx =>
        {
            long.TryParse(Query(ctx, "id", "0"), out long id);
            var item = db.GetRecipe(id);
            if (item == null) { await WriteTextAsync(ctx, "配方不存在", 404); return; }
            await WriteJsonAsync(ctx, RecipeToDto(item));
        };

        routes["POST /api/recipes/create"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var r = doc.RootElement;
                long id = db.CreateRecipe(
                    GetStr(r, "title"), GetStr(r, "positive"), GetStr(r, "negative"),
                    RawFieldOr(r, "params", "{}"), RawFieldOr(r, "loras", "[]"),
                    GetStr(r, "source_image"), GetStr(r, "cover_path"), GetBool(r, "favorite", false), GetStr(r, "note"));
                await WriteJsonAsync(ctx, new { ok = true, id });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/recipes/update"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var r = doc.RootElement;
                long id = GetLong(r, "id", 0);
                string cover = GetStr(r, "cover_path");
                var existing = db.GetRecipe(id);
                if (existing == null) throw new InvalidOperationException("要编辑的配方不存在");
                if (string.IsNullOrEmpty(cover)) cover = existing.CoverPath;
                db.UpdateRecipe(id, GetStr(r, "title"), GetStr(r, "positive"), GetStr(r, "negative"),
                    RawFieldOr(r, "params", "{}"), RawFieldOr(r, "loras", "[]"), cover, GetBool(r, "favorite", false), GetStr(r, "note"));
                await WriteJsonAsync(ctx, new { ok = true });
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException)
            {
                await WriteTextAsync(ctx, ex.Message, 400);
            }
        };

        routes["POST /api/recipes/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            db.DeleteRecipe(GetLong(doc.RootElement, "id", 0));
            await WriteJsonAsync(ctx, new { ok = true });
        };

        routes["POST /api/recipes/from_image"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                string path = GetStr(doc.RootElement, "path");
                if (string.IsNullOrWhiteSpace(path) || !File.Exists(path)) throw new ArgumentException("图片文件不存在：" + path);
                if (!PathSafety.IsAllowedImageFile(db, path)) throw new ArgumentException("图片路径不在允许范围（绑定目录或回收站）");
                string title = GetStr(doc.RootElement, "title").Trim();
                if (title.Length == 0) title = Path.GetFileNameWithoutExtension(path);

                var meta = MetadataParser.Parse(path);
                var texts = PngChunkReader.ReadPngTextChunks(path, out _, out _);
                texts.TryGetValue("prompt", out string? rawPrompt);

                string parsedPositive = WorkflowSummary.ComputePositiveFromExif(meta.Exif);
                string negative = "";
                int negIdx = meta.Exif.IndexOf("Negative prompt:", StringComparison.OrdinalIgnoreCase);
                if (negIdx >= 0)
                {
                    negative = meta.Exif[(negIdx + "Negative prompt:".Length)..];
                    int st = negative.IndexOf("\nSteps:", StringComparison.OrdinalIgnoreCase);
                    if (st >= 0) negative = negative[..st];
                    negative = negative.Trim();
                }

                string paramsJson = MergeRawPromptIntoParams(meta.ParamsJson, rawPrompt);
                var loraDto = (meta.Loras ?? new List<(string Name, double Weight)>()).Select(l => new { name = l.Name, weight = l.Weight }).ToList();
                long id = db.CreateRecipe(title, parsedPositive, negative, paramsJson, JsonSerializer.Serialize(loraDto), path, path, false, $"来自图片 {Path.GetFileName(path)}");
                await WriteJsonAsync(ctx, new { ok = true, id });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/recipes/import"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                var (imported, skipped) = db.ImportRecipes(GetStr(doc.RootElement, "json_text"));
                await WriteJsonAsync(ctx, new { ok = true, imported, skipped });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/recipes/export_file"] = async ctx =>
        {
            try
            {
                string dir = Query(ctx, "dir").Trim();
                if (dir.Length == 0) dir = Path.Combine(AppPaths.ExportsDir, "recipes");
                if (!WorkflowExportEndpoints.ValidateDir(dir, out string fullDir, out string dirErr))
                { await WriteTextAsync(ctx, dirErr, 400); return; }
                Directory.CreateDirectory(fullDir);

                var fullList = new List<RecipeItem>();
                int totalCount = 0;
                for (int offset = 0; ; offset += 200)
                {
                    var page = db.ListRecipes("", false, offset, 200, out totalCount);
                    fullList.AddRange(page);
                    if (page.Count < 200 || fullList.Count >= totalCount) break;
                    if (offset >= 100000) break;
                }
                var exportObjs = fullList.Select(RecipeToDto).ToList();
                string payload = JsonSerializer.Serialize(new { recipes = exportObjs, exported_at = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"), version = 1 }, new JsonSerializerOptions { WriteIndented = true });
                string filename = $"recipes_export_{DateTime.Now:yyyyMMdd_HHmmss}.json";
                string fullPath = Path.Combine(fullDir, filename);
                await File.WriteAllTextAsync(fullPath, payload);
                await WriteJsonAsync(ctx, new { ok = true, count = exportObjs.Count, path = fullPath, folder = fullDir });
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                await WriteTextAsync(ctx, "导出文件失败：" + ex.Message, 500);
            }
        };

        // ---- 提示词片段 ----
        routes["GET /api/snippets"] = async ctx =>
        {
            string cat = Query(ctx, "category", "");
            var list = db.ListSnippets(cat);
            var cats = db.ListSnippetCategories();
            await WriteJsonAsync(ctx, new
            {
                snippets = list.Select(s => new { id = s.Id, category = s.Category, title = s.Title, content = s.Content }).ToList(),
                categories = cats,
            });
        };

        routes["POST /api/snippets/add"] = async ctx =>
        {
            try
            {
                using var doc = await ReadJsonAsync(ctx);
                long id = db.AddSnippet(GetStr(doc.RootElement, "category"), GetStr(doc.RootElement, "title"), GetStr(doc.RootElement, "content"));
                await WriteJsonAsync(ctx, new { ok = true, id });
            }
            catch (ArgumentException ex) { await WriteTextAsync(ctx, ex.Message, 400); }
        };

        routes["POST /api/snippets/delete"] = async ctx =>
        {
            using var doc = await ReadJsonAsync(ctx);
            db.DeleteSnippet(GetLong(doc.RootElement, "id", 0));
            await WriteJsonAsync(ctx, new { ok = true });
        };
    }

    private static string RawFieldOr(JsonElement root, string name, string def)
    {
        if (root.TryGetProperty(name, out var el))
        {
            if (el.ValueKind == JsonValueKind.String) { string s = el.GetString() ?? def; return string.IsNullOrWhiteSpace(s) ? def : s; }
            if (el.ValueKind is JsonValueKind.Object or JsonValueKind.Array) return el.GetRawText();
        }
        return def;
    }

    private static string MergeRawPromptIntoParams(string paramsJson, string? rawPrompt)
    {
        try
        {
            using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(paramsJson) ? "{}" : paramsJson);
            var dict = new Dictionary<string, object?>();
            foreach (var p in doc.RootElement.EnumerateObject())
                dict[p.Name] = p.Value.ValueKind is JsonValueKind.String ? p.Value.GetString() : p.Value.ValueKind is JsonValueKind.Number ? (p.Value.TryGetInt64(out long l) ? l : p.Value.GetDouble()) : null;
            if (!string.IsNullOrWhiteSpace(rawPrompt)) dict["raw_prompt"] = rawPrompt;
            return JsonSerializer.Serialize(dict);
        }
        catch { return paramsJson; }
    }

    internal static object RecipeToDto(RecipeItem r) => new
    {
        id = r.Id, title = r.Title, positive = r.Positive, negative = r.Negative,
        params_json = r.ParamsJson, loras_json = r.LorasJson, source_image = r.SourceImage,
        cover_path = r.CoverPath, favorite = r.Favorite, note = r.Note, updated_at = r.UpdatedAt,
    };
}
