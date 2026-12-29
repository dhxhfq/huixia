using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed record RecipeItem(
    long Id, string Title, string Positive, string Negative, string ParamsJson, string LorasJson,
    string SourceImage, string CoverPath, bool Favorite, string Note, long UpdatedAt);

public sealed record SnippetItem(long Id, string Category, string Title, string Content);

public sealed partial class GalleryDb
{
    public List<RecipeItem> ListRecipes(string keyword, bool favoriteOnly, int offset, int limit, out int total)
    {
        limit = Math.Clamp(limit, 1, 200);
        offset = Math.Max(0, offset);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        string kw = (keyword ?? "").Trim();
        string where = "1=1";
        if (kw.Length > 0)
        {
            where += " AND (title LIKE @kw ESCAPE '|' OR positive LIKE @kw ESCAPE '|' OR negative LIKE @kw ESCAPE '|' OR note LIKE @kw ESCAPE '|' OR loras_json LIKE @kw ESCAPE '|')";
            cmd.Parameters.AddWithValue("@kw", "%" + EscapeLike(kw) + "%");
        }
        if (favoriteOnly) where += " AND favorite=1";

        cmd.CommandText = $"SELECT COUNT(*) FROM prompt_recipes WHERE {where}";
        total = (int)(long)cmd.ExecuteScalar()!;

        cmd.CommandText = $"SELECT id, title, positive, negative, params_json, loras_json, source_image, cover_path, favorite, note, updated_at FROM prompt_recipes WHERE {where} ORDER BY favorite DESC, updated_at DESC LIMIT {limit} OFFSET {offset}";
        var list = new List<RecipeItem>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(ReadRecipeRow(r));
        return list;
    }

    public RecipeItem? GetRecipe(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id, title, positive, negative, params_json, loras_json, source_image, cover_path, favorite, note, updated_at FROM prompt_recipes WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadRecipeRow(r) : null;
    }

    private static RecipeItem ReadRecipeRow(SqliteDataReader r) => new(
        r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3), r.GetString(4), r.GetString(5),
        r.GetString(6), r.GetString(7), r.GetInt32(8) != 0, r.GetString(9), r.GetInt64(10));

    public long CreateRecipe(string title, string positive, string negative, string paramsJson, string lorasJson, string sourceImage, string coverPath, bool favorite, string note)
    {
        title = ValidateTitle(title);
        ValidateRecipeLengths(positive, negative, note);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO prompt_recipes(title, positive, negative, params_json, loras_json, source_image, cover_path, favorite, note, created_at, updated_at)
            VALUES(@t,@p,@n,@pj,@lj,@si,@cp,@f,@no,@c,@u); SELECT last_insert_rowid();
            """;
        BindRecipeParams(cmd, title, positive, negative, paramsJson, lorasJson, sourceImage, coverPath, favorite, note);
        return (long)cmd.ExecuteScalar()!;
    }

    public void UpdateRecipe(long id, string title, string positive, string negative, string paramsJson, string lorasJson, string coverPath, bool favorite, string note)
    {
        title = ValidateTitle(title);
        ValidateRecipeLengths(positive, negative, note);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            UPDATE prompt_recipes SET title=@t, positive=@p, negative=@n, params_json=@pj, loras_json=@lj, cover_path=@cp, favorite=@f, note=@no, updated_at=@u
            WHERE id=@id
            """;
        BindRecipeParams(cmd, title, positive, negative, paramsJson, lorasJson, "", coverPath, favorite, note);
        cmd.Parameters.AddWithValue("@id", id);
        if (cmd.ExecuteNonQuery() == 0) throw new InvalidOperationException("要编辑的配方不存在（可能已被删除）");
    }

    public void DeleteRecipe(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM prompt_recipes WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        cmd.ExecuteNonQuery();
    }

    public List<long> GetAllRecipeIds()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id FROM prompt_recipes ORDER BY id";
        var ids = new List<long>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) ids.Add(r.GetInt64(0));
        return ids;
    }

    private static void BindRecipeParams(SqliteCommand cmd, string title, string positive, string negative, string paramsJson, string lorasJson, string sourceImage, string coverPath, bool favorite, string note)
    {
        cmd.Parameters.AddWithValue("@t", title);
        cmd.Parameters.AddWithValue("@p", positive ?? "");
        cmd.Parameters.AddWithValue("@n", negative ?? "");
        cmd.Parameters.AddWithValue("@pj", string.IsNullOrWhiteSpace(paramsJson) ? "{}" : paramsJson);
        cmd.Parameters.AddWithValue("@lj", string.IsNullOrWhiteSpace(lorasJson) ? "[]" : lorasJson);
        cmd.Parameters.AddWithValue("@si", sourceImage ?? "");
        cmd.Parameters.AddWithValue("@cp", coverPath ?? "");
        cmd.Parameters.AddWithValue("@f", favorite ? 1 : 0);
        cmd.Parameters.AddWithValue("@no", note ?? "");
        cmd.Parameters.AddWithValue("@c", DateTime.UtcNow.Ticks);
        cmd.Parameters.AddWithValue("@u", DateTime.UtcNow.Ticks);
    }

    private static string ValidateTitle(string title)
    {
        string t = (title ?? "").Trim();
        if (t.Length == 0 || t.Length > 150) throw new ArgumentException("配方名称不能为空且不超过 150 字");
        return t;
    }

    private static void ValidateRecipeLengths(string positive, string negative, string note)
    {
        if ((positive?.Length ?? 0) > 50000 || (negative?.Length ?? 0) > 50000) throw new ArgumentException("提示词过长（单段最多 50000 字符）");
        if ((note?.Length ?? 0) > 5000) throw new ArgumentException("配方备注最多 5000 字符");
    }

    public (int Imported, int Skipped) ImportRecipes(string jsonText)
    {
        if (string.IsNullOrWhiteSpace(jsonText)) throw new ArgumentException("导入内容为空");
        JsonDocument doc;
        try { doc = JsonDocument.Parse(jsonText); }
        catch (JsonException ex) { throw new ArgumentException("JSON 格式无法解析：" + ex.Message); }

        using (doc)
        {
            JsonElement arr = doc.RootElement;
            if (arr.ValueKind == JsonValueKind.Object && arr.TryGetProperty("recipes", out var inner)) arr = inner;
            if (arr.ValueKind != JsonValueKind.Array) throw new ArgumentException("导入 JSON 必须是配方数组，或包含 recipes 数组字段");

            var items = arr.EnumerateArray().Take(500).ToList();
            int skipped = Math.Max(0, arr.GetArrayLength() - 500);
            int imported = 0;

            using var conn = Open();
            using var tx = conn.BeginTransaction();
            foreach (var el in items)
            {
                if (el.ValueKind != JsonValueKind.Object) { skipped++; continue; }
                string title = HttpApiHelpers.GetStr(el, "title", "").Trim();
                if (title.Length == 0) { skipped++; continue; }
                if (title.Length > 150) title = title[..150];
                string positive = HttpApiHelpers.GetStr(el, "positive", "");
                string negative = HttpApiHelpers.GetStr(el, "negative", "");
                string note = HttpApiHelpers.GetStr(el, "note", "");
                if (positive.Length > 50000 || negative.Length > 50000 || note.Length > 5000) { skipped++; continue; }

                string paramsJson = JsonFieldToRaw(el, "params");
                if (paramsJson == "{}" && el.TryGetProperty("params_json", out _)) paramsJson = JsonFieldToRaw(el, "params_json");
                string lorasJson = JsonFieldToRaw(el, "loras");
                if (lorasJson == "[]" && el.TryGetProperty("loras_json", out _)) lorasJson = JsonFieldToRaw(el, "loras_json");
                string cover = HttpApiHelpers.GetStr(el, "cover_path", "");
                string source = HttpApiHelpers.GetStr(el, "source_image", "");
                bool fav = HttpApiHelpers.GetBool(el, "favorite", false);

                using var cmd = conn.CreateCommand();
                cmd.Transaction = tx;
                cmd.CommandText = """
                    INSERT INTO prompt_recipes(title, positive, negative, params_json, loras_json, source_image, cover_path, favorite, note, created_at, updated_at)
                    VALUES(@t,@p,@n,@pj,@lj,@si,@cp,@f,@no,@c,@u)
                    """;
                BindRecipeParams(cmd, title, positive, negative, paramsJson, lorasJson, source, cover, fav, note);
                cmd.ExecuteNonQuery();
                imported++;
            }
            tx.Commit();
            return (imported, skipped);
        }
    }

    private static string JsonFieldToRaw(JsonElement parent, string name)
    {
        if (parent.TryGetProperty(name, out var el))
        {
            if (el.ValueKind == JsonValueKind.String) return el.GetString() ?? (name == "loras" ? "[]" : "{}");
            if (el.ValueKind is JsonValueKind.Object or JsonValueKind.Array) return el.GetRawText();
        }
        return name == "loras" ? "[]" : "{}";
    }

    // ---- 提示词片段库 ----
    public List<SnippetItem> ListSnippets(string category)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        string cat = (category ?? "").Trim();
        cmd.CommandText = cat.Length > 0
            ? "SELECT id, category, title, content FROM prompt_snippets WHERE category=@c ORDER BY id"
            : "SELECT id, category, title, content FROM prompt_snippets ORDER BY category, id";
        if (cat.Length > 0) cmd.Parameters.AddWithValue("@c", cat);
        var list = new List<SnippetItem>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(new SnippetItem(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetString(3)));
        return list;
    }

    public List<string> ListSnippetCategories()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT DISTINCT category FROM prompt_snippets ORDER BY category";
        var list = new List<string>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(r.GetString(0));
        return list;
    }

    public long AddSnippet(string category, string title, string content)
    {
        string cat = (category ?? "").Trim();
        string t = (title ?? "").Trim();
        string c = (content ?? "").Trim();
        if (cat.Length == 0 || cat.Length > 30) throw new ArgumentException("片段分类不能为空且不超过 30 字");
        if (t.Length == 0 || t.Length > 80) throw new ArgumentException("片段名称不能为空且不超过 80 字");
        if (c.Length == 0 || c.Length > 5000) throw new ArgumentException("片段内容不能为空且不超过 5000 字");
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO prompt_snippets(category, title, content, created_at) VALUES(@cat,@t,@c,@u); SELECT last_insert_rowid();";
        cmd.Parameters.AddWithValue("@cat", cat);
        cmd.Parameters.AddWithValue("@t", t);
        cmd.Parameters.AddWithValue("@c", c);
        cmd.Parameters.AddWithValue("@u", DateTime.UtcNow.Ticks);
        return (long)cmd.ExecuteScalar()!;
    }

    public void DeleteSnippet(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM prompt_snippets WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        cmd.ExecuteNonQuery();
    }

    public void SeedDefaultSnippetsOnce()
    {
        if (GetMeta("snippets_seeded") != null) return;
        var seed = new (string Cat, string Title, string Content)[]
        {
            ("画质", "超清细节", "masterpiece, best quality, ultra detailed"),
            ("光影", "体积光束", "volumetric lighting, god rays filtering through"),
            ("光影", "柔和漫射光", "soft diffused lighting, gentle shadows"),
            ("光影", "戏剧性轮廓光", "strong rim lighting, dramatic chiaroscuro"),
            ("镜头", "特写肖像", "close-up portrait, sharp focus on face"),
            ("镜头", "广角电影构图", "wide angle lens, cinematic framing"),
            ("画风", "电影感厚涂", "cinematic matte painting, painterly semi-thick brushwork"),
            ("画风", "国风水墨", "traditional Chinese ink wash painting style"),
            ("场景", "云雾山林", "misty clouds drifting between mountains, serene atmosphere"),
            ("场景", "夜色霓虹", "rainy neon city street at night, glowing reflections"),
            ("构图", "三分法留白", "rule of thirds composition, balanced negative space"),
            ("色彩", "低饱和青绿暖金", "muted teal green and warm amber color palette"),
        };
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var s in seed)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "INSERT INTO prompt_snippets(category, title, content, created_at) VALUES(@cat,@t,@c,@u)";
            cmd.Parameters.AddWithValue("@cat", s.Cat);
            cmd.Parameters.AddWithValue("@t", s.Title);
            cmd.Parameters.AddWithValue("@c", s.Content);
            cmd.Parameters.AddWithValue("@u", DateTime.UtcNow.Ticks);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
        SetMeta("snippets_seeded", "1");
    }
}
