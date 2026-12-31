using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using static GalleryApp.HttpApiHelpers;

namespace GalleryApp;

/// <summary>整理类数据访问：按路径取卡片行、缩略图哈希、细化预设、智能相册。全部参数化 SQL。</summary>
public sealed partial class GalleryDb
{
    /// <summary>按路径批量取图片卡片行（含评分/状态/收藏/用户标签），保持传入顺序，只返回库内记录。</summary>
    public List<ImageRow> GetImagesByPaths(IEnumerable<string> paths)
    {
        var wanted = paths.Where(p => !string.IsNullOrWhiteSpace(p)).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        var result = new List<ImageRow>();
        if (wanted.Count == 0) return result;
        using var conn = Open();
        var map = new Dictionary<string, ImageRow>(StringComparer.OrdinalIgnoreCase);
        const int chunk = 400;
        for (int start = 0; start < wanted.Count; start += chunk)
        {
            var part = wanted.Skip(start).Take(chunk).ToList();
            using var cmd = conn.CreateCommand();
            var names = new List<string>();
            for (int i = 0; i < part.Count; i++)
            {
                string pn = $"@p{i}";
                names.Add(pn);
                cmd.Parameters.AddWithValue(pn, part[i]);
            }
            cmd.CommandText = $"""
                SELECT i.path, i.name, i.folder, i.date, i.mtime, i.size,
                       COALESCE(i.width,0), COALESCE(i.height,0),
                       COALESCE(i.arch_hash,''), COALESCE(i.prompt_hash,''),
                       COALESCE(am.rating,0), COALESCE(am.status,0), COALESCE(am.comment,''),
                       EXISTS (SELECT 1 FROM image_tags fit WHERE fit.image_path=i.path AND fit.tag_id=1) AS fav
                FROM images i
                LEFT JOIN asset_meta am ON am.image_path=i.path
                WHERE i.path IN ({string.Join(",", names)})
                """;
            using var r = cmd.ExecuteReader();
            while (r.Read())
            {
                var row = new ImageRow
                {
                    Path = r.GetString(0), Name = r.GetString(1), Folder = r.GetString(2), Date = r.GetString(3),
                    Mtime = r.GetInt64(4), Size = r.GetInt64(5), Width = r.GetInt32(6), Height = r.GetInt32(7),
                    ArchHash = r.GetString(8), PromptHash = r.GetString(9), Rating = r.GetInt32(10), Status = r.GetInt32(11),
                    Comment = r.GetString(12), Favorite = r.GetInt32(13) != 0,
                };
                map[row.Path] = row;
            }
        }
        foreach (string p in wanted)
            if (map.TryGetValue(p, out var row)) result.Add(row);
        AttachUserTags(conn, result);
        return result;
    }

    // ---- 缩略图哈希（重复 / 近似重复检测） ----

    public Dictionary<string, (long Size, long Mtime)> GetStoredHashStamps()
    {
        var map = new Dictionary<string, (long, long)>(StringComparer.OrdinalIgnoreCase);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT image_path, size, mtime FROM image_hashes";
        using var r = cmd.ExecuteReader();
        while (r.Read()) map[r.GetString(0)] = (r.GetInt64(1), r.GetInt64(2));
        return map;
    }

    public List<(string Path, long Size, long Mtime)> GetAllImageStamps()
    {
        var list = new List<(string, long, long)>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT path, size, mtime FROM images";
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), r.GetInt64(1), r.GetInt64(2)));
        return list;
    }

    public void UpsertImageHash(string path, long size, long mtime, string dhash, string ahash)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO image_hashes(image_path, size, mtime, dhash, ahash, computed_at)
            VALUES(@p, @s, @m, @d, @a, @t)
            ON CONFLICT(image_path) DO UPDATE SET size=excluded.size, mtime=excluded.mtime,
              dhash=excluded.dhash, ahash=excluded.ahash, computed_at=excluded.computed_at
            """;
        cmd.Parameters.AddWithValue("@p", path);
        cmd.Parameters.AddWithValue("@s", size);
        cmd.Parameters.AddWithValue("@m", mtime);
        cmd.Parameters.AddWithValue("@d", dhash);
        cmd.Parameters.AddWithValue("@a", ahash);
        cmd.Parameters.AddWithValue("@t", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
    }

    public void DeleteImageHash(string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM image_hashes WHERE image_path=@p";
        cmd.Parameters.AddWithValue("@p", path);
        cmd.ExecuteNonQuery();
    }

    public List<(string Path, string DHash, string AHash)> GetAllHashes()
    {
        var list = new List<(string, string, string)>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT image_path, dhash, ahash FROM image_hashes WHERE dhash<>''";
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), r.GetString(1), r.GetString(2)));
        return list;
    }

    public void CleanupOrphanHashes()
    {
        using var conn = Open();
        Exec(conn, "DELETE FROM image_hashes WHERE image_path NOT IN (SELECT path FROM images)");
    }

    // ---- 重复分组查询 ----

    public List<(string Key, List<string> Paths)> GetExactFingerprintGroups()
    {
        var groups = new List<(string Key, List<string> Paths)>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT fp.hash, fp.size, i.path
            FROM file_fingerprints fp JOIN images i ON i.path = fp.image_path
            ORDER BY fp.hash, fp.size, i.mtime DESC
            """;
        var currentKey = "";
        var current = new List<string>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            string key = $"{r.GetString(0)}:{r.GetInt64(1)}";
            if (!string.Equals(key, currentKey, StringComparison.Ordinal))
            {
                if (current.Count >= 2) groups.Add((currentKey, current));
                currentKey = key;
                current = new List<string>();
            }
            current.Add(r.GetString(2));
        }
        if (current.Count >= 2) groups.Add((currentKey, current));
        return groups;
    }

    public sealed record VariantCandidate(string PromptHash, List<string> Paths, int SeedCount, Dictionary<string, string> SeedByPath);

    public List<VariantCandidate> GetPromptVariantGroups(int maxGroups = 80, int maxMembers = 24)
    {
        var groups = new List<VariantCandidate>();
        using var conn = Open();
        var hashes = new List<(string Hash, int Count)>();
        using (var cmd = conn.CreateCommand())
        {
            cmd.CommandText = """
                SELECT prompt_hash, COUNT(*) FROM images
                WHERE prompt_hash <> '' GROUP BY prompt_hash
                HAVING COUNT(*) >= 2 AND COUNT(*) <= 500
                ORDER BY COUNT(*) DESC, MAX(mtime) DESC LIMIT @lim
                """;
            cmd.Parameters.AddWithValue("@lim", maxGroups * 2);
            using var r = cmd.ExecuteReader();
            while (r.Read()) hashes.Add((r.GetString(0), r.GetInt32(1)));
        }

        var seedRx = new Regex("(?:\"seed\"\\s*:\\s*|Seed:\\s*)(\\d+)", RegexOptions.IgnoreCase | RegexOptions.Compiled);
        foreach (var (hash, _) in hashes)
        {
            if (groups.Count >= maxGroups) break;
            var members = new List<(string Path, string Exif)>();
            using (var cmd = conn.CreateCommand())
            {
                cmd.CommandText = "SELECT path, exif FROM images WHERE prompt_hash=@h ORDER BY mtime DESC, name ASC LIMIT @lim";
                cmd.Parameters.AddWithValue("@h", hash);
                cmd.Parameters.AddWithValue("@lim", maxMembers);
                using var r = cmd.ExecuteReader();
                while (r.Read()) members.Add((r.GetString(0), r.GetString(1)));
            }
            var paths = new List<string>();
            var seeds = new HashSet<string>(StringComparer.Ordinal);
            var seedByPath = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (path, exif) in members)
            {
                if (!PathSafety.IsInGalleryRoots(this, path)) continue;
                paths.Add(path);
                var m = seedRx.Match(exif ?? "");
                if (m.Success)
                {
                    seeds.Add(m.Groups[1].Value);
                    seedByPath[path] = m.Groups[1].Value;
                }
            }
            if (paths.Count >= 2) groups.Add(new VariantCandidate(hash, paths, seeds.Count, seedByPath));
        }
        return groups;
    }

    // ---- 重复分组忽略（误报不再提示；只记签名，不动任何图片） ----

    public HashSet<string> GetIgnoredDuplicateSignatures()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT signature FROM dup_ignores";
        using var r = cmd.ExecuteReader();
        while (r.Read()) set.Add(r.GetString(0));
        return set;
    }

    public void IgnoreDuplicateGroup(string signature, string kind, int memberCount)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT OR REPLACE INTO dup_ignores(signature, kind, member_count, created_at) VALUES(@s, @k, @c, @t)";
        cmd.Parameters.AddWithValue("@s", signature);
        cmd.Parameters.AddWithValue("@k", kind ?? "");
        cmd.Parameters.AddWithValue("@c", memberCount);
        cmd.Parameters.AddWithValue("@t", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        cmd.ExecuteNonQuery();
    }

    public bool UnignoreDuplicateGroup(string signature)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM dup_ignores WHERE signature=@s";
        cmd.Parameters.AddWithValue("@s", signature);
        return cmd.ExecuteNonQuery() > 0;
    }

    /// <summary>按标签类型统计被图片引用的次数（模型/ LoRA 健康检查用）。</summary>
    public List<(string Name, string Type, int Count)> GetTagUsageCounts(string[] types)
    {
        var list = new List<(string, string, int)>();
        if (types.Length == 0) return list;
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        var names = new List<string>();
        for (int i = 0; i < types.Length; i++)
        {
            string pn = $"@t{i}";
            names.Add(pn);
            cmd.Parameters.AddWithValue(pn, types[i]);
        }
        cmd.CommandText = $"""
            SELECT t.name, t.type, COUNT(DISTINCT it.image_path)
            FROM tags t JOIN image_tags it ON it.tag_id = t.id
            WHERE t.type IN ({string.Join(",", names)})
            GROUP BY t.id ORDER BY COUNT(DISTINCT it.image_path) DESC, t.name ASC
            """;
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), r.GetString(1), r.GetInt32(2)));
        return list;
    }

    // ---- 细化参数预设 ----

    public List<Dictionary<string, object?>> ListRefinePresets()
    {
        var list = new List<Dictionary<string, object?>>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id, name, mode, params_json, created_at, updated_at FROM refine_presets ORDER BY updated_at DESC, id DESC";
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            list.Add(new Dictionary<string, object?>
            {
                ["id"] = r.GetInt64(0), ["name"] = r.GetString(1), ["mode"] = r.GetString(2),
                ["params_json"] = r.GetString(3), ["created_at"] = r.GetInt64(4), ["updated_at"] = r.GetInt64(5),
            });
        }
        return list;
    }

    public long SaveRefinePreset(long id, string name, string mode, string paramsJson)
    {
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        if (id > 0)
        {
            cmd.CommandText = "UPDATE refine_presets SET name=@n, mode=@m, params_json=@p, updated_at=@u WHERE id=@id";
            cmd.Parameters.AddWithValue("@id", id);
            cmd.Parameters.AddWithValue("@n", name);
            cmd.Parameters.AddWithValue("@m", mode);
            cmd.Parameters.AddWithValue("@p", paramsJson);
            cmd.Parameters.AddWithValue("@u", now);
            if (cmd.ExecuteNonQuery() <= 0) throw new InvalidOperationException("预设不存在或已被删除");
            return id;
        }
        cmd.CommandText = "INSERT INTO refine_presets(name, mode, params_json, created_at, updated_at) VALUES(@n, @m, @p, @t, @u); SELECT last_insert_rowid();";
        cmd.Parameters.AddWithValue("@n", name);
        cmd.Parameters.AddWithValue("@m", mode);
        cmd.Parameters.AddWithValue("@p", paramsJson);
        cmd.Parameters.AddWithValue("@t", now);
        cmd.Parameters.AddWithValue("@u", now);
        return (long)cmd.ExecuteScalar()!;
    }

    public bool DeleteRefinePreset(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM refine_presets WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        return cmd.ExecuteNonQuery() > 0;
    }

    public Dictionary<string, object?>? GetRefinePreset(long id)
        => ListRefinePresets().FirstOrDefault(p => Convert.ToInt64(p["id"]) == id);

    // ---- 智能相册（动态保存的筛选条件） ----

    public List<Dictionary<string, object?>> ListSmartAlbums()
    {
        var list = new List<Dictionary<string, object?>>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id, name, query_json, created_at, updated_at FROM smart_albums ORDER BY updated_at DESC, id DESC";
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            list.Add(new Dictionary<string, object?>
            {
                ["id"] = r.GetInt64(0), ["name"] = r.GetString(1), ["query_json"] = r.GetString(2),
                ["created_at"] = r.GetInt64(3), ["updated_at"] = r.GetInt64(4),
            });
        }
        return list;
    }

    public long SaveSmartAlbum(long id, string name, string queryJson)
    {
        long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        if (id > 0)
        {
            cmd.CommandText = "UPDATE smart_albums SET name=@n, query_json=@q, updated_at=@u WHERE id=@id";
            cmd.Parameters.AddWithValue("@id", id);
        }
        else
        {
            cmd.CommandText = "INSERT INTO smart_albums(name, query_json, created_at, updated_at) VALUES(@n, @q, @t, @u); SELECT last_insert_rowid();";
            cmd.Parameters.AddWithValue("@t", now);
        }
        cmd.Parameters.AddWithValue("@n", name);
        cmd.Parameters.AddWithValue("@q", queryJson);
        cmd.Parameters.AddWithValue("@u", now);
        if (id <= 0) return (long)cmd.ExecuteScalar()!;
        if (cmd.ExecuteNonQuery() <= 0) throw new InvalidOperationException("智能相册不存在或已被删除");
        return id;
    }

    public bool DeleteSmartAlbum(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM smart_albums WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        return cmd.ExecuteNonQuery() > 0;
    }
}