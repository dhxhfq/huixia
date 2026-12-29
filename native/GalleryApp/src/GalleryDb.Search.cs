using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed class SearchQuery
{
    public string Keyword { get; set; } = "";
    public List<string> FolderPaths { get; set; } = new();
    public string Folder { get; set; } = "";
    public long? CollectionId { get; set; }
    public List<long> AndTagIds { get; set; } = new();
    public List<long> NotTagIds { get; set; } = new();
    public List<int> Statuses { get; set; } = new();
    public List<int> Ratings { get; set; } = new();
    public string DateFrom { get; set; } = "";
    public string DateTo { get; set; } = "";
    public long MinPixels { get; set; }
    public bool FavoriteOnly { get; set; }
    public string Sort { get; set; } = "newest";
    public string ArchHash { get; set; } = "";
    public string PromptHash { get; set; } = "";
    public string LoraName { get; set; } = "";
    public int Offset { get; set; }
    public int Limit { get; set; } = 200;
}

public sealed record SearchResult(int Total, List<ImageRow> Items);
public sealed record GroupBucket(string Key, string Title, string Hash, int Total, string FilterMode, List<ImageRow> Items);

public sealed partial class GalleryDb
{
    private static readonly Dictionary<string, string> SortSqlMap = new(StringComparer.Ordinal)
    {
        ["newest"] = "i.mtime DESC, i.name ASC",
        ["oldest"] = "i.mtime ASC, i.name ASC",
        ["name_asc"] = "i.name COLLATE NOCASE ASC",
        ["name_desc"] = "i.name COLLATE NOCASE DESC",
        ["rating_desc"] = "COALESCE(am.rating,0) DESC, i.mtime DESC",
        ["rating_asc"] = "COALESCE(am.rating,0) ASC, i.mtime DESC",
        ["size_desc"] = "i.size DESC",
        ["size_asc"] = "i.size ASC",
        ["res_desc"] = "(i.width*i.height) DESC, i.mtime DESC",
    };

    public SearchResult SearchAdvanced(SearchQuery q)
    {
        int limit = Math.Clamp(q.Limit, 1, 200);
        int offset = Math.Max(0, q.Offset);
        string orderBy = SortSqlMap.TryGetValue(q.Sort ?? "", out var sqlOrder) ? sqlOrder : SortSqlMap["newest"];

        using var conn = Open();
        var cmd = conn.CreateCommand();
        string where = BuildAdvancedWhere(cmd, q);

        cmd.CommandText = $"SELECT COUNT(*) FROM images i {(NeedsAssetJoin(q) ? "LEFT JOIN asset_meta am ON am.image_path=i.path" : "")} WHERE {where}";
        long total = (long)cmd.ExecuteScalar()!;

        cmd.Parameters.Clear();
        BuildAdvancedWhere(cmd, q); // 重新绑定相同参数（参数对象复用安全）

        var itemsCmd = conn.CreateCommand();
        itemsCmd.CommandText = $"""
            SELECT i.path, i.name, i.folder, i.date, i.mtime, i.size,
                   COALESCE(i.width,0), COALESCE(i.height,0),
                   COALESCE(i.arch_hash,''), COALESCE(i.prompt_hash,''),
                   COALESCE(am.rating,0), COALESCE(am.status,0), COALESCE(am.comment,''),
                   EXISTS (SELECT 1 FROM image_tags fit WHERE fit.image_path=i.path AND fit.tag_id=1) AS fav
            FROM images i
            LEFT JOIN asset_meta am ON am.image_path=i.path
            WHERE {where}
            ORDER BY {orderBy}
            LIMIT {limit} OFFSET {offset}
            """;
        foreach (SqliteParameter p in cmd.Parameters) itemsCmd.Parameters.Add(new SqliteParameter(p.ParameterName, p.Value));

        var items = new List<ImageRow>();
        using (var r = itemsCmd.ExecuteReader())
        {
            while (r.Read())
            {
                items.Add(new ImageRow
                {
                    Path = r.GetString(0), Name = r.GetString(1), Folder = r.GetString(2), Date = r.GetString(3),
                    Mtime = r.GetInt64(4), Size = r.GetInt64(5), Width = r.GetInt32(6), Height = r.GetInt32(7),
                    ArchHash = r.GetString(8), PromptHash = r.GetString(9), Rating = r.GetInt32(10), Status = r.GetInt32(11),
                    Comment = r.GetString(12), Favorite = r.GetInt32(13) != 0,
                });
            }
        }
        itemsCmd.Dispose();

        AttachUserTags(conn, items);
        return new SearchResult((int)total, items);
    }

    private static bool NeedsAssetJoin(SearchQuery q)
        => q.Statuses.Count > 0 || q.Ratings.Count > 0 || (!string.IsNullOrWhiteSpace(q.Keyword) && q.Keyword.Contains('@')) || q.Keyword.Contains("备注:");

    private static string BuildAdvancedWhere(SqliteCommand cmd, SearchQuery q)
    {
        var where = new List<string>();
        cmd.Parameters.Clear();

        var bound = (q.FolderPaths ?? new List<string>()).Where(f => !string.IsNullOrWhiteSpace(f)).Select(f => Path.GetFullPath(f).TrimEnd('\\', '/')).Distinct(StringComparer.OrdinalIgnoreCase).ToList();

        // 没有绑定任何扫描目录时不返回图库结果（避免展示已解绑目录遗留的数据）
        if (bound.Count == 0) return "1=0";

        string folderScope = q.Folder?.Trim() ?? "";
        if (!string.IsNullOrEmpty(folderScope))
        {
            string normFolder = Path.GetFullPath(folderScope).TrimEnd('\\', '/');
            // 安全边界：左侧目录浏览只允许在所绑定目录范围内检索（回收站与任意磁盘目录不可借参数绕入）
            bool underBound = bound.Any(b => normFolder.Equals(b, StringComparison.OrdinalIgnoreCase) || normFolder.StartsWith(b + "\\", StringComparison.OrdinalIgnoreCase));
            if (!underBound) return "1=0";
            where.Add("(i.folder = @scopeF OR i.folder LIKE @scopeFs ESCAPE '|')");
            cmd.Parameters.AddWithValue("@scopeF", normFolder);
            cmd.Parameters.AddWithValue("@scopeFs", normFolder + "\\%");
        }
        else if (bound.Count > 0)
        {
            var clauses = new List<string>();
            for (int i = 0; i < bound.Count; i++)
            {
                clauses.Add($"(@bf{i} = '' OR i.folder = @bf{i} OR i.folder LIKE @bfs{i} ESCAPE '|')");
                cmd.Parameters.AddWithValue($"@bf{i}", bound[i]);
                cmd.Parameters.AddWithValue($"@bfs{i}", bound[i] + "\\%");
            }
            where.Add("(" + string.Join(" OR ", clauses) + ")");
        }

        if (q.CollectionId is long cid)
        {
            where.Add("EXISTS (SELECT 1 FROM collection_images ci WHERE ci.collection_id=@cid AND ci.image_path=i.path)");
            cmd.Parameters.AddWithValue("@cid", cid);
        }

        if (!string.IsNullOrWhiteSpace(q.Keyword))
        {
            string kwWhere = BuildKeywordWhere(q.Keyword.Trim(), cmd);
            if (kwWhere.Length > 0) where.Add(kwWhere);
        }

        AddTagInclusionFilter(where, cmd, q.AndTagIds, true);
        AddTagInclusionFilter(where, cmd, q.NotTagIds, false);

        var validStatus = q.Statuses.Where(s => s is >= 0 and <= 3).Distinct().ToList();
        if (validStatus.Count > 0) where.Add(InClause("COALESCE(am.status,0)", "@st", validStatus, cmd));

        var validRatings = q.Ratings.Where(r => r is >= 0 and <= 5).Distinct().ToList();
        if (validRatings.Count > 0)
        {
            var posRatings = validRatings.Where(r => r > 0).ToList();
            if (validRatings.Contains(0))
                where.Add(posRatings.Count > 0
                    ? $"(COALESCE(am.rating,0) IN ({InClauseInline("@rt", posRatings, cmd)}) OR COALESCE(am.rating,0)=0)"
                    : "COALESCE(am.rating,0)=0");
            else
                where.Add(InClause("COALESCE(am.rating,0)", "@rt", posRatings, cmd));
        }

        if (Regex.IsMatch(q.DateFrom ?? "", @"^\d{4}-\d{2}-\d{2}$"))
        {
            where.Add("i.date >= @dfrom");
            cmd.Parameters.AddWithValue("@dfrom", q.DateFrom + " 00:00:00");
        }
        if (Regex.IsMatch(q.DateTo ?? "", @"^\d{4}-\d{2}-\d{2}$"))
        {
            where.Add("i.date <= @dto");
            cmd.Parameters.AddWithValue("@dto", q.DateTo + " 23:59:59");
        }
        if (q.MinPixels > 0)
        {
            where.Add("(i.width * i.height) >= @minPx");
            cmd.Parameters.AddWithValue("@minPx", q.MinPixels);
        }
        if (q.FavoriteOnly)
        {
            where.Add("EXISTS (SELECT 1 FROM image_tags fit2 WHERE fit2.image_path=i.path AND fit2.tag_id=1)");
        }
        if (!string.IsNullOrWhiteSpace(q.ArchHash))
        {
            where.Add("i.arch_hash = @ahashEq");
            cmd.Parameters.AddWithValue("@ahashEq", q.ArchHash);
        }
        if (!string.IsNullOrWhiteSpace(q.PromptHash))
        {
            where.Add("i.prompt_hash = @phashEq");
            cmd.Parameters.AddWithValue("@phashEq", q.PromptHash);
        }
        if (!string.IsNullOrWhiteSpace(q.LoraName))
        {
            where.Add("EXISTS (SELECT 1 FROM image_tags itl JOIN tags tl ON tl.id=itl.tag_id WHERE itl.image_path=i.path AND tl.type='lora' AND tl.name=@lname)");
            cmd.Parameters.AddWithValue("@lname", q.LoraName);
        }

        return where.Count > 0 ? string.Join(" AND ", where) : "1=1";
    }

    private static string BuildKeywordWhere(string keyword, SqliteCommand cmd)
    {
        // 普通输入（无高级符号）按空白分词做模糊包含：每个词都要出现在文件名、EXIF 或备注里
        if (keyword.IndexOfAny(new[] { ',', ';', '!', '"' }) < 0)
        {
            var plainTerms = keyword.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
            if (plainTerms.Length == 0) return "";
            var plainSql = new List<string>();
            for (int pi = 0; pi < plainTerms.Length; pi++)
            {
                string paramName = $"@kw{pi}";
                cmd.Parameters.AddWithValue(paramName, "%" + EscapeLike(plainTerms[pi]) + "%");
                plainSql.Add($"(i.name LIKE {paramName} ESCAPE '|' OR i.exif LIKE {paramName} ESCAPE '|' OR EXISTS (SELECT 1 FROM asset_meta amk WHERE amk.image_path=i.path AND amk.comment LIKE {paramName} ESCAPE '|'))");
            }
            return "(" + string.Join(" AND ", plainSql) + ")";
        }
        // 高级语法保留：, 同时含；; 任一含；! 排除；"" 精确词组
        var orGroups = keyword.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        if (orGroups.Count == 0) return "";
        var groupSql = new List<string>();
        int pIdx = 0;
        foreach (var group in orGroups)
        {
            var terms = group.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
            var andSql = new List<string>();
            foreach (string rawTerm in terms)
            {
                bool neg = rawTerm.StartsWith('!');
                string term = neg ? rawTerm[1..].Trim() : rawTerm;
                if (term.Length >= 2 && term[0] == '"' && term[^1] == '"') term = term[1..^1];
                if (term.Length == 0) continue;
                string paramName = $"@kw{pIdx++}";
                cmd.Parameters.AddWithValue(paramName, "%" + EscapeLike(term) + "%");
                string likeExpr = $"(i.name LIKE {paramName} ESCAPE '|' OR i.exif LIKE {paramName} ESCAPE '|' OR EXISTS (SELECT 1 FROM asset_meta amk WHERE amk.image_path=i.path AND amk.comment LIKE {paramName} ESCAPE '|'))";
                andSql.Add(neg ? $"NOT {likeExpr}" : likeExpr);
            }
            if (andSql.Count > 0) groupSql.Add("(" + string.Join(" AND ", andSql) + ")");
        }
        return groupSql.Count > 0 ? "(" + string.Join(" OR ", groupSql) + ")" : "";
    }

    private static void AddTagInclusionFilter(List<string> where, SqliteCommand cmd, List<long> tagIds, bool include)
    {
        var ids = (tagIds ?? new List<long>()).Where(t => t > 0).Distinct().ToList();
        if (ids.Count == 0) return;
        string clause = InClause("tag_id", include ? "@tid" : "@ntid", ids, cmd);
        if (include)
            where.Add($"i.path IN (SELECT image_path FROM image_tags WHERE {clause} GROUP BY image_path HAVING COUNT(DISTINCT tag_id) = {ids.Count})");
        else
            where.Add($"i.path NOT IN (SELECT image_path FROM image_tags WHERE {clause})");
    }

    private static string InClause(string colExpr, string paramPrefix, List<int> values, SqliteCommand cmd)
        => $"{colExpr} IN ({InClauseInt(paramPrefix, values, cmd)})";

    private static string InClause(string colExpr, string paramPrefix, List<long> values, SqliteCommand cmd)
        => $"{colExpr} IN ({InClauseLong(paramPrefix, values, cmd)})";

    private static string InClauseInline(string paramPrefix, List<int> values, SqliteCommand cmd) => InClauseInt(paramPrefix, values, cmd);

    private static string InClauseInt(string paramPrefix, List<int> values, SqliteCommand cmd)
    {
        var names = new List<string>();
        for (int i = 0; i < values.Count; i++)
        {
            string pn = $"{paramPrefix}{i}";
            cmd.Parameters.AddWithValue(pn, values[i]);
            names.Add(pn);
        }
        return string.Join(",", names);
    }

    private static string InClauseLong(string paramPrefix, List<long> values, SqliteCommand cmd)
    {
        var names = new List<string>();
        for (int i = 0; i < values.Count; i++)
        {
            string pn = $"{paramPrefix}{i}";
            cmd.Parameters.AddWithValue(pn, values[i]);
            names.Add(pn);
        }
        return string.Join(",", names);
    }

    private static void AttachUserTags(SqliteConnection conn, List<ImageRow> items)
    {
        if (items.Count == 0) return;
        using var cmd = conn.CreateCommand();
        var names = new List<string>();
        for (int i = 0; i < items.Count; i++)
        {
            string pn = $"@ut{i}";
            cmd.Parameters.AddWithValue(pn, items[i].Path);
            names.Add(pn);
        }
        cmd.CommandText = $"SELECT it.image_path, t.name FROM image_tags it JOIN tags t ON t.id=it.tag_id WHERE t.type='user_tag' AND it.image_path IN ({string.Join(",", names)}) ORDER BY t.name";
        using var r = cmd.ExecuteReader();
        var map = items.ToDictionary(x => x.Path, StringComparer.OrdinalIgnoreCase);
        while (r.Read())
        {
            string p = r.GetString(0);
            if (map.TryGetValue(p, out var item)) item.UserTags.Add(r.GetString(1));
        }
    }

    public List<GroupBucket> GetGroupedSearch(SearchQuery q, string groupBy)
    {
        q.Offset = 0;
        var all = new List<ImageRow>();
        for (int offset = 0; offset < 5000; offset += 200)
        {
            q.Offset = offset;
            q.Limit = Math.Min(200, 5000 - offset);
            var batch = SearchAdvanced(q).Items;
            all.AddRange(batch);
            if (batch.Count < q.Limit) break;
        }

        var buckets = new Dictionary<string, List<ImageRow>>(StringComparer.Ordinal);
        var groupTitles = new Dictionary<string, string>(StringComparer.Ordinal);
        var groupHashes = new Dictionary<string, string>(StringComparer.Ordinal);

        if (groupBy == "lora")
        {
            var loraByPath = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
            using var conn = Open();
            for (int start = 0; start < all.Count; start += 450)
            {
                var slice = all.Skip(start).Take(450).ToList();
                using var cmd = conn.CreateCommand();
                var ps = new List<string>();
                for (int i = 0; i < slice.Count; i++) { ps.Add($"@p{i}"); cmd.Parameters.AddWithValue(ps[i], slice[i].Path); }
                cmd.CommandText = $"SELECT it.image_path, t.name FROM image_tags it JOIN tags t ON t.id=it.tag_id WHERE t.type='lora' AND it.image_path IN ({string.Join(",", ps)})";
                using var r = cmd.ExecuteReader();
                while (r.Read())
                {
                    string p = r.GetString(0);
                    if (!loraByPath.TryGetValue(p, out var l)) loraByPath[p] = l = new List<string>();
                    l.Add(r.GetString(1));
                }
            }
            var seenWithLora = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var it in all)
            {
                if (loraByPath.TryGetValue(it.Path, out var names) && names.Count > 0)
                {
                    seenWithLora.Add(it.Path);
                    foreach (var n in names)
                    {
                        if (!buckets.TryGetValue(n, out var b)) buckets[n] = b = new List<ImageRow>();
                        b.Add(it);
                    }
                }
            }
            foreach (var it in all.Where(i => !seenWithLora.Contains(i.Path)))
            {
                if (!buckets.TryGetValue("__no_lora", out var b)) buckets["__no_lora"] = b = new List<ImageRow>();
                b.Add(it);
            }
            groupTitles["__no_lora"] = "未使用 LoRA";
            foreach (var kv in buckets) if (!groupTitles.ContainsKey(kv.Key)) groupTitles[kv.Key] = kv.Key;
        }
        else if (groupBy == "arch")
        {
            foreach (var it in all)
            {
                string key = string.IsNullOrEmpty(it.ArchHash) ? "__no_arch" : it.ArchHash;
                if (!buckets.TryGetValue(key, out var b)) buckets[key] = b = new List<ImageRow>();
                b.Add(it);
                groupTitles[key] = key == "__no_arch" ? "无工作流元数据" : $"管线 #{key}";
                groupHashes[key] = key == "__no_arch" ? "" : key;
            }
        }
        else
        {
            foreach (var it in all)
            {
                string key = string.IsNullOrEmpty(it.PromptHash) ? "__no_prompt" : it.PromptHash;
                if (!buckets.TryGetValue(key, out var b)) buckets[key] = b = new List<ImageRow>();
                b.Add(it);
                groupTitles[key] = key == "__no_prompt" ? "无提示词" : $"提示词 #{key}";
                groupHashes[key] = key == "__no_prompt" ? "" : key;
            }
        }

        var result = new List<GroupBucket>();
        foreach (var kv in buckets.OrderByDescending(kv => kv.Value.Count).Take(60))
        {
            string modeFilter = groupBy == "arch" || groupBy == "prompt" ? groupBy : "";
            result.Add(new GroupBucket(kv.Key, groupTitles[kv.Key], groupHashes.GetValueOrDefault(kv.Key, ""), kv.Value.Count, modeFilter, kv.Value.Take(500).ToList()));
        }
        return result;
    }

    public List<(string Folder, int Count)> GetFolderCounts()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT folder, COUNT(*) FROM images GROUP BY folder ORDER BY folder COLLATE NOCASE";
        var list = new List<(string, int)>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), (int)r.GetInt64(1)));
        return list;
    }
}
