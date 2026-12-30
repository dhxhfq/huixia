using Microsoft.Data.Sqlite;

namespace GalleryApp;

/// <summary>
/// LoRA 库聚合与使用统计。所有计数与封面均在少量聚合 SQL 中一次算完，杜绝逐卡循环查库（N+1）。
/// </summary>
public static class LoraAndStatsService
{
    public static List<Dictionary<string, object?>> BuildLoraLibrary(GalleryDb db)
    {
        // LoRA 库的唯一主体是本地实际存在的权重文件：同名多目录副本合并为一张卡片。
        // 图片标签只用于统计各卡片的使用次数与挑选代表封面，不会反过来凭空造出 LoRA 卡片；
        // 叠加使用多个 LoRA 是图片侧的元数据关系，缺权重引用由图片详情与「使用统计 → 健康检查」提示。
        var dirs = db.GetLoraDirs().Where(Directory.Exists).ToList();
        var files = new List<(string Path, string FileName, string Stem, string Key, long Size)>();
        var opts = new EnumerationOptions { IgnoreInaccessible = true, RecurseSubdirectories = true, AttributesToSkip = 0 };
        foreach (var dir in dirs)
        {
            foreach (string p in Directory.EnumerateFiles(dir, "*.safetensors", opts))
            {
                string stem = Path.GetFileNameWithoutExtension(p);
                files.Add((p, Path.GetFileName(p), stem, MetadataParser.CleanLoraTagName(stem), new FileInfo(p).Length));
            }
        }

        // 按清洗后的标签键聚合本地文件（同名多处存放时取第一个文件为主，同时保留全部路径供批量管理）
        var localGroupLists = files.GroupBy(f => f.Key, StringComparer.OrdinalIgnoreCase)
            .ToDictionary(g => g.Key, g => g.ToList(), StringComparer.OrdinalIgnoreCase);
        var localGroups = localGroupLists.ToDictionary(kv => kv.Key, kv => kv.Value[0], StringComparer.OrdinalIgnoreCase);
        var copyCounts = localGroupLists.ToDictionary(kv => kv.Key, kv => kv.Value.Count, StringComparer.OrdinalIgnoreCase);
        var localPaths = localGroupLists.ToDictionary(
            kv => kv.Key,
            kv => kv.Value.Select(f => f.Path).ToList(),
            StringComparer.OrdinalIgnoreCase);
        var totalSizes = localGroupLists.ToDictionary(
            kv => kv.Key,
            kv => kv.Value.Sum(f => f.Size),
            StringComparer.OrdinalIgnoreCase);

        // 一次 SQL 同时得到各本地 LoRA 标签的图片使用次数与候选封面（最高评分、最新修改优先）。
        var usageCounts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        var coverCandidates = new Dictionary<string, List<string>>(StringComparer.OrdinalIgnoreCase);
        using (var conn = db.Open())
        using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = """
                SELECT t.name, i.path
                FROM tags t
                LEFT JOIN image_tags it ON it.tag_id=t.id
                LEFT JOIN images i ON i.path=it.image_path
                LEFT JOIN asset_meta am ON am.image_path=i.path
                WHERE t.type='lora'
                ORDER BY COALESCE(am.rating,0) DESC, i.mtime DESC, i.path ASC
                """;
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                string name = r.GetString(0);
                if (!localGroups.ContainsKey(name)) continue;
                if (!usageCounts.ContainsKey(name)) usageCounts[name] = 0;
                if (r.IsDBNull(1)) continue;
                usageCounts[name]++;
                string path = r.GetString(1);
                if (!coverCandidates.TryGetValue(name, out var covers)) coverCandidates[name] = covers = new List<string>();
                // 每张卡片只保留前 24 张高分候选图，用于在不重复的前提下分配自动封面。
                if (covers.Count < 24 && !covers.Contains(path, StringComparer.OrdinalIgnoreCase)) covers.Add(path);
            }
        }

        var metaRows = new Dictionary<string, Dictionary<string, object?>>(StringComparer.OrdinalIgnoreCase);
        foreach (var row in db.GetAllLoraMetaRows()) if (row["key"] is string k) metaRows[k] = row;

        var entries = new List<(Dictionary<string, object?> Dto, bool HasManualCover, List<string> AutoCovers)>();
        foreach (string key in localGroups.Keys)
        {
            var lf = localGroups[key];
            string filePath = lf.Path;
            string fileName = lf.FileName;

            metaRows.TryGetValue(key, out var m);
            string S(string field) => m != null && m[field] is string s ? s : "";
            bool fav = m != null && m["favorite"] is true;

            var headerMeta = SafetensorsReader.ReadHeaderMetadata(filePath);
            string headerNote = SafetensorsReader.PickSummaryKey(headerMeta, "note", "ss_base_model_version", "modelspec.title");
            string headerVersion = SafetensorsReader.PickSummaryKey(headerMeta, "source_version", "modelspec.version", "ss_base_model_version");

            string manualCover = S("cover_path");
            bool hasManualCover = !string.IsNullOrWhiteSpace(manualCover) && File.Exists(manualCover);
            int usage = usageCounts.GetValueOrDefault(key, 0);
            string alias = S("alias");
            var dto = new Dictionary<string, object?>
            {
                ["key"] = key,
                ["title"] = !string.IsNullOrWhiteSpace(alias) ? alias : lf.Stem,
                ["alias"] = alias,
                ["file_name"] = fileName,
                ["file_path"] = filePath,
                ["file_paths"] = localPaths.GetValueOrDefault(key) ?? new List<string>(),
                ["local_exists"] = true,
                ["copies"] = copyCounts.GetValueOrDefault(key, 1),
                ["size_mb"] = Math.Round(lf.Size / 1024.0 / 1024.0, 1),
                ["total_size_mb"] = Math.Round(totalSizes.GetValueOrDefault(key) / 1024.0 / 1024.0, 1),
                ["usage_count"] = usage,
                ["cover_path"] = hasManualCover ? manualCover : "",
                ["trigger_words"] = S("trigger_words"),
                ["notes"] = S("notes"),
                ["favorite"] = fav,
                ["tags_text"] = S("tags_text"),
                ["header_note"] = headerNote,
                ["header_version"] = headerVersion,
                ["metadata_count"] = headerMeta.Count,
            };
            entries.Add((dto, hasManualCover, coverCandidates.GetValueOrDefault(key) ?? new List<string>()));
        }

        var ordered = entries
            .OrderByDescending(x => (bool)x.Dto["favorite"]!)
            .ThenByDescending(x => (int)x.Dto["usage_count"]!)
            .ThenBy(x => (string)x.Dto["title"]!, StringComparer.OrdinalIgnoreCase)
            .ToList();

        // 自动封面尽量不重复：同一张图叠加多个 LoRA 时，优先让后来卡片顺延到下一张代表图。
        var usedAutoCovers = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in ordered)
        {
            string? manual = (string?)entry.Dto["cover_path"];
            if (entry.HasManualCover && !string.IsNullOrWhiteSpace(manual)) usedAutoCovers.Add(manual);
        }
        foreach (var entry in ordered)
        {
            if (entry.HasManualCover) continue;
            string chosen = entry.AutoCovers.FirstOrDefault(c => !usedAutoCovers.Contains(c))
                ?? entry.AutoCovers.FirstOrDefault()
                ?? "";
            entry.Dto["cover_path"] = chosen;
            if (chosen.Length > 0) usedAutoCovers.Add(chosen);
        }

        return ordered.Select(x => x.Dto).ToList();
    }

    public static Dictionary<string, object?> BuildAnalytics(GalleryDb db)
    {
        int totalImages = 0;
        long totalBytes = 0, avgPixels = 0;
        var ratingDist = new List<object>();
        var statusDist = new List<object>();
        var byType = new Dictionary<string, List<object>> { ["Model"] = new(), ["lora"] = new(), ["Sampler"] = new() };
        var daily = new List<object>();

        using var conn = db.Open();
        using (var c = conn.CreateCommand())
        {
            c.CommandText = "SELECT COUNT(*), COALESCE(SUM(size),0), COALESCE(AVG(CASE WHEN width>0 THEN width*height END),0) FROM images";
            using var r = c.ExecuteReader();
            if (r.Read()) { totalImages = r.GetInt32(0); totalBytes = r.GetInt64(1); avgPixels = (long)r.GetDouble(2); }
        }

        var ratingMap = new Dictionary<int, long>();
        using (var c = conn.CreateCommand())
        {
            // 只统计仍在 images 索引中的图片：图片移到回收站/删除后 asset_meta 可能保留为历史元数据，
            // 直接聚合会让统计数字与图库筛选结果不一致。
            c.CommandText = """
                SELECT am.rating, COUNT(*)
                FROM asset_meta am
                JOIN images i ON i.path = am.image_path
                GROUP BY am.rating
                """;
            using var r = c.ExecuteReader();
            while (r.Read()) ratingMap[r.GetInt32(0)] = r.GetInt64(1);
        }
        long ratedSum = 0;
        for (int i = 1; i <= 5; i++) { long cnt = ratingMap.GetValueOrDefault(i, 0); ratedSum += cnt; ratingDist.Add(new { label = $"{i} 星", count = cnt }); }
        ratingDist.Insert(0, new { label = "未评分", count = Math.Max(0, totalImages - ratedSum) });

        var statusMap = new Dictionary<int, long>();
        using (var c = conn.CreateCommand())
        {
            c.CommandText = """
                SELECT am.status, COUNT(*)
                FROM asset_meta am
                JOIN images i ON i.path = am.image_path
                GROUP BY am.status
                """;
            using var r = c.ExecuteReader();
            while (r.Read()) statusMap[r.GetInt32(0)] = r.GetInt64(1);
        }
        for (int i = 1; i <= 3; i++) statusDist.Add(new { id = i, label = ViewStatusLabel(i), count = statusMap.GetValueOrDefault(i, 0) });

        using (var c = conn.CreateCommand())
        {
            c.CommandText = """
                SELECT t.type, t.name, COUNT(it.image_path) AS cnt
                FROM tags t JOIN image_tags it ON it.tag_id=t.id JOIN images i ON i.path=it.image_path
                WHERE t.type IN ('Model','lora','Sampler')
                GROUP BY t.id ORDER BY t.type, cnt DESC
                """;
            using var r = c.ExecuteReader();
            var counters = new Dictionary<string, int> { ["Model"] = 0, ["lora"] = 0, ["Sampler"] = 0 };
            while (r.Read())
            {
                string type = r.GetString(0);
                if (counters[type] >= 12) continue;
                counters[type]++;
                byType[type].Add(new { name = r.GetString(1), count = r.GetInt64(2) });
            }
        }

        var dailyCounts = new Dictionary<string, long>(StringComparer.Ordinal);
        string trendFrom = DateTime.Today.AddDays(-13).ToString("yyyy-MM-dd");
        using (var c = conn.CreateCommand())
        {
            // 最近 14 个自然日由 C# 补齐零值，避免只有出图日期时趋势横轴间隔不连续。
            c.CommandText = """
                SELECT substr(date, 1, 10) AS d, COUNT(*)
                FROM images
                WHERE date IS NOT NULL AND length(date) >= 10 AND substr(date, 1, 10) >= @from
                GROUP BY d
                """;
            c.Parameters.AddWithValue("@from", trendFrom);
            using var r = c.ExecuteReader();
            while (r.Read()) dailyCounts[r.GetString(0)] = r.GetInt64(1);
        }
        for (int i = 0; i < 14; i++)
        {
            string day = DateTime.Today.AddDays(-13 + i).ToString("yyyy-MM-dd");
            daily.Add(new { date = day, count = dailyCounts.GetValueOrDefault(day, 0) });
        }

        return new Dictionary<string, object?>
        {
            ["total_images"] = totalImages,
            ["total_gb"] = Math.Round(totalBytes / 1024.0 / 1024.0 / 1024.0, 2),
            ["avg_mp"] = Math.Round(avgPixels / 1000000.0, 2),
            ["bound_dirs"] = db.GetBoundDirs().Count,
            ["rating_dist"] = ratingDist,
            ["status_dist"] = statusDist,
            ["model_top"] = byType["Model"],
            ["lora_top"] = byType["lora"],
            ["sampler_top"] = byType["Sampler"],
            ["daily"] = daily,
        };
    }

    private static string ViewStatusLabel(int id) => id switch
    {
        1 => "精选通过", 2 => "淘汰", 3 => "待精修", _ => "无状态",
    };
}
