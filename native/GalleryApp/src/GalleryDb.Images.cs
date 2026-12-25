using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed partial class GalleryDb
{
    public List<ImageRow> SearchImages(string keyword, List<string> folderPaths, List<long> andTags, int offset, int limit)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        var where = new List<string>();

        var cleanFolders = (folderPaths ?? new List<string>()).Where(f => !string.IsNullOrWhiteSpace(f)).Select(f => f.TrimEnd('\\', '/')).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (cleanFolders.Count > 0)
        {
            var clauses = new List<string>();
            for (int i = 0; i < cleanFolders.Count; i++)
            {
                clauses.Add($"(@f{i} = '' OR folder = @f{i} OR folder LIKE @f{i}s ESCAPE '|')");
                cmd.Parameters.AddWithValue($"@f{i}", cleanFolders[i]);
                cmd.Parameters.AddWithValue($"@f{i}s", cleanFolders[i] + "\\%");
            }
            where.Add("(" + string.Join(" OR ", clauses) + ")");
        }

        if (!string.IsNullOrWhiteSpace(keyword))
        {
            where.Add("(name LIKE @kw ESCAPE '|' OR exif LIKE @kw ESCAPE '|')");
            cmd.Parameters.AddWithValue("@kw", "%" + EscapeLike(keyword.Trim()) + "%");
        }

        var distinctTags = (andTags ?? new List<long>()).Distinct().ToList();
        if (distinctTags.Count > 0)
        {
            var tagParams = new List<string>();
            for (int i = 0; i < distinctTags.Count; i++)
            {
                tagParams.Add($"@t{i}");
                cmd.Parameters.AddWithValue($"@t{i}", distinctTags[i]);
            }
            where.Add($"path IN (SELECT image_path FROM image_tags WHERE tag_id IN ({string.Join(",", tagParams)}) GROUP BY image_path HAVING COUNT(DISTINCT tag_id) = {distinctTags.Count})");
        }

        cmd.CommandText = $"SELECT path, name, folder, date, mtime, size, COALESCE(width,0), COALESCE(height,0), exif, COALESCE(arch_hash,''), COALESCE(prompt_hash,'') FROM images {(where.Count > 0 ? "WHERE " + string.Join(" AND ", where) : "")} ORDER BY mtime DESC, name ASC LIMIT @lim OFFSET @off";
        cmd.Parameters.AddWithValue("@lim", limit);
        cmd.Parameters.AddWithValue("@off", Math.Max(0, offset));

        var list = new List<ImageRow>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            list.Add(new ImageRow
            {
                Path = r.GetString(0),
                Name = r.GetString(1),
                Folder = r.GetString(2),
                Date = r.GetString(3),
                Mtime = r.GetInt64(4),
                Size = r.GetInt64(5),
                Width = r.GetInt32(6),
                Height = r.GetInt32(7),
                Exif = r.GetString(8),
                ArchHash = r.GetString(9),
                PromptHash = r.GetString(10),
            });
        }
        return list;
    }

    public string? GetExif(string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT exif FROM images WHERE path=@p";
        cmd.Parameters.AddWithValue("@p", path);
        return cmd.ExecuteScalar() as string;
    }

    public Dictionary<string, long> GetAllImageMtimes()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT path, mtime FROM images";
        var dict = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        using var r = cmd.ExecuteReader();
        while (r.Read()) dict[r.GetString(0)] = r.GetInt64(1);
        return dict;
    }

    public HashSet<string> GetAllImagePaths()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT path FROM images";
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using var r = cmd.ExecuteReader();
        while (r.Read()) set.Add(r.GetString(0));
        return set;
    }

    public void UpsertImage(ParsedFile pf)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        UpsertImageCore(conn, tx, pf.Path, pf.Name, pf.Folder, pf.Date, pf.Mtime, pf.Size, pf.Exif, pf.Tags, pf.Width, pf.Height, pf.ArchHash, pf.PromptHash);
        tx.Commit();
    }

    private static void UpsertImageCore(SqliteConnection conn, SqliteTransaction tx, string path, string name, string folder, string date, long mtime, long size, string exif, List<(string Name, string Type)> tags, int width = 0, int height = 0, string archHash = "", string promptHash = "")
    {
        string normPath = Path.GetFullPath(path);
        using (var cmd = conn.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                INSERT INTO images(path,name,folder,date,mtime,size,exif,width,height,arch_hash,prompt_hash)
                VALUES(@p,@n,@f,@d,@m,@s,@e,@w,@h,@ah,@ph)
                ON CONFLICT(path) DO UPDATE SET name=excluded.name, folder=excluded.folder, date=excluded.date, mtime=excluded.mtime, size=excluded.size, exif=excluded.exif,
                  width=CASE WHEN excluded.width>0 THEN excluded.width ELSE images.width END,
                  height=CASE WHEN excluded.height>0 THEN excluded.height ELSE images.height END,
                  arch_hash=CASE WHEN excluded.arch_hash<>'' THEN excluded.arch_hash ELSE images.arch_hash END,
                  prompt_hash=CASE WHEN excluded.prompt_hash<>'' THEN excluded.prompt_hash ELSE images.prompt_hash END
                """;
            cmd.Parameters.AddWithValue("@p", normPath);
            cmd.Parameters.AddWithValue("@n", name);
            cmd.Parameters.AddWithValue("@f", folder);
            cmd.Parameters.AddWithValue("@d", date);
            cmd.Parameters.AddWithValue("@m", mtime);
            cmd.Parameters.AddWithValue("@s", size);
            cmd.Parameters.AddWithValue("@e", exif);
            cmd.Parameters.AddWithValue("@w", width);
            cmd.Parameters.AddWithValue("@h", height);
            cmd.Parameters.AddWithValue("@ah", archHash);
            cmd.Parameters.AddWithValue("@ph", promptHash);
            cmd.ExecuteNonQuery();
        }
        if (tags.Count > 0)
        {
            using (var del = conn.CreateCommand())
            {
                del.Transaction = tx;
                del.CommandText = "DELETE FROM image_tags WHERE image_path=@p AND tag_id IN (SELECT id FROM tags WHERE type IN ('Model','lora','Sampler','size'))";
                del.Parameters.AddWithValue("@p", normPath);
                del.ExecuteNonQuery();
            }
            foreach (var (tn, tt) in tags.Where(t => !string.IsNullOrWhiteSpace(t.Name)).Distinct())
            {
                long tid = EnsureTag(conn, tx, tn.Trim(), tt);
                LinkTag(conn, tx, normPath, tid);
            }
        }
    }

    public void RemoveImages(IEnumerable<string> paths)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var p in paths)
        {
            using var c1 = conn.CreateCommand();
            c1.Transaction = tx;
            c1.CommandText = "DELETE FROM image_tags WHERE image_path=@p; DELETE FROM images WHERE path=@p; DELETE FROM file_fingerprints WHERE image_path=@p;";
            c1.Parameters.AddWithValue("@p", p);
            c1.ExecuteNonQuery();
        }
        ExecTx(conn, tx, "DELETE FROM tags WHERE type NOT IN ('custom','user_tag') AND id NOT IN (SELECT tag_id FROM image_tags)");
        tx.Commit();
    }

    private static void ExecTx(SqliteConnection conn, SqliteTransaction tx, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }
}
