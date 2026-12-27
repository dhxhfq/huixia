using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed record CollectionInfo(long Id, string Name, string Note, long Count);

public sealed partial class GalleryDb
{
    public const int MaxBatchSize = 1000;

    public void UpdateAssetMeta(List<string> paths, int? rating, int? status, string? comment)
    {
        if (paths == null || paths.Count == 0) return;
        if (paths.Count > MaxBatchSize) throw new ArgumentException($"单次批量操作最多 {MaxBatchSize} 张");
        if (rating is < 0 or > 5) throw new ArgumentException("评分必须在 0–5 之间");
        if (status is < 0 or > 3) throw new ArgumentException("状态值必须在 0–3 之间（1 精选通过 / 2 淘汰 / 3 待精修）");
        long now = DateTime.UtcNow.Ticks;

        using var conn = Open();
        using var tx = conn.BeginTransaction();
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            INSERT INTO asset_meta(image_path, rating, status, comment, updated_at)
            VALUES(@p, COALESCE(@r, 0), COALESCE(@s, 0), COALESCE(@c, ''), @u)
            ON CONFLICT(image_path) DO UPDATE SET
              rating = COALESCE(@r, asset_meta.rating),
              status = COALESCE(@s, asset_meta.status),
              comment = COALESCE(@c, asset_meta.comment),
              updated_at = @u
            """;
        var pP = cmd.Parameters.Add("@p", SqliteType.Text);
        var pR = cmd.Parameters.Add("@r", SqliteType.Integer);
        var pS = cmd.Parameters.Add("@s", SqliteType.Integer);
        var pC = cmd.Parameters.Add("@c", SqliteType.Text);
        var pU = cmd.Parameters.Add("@u", SqliteType.Integer);
        pU.Value = now;
        foreach (string p in paths.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            pP.Value = Path.GetFullPath(p);
            pR.Value = rating.HasValue ? rating.Value : DBNull.Value;
            pS.Value = status.HasValue ? status.Value : DBNull.Value;
            pC.Value = comment != null ? comment : DBNull.Value;
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public (int Rating, int Status, string Comment) GetAssetMeta(string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT rating, status, comment FROM asset_meta WHERE image_path=@p";
        cmd.Parameters.AddWithValue("@p", path);
        using var r = cmd.ExecuteReader();
        if (r.Read()) return (r.GetInt32(0), r.GetInt32(1), r.GetString(2));
        return (0, 0, "");
    }

    public void BatchUserTags(List<string> paths, string tagName, string op)
    {
        if (paths == null || paths.Count == 0) return;
        if (paths.Count > MaxBatchSize) throw new ArgumentException($"单次批量操作最多 {MaxBatchSize} 张");
        string name = (tagName ?? "").Trim();
        if (name.Length == 0 || name.Length > 50) throw new ArgumentException("标签名不能为空且不超过 50 字");
        if (op != "add" && op != "remove") throw new ArgumentException("op 仅支持 add 或 remove");

        using var conn = Open();
        using var tx = conn.BeginTransaction();
        long tagId = EnsureTag(conn, tx, name, "user_tag");
        foreach (string p in paths.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = op == "add"
                ? "INSERT OR IGNORE INTO image_tags(image_path, tag_id) VALUES(@p, @t)"
                : "DELETE FROM image_tags WHERE image_path=@p AND tag_id=@t";
            cmd.Parameters.AddWithValue("@p", Path.GetFullPath(p));
            cmd.Parameters.AddWithValue("@t", tagId);
            cmd.ExecuteNonQuery();
        }
        using (var clean = conn.CreateCommand())
        {
            clean.Transaction = tx;
            clean.CommandText = "DELETE FROM tags WHERE type='user_tag' AND id NOT IN (SELECT tag_id FROM image_tags)";
            clean.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public void BatchSetFavorite(List<string> paths, bool active)
    {
        if (paths == null || paths.Count == 0) return;
        if (paths.Count > MaxBatchSize) throw new ArgumentException($"单次批量操作最多 {MaxBatchSize} 张");
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (string p in paths.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = active
                ? "INSERT OR IGNORE INTO image_tags(image_path, tag_id) VALUES(@p, 1)"
                : "DELETE FROM image_tags WHERE image_path=@p AND tag_id=1";
            cmd.Parameters.AddWithValue("@p", Path.GetFullPath(p));
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public List<CollectionInfo> GetCollections()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT c.id, c.name, c.note, (SELECT COUNT(*) FROM collection_images ci WHERE ci.collection_id=c.id) AS cnt
            FROM collections c ORDER BY c.name COLLATE NOCASE
            """;
        var list = new List<CollectionInfo>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(new CollectionInfo(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetInt64(3)));
        return list;
    }

    public long CreateCollection(string name, string note)
    {
        string clean = (name ?? "").Trim();
        if (clean.Length == 0 || clean.Length > 80) throw new ArgumentException("相册名称不能为空且不超过 80 字");
        if (note != null && note.Length > 10000) throw new ArgumentException("相册说明过长（最多 10000 字）");
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO collections(name, note, created_at) VALUES(@n, @note, @t); SELECT last_insert_rowid();";
        cmd.Parameters.AddWithValue("@n", clean);
        cmd.Parameters.AddWithValue("@note", note ?? "");
        cmd.Parameters.AddWithValue("@t", DateTime.UtcNow.Ticks);
        try { return (long)cmd.ExecuteScalar()!; }
        catch (SqliteException ex) when (ex.SqliteErrorCode == 19)
        {
            throw new InvalidOperationException("同名虚拟相册已存在，请换个名字");
        }
    }

    public void UpdateCollection(long id, string name, string note)
    {
        string clean = (name ?? "").Trim();
        if (clean.Length == 0 || clean.Length > 80) throw new ArgumentException("相册名称不能为空且不超过 80 字");
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE collections SET name=@n, note=@note WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        cmd.Parameters.AddWithValue("@n", clean);
        cmd.Parameters.AddWithValue("@note", note ?? "");
        if (cmd.ExecuteNonQuery() == 0) throw new InvalidOperationException("虚拟相册不存在");
    }

    public void DeleteCollection(long id)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        ExecCol(conn, tx, "DELETE FROM collection_images WHERE collection_id=@id", id);
        ExecCol(conn, tx, "DELETE FROM collections WHERE id=@id", id);
        tx.Commit();
    }

    public void ModifyCollectionItems(long collectionId, List<string> paths, string op)
    {
        if (paths == null || paths.Count == 0) return;
        if (paths.Count > MaxBatchSize) throw new ArgumentException($"单次批量操作最多 {MaxBatchSize} 张");
        if (op != "add" && op != "remove") throw new ArgumentException("op 仅支持 add 或 remove");
        using var conn = Open();
        using (var check = conn.CreateCommand())
        {
            check.CommandText = "SELECT COUNT(*) FROM collections WHERE id=@id";
            check.Parameters.AddWithValue("@id", collectionId);
            if ((long)check.ExecuteScalar()! == 0) throw new InvalidOperationException("目标虚拟相册不存在");
        }
        using var tx = conn.BeginTransaction();
        foreach (string p in paths.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = op == "add"
                ? "INSERT OR IGNORE INTO collection_images(collection_id, image_path) VALUES(@c, @p)"
                : "DELETE FROM collection_images WHERE collection_id=@c AND image_path=@p";
            cmd.Parameters.AddWithValue("@c", collectionId);
            cmd.Parameters.AddWithValue("@p", Path.GetFullPath(p));
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public List<(long Id, string Name)> GetCollectionsOfImage(string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT c.id, c.name FROM collections c JOIN collection_images ci ON ci.collection_id=c.id WHERE ci.image_path=@p ORDER BY c.name";
        cmd.Parameters.AddWithValue("@p", path);
        var list = new List<(long, string)>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetInt64(0), r.GetString(1)));
        return list;
    }

    /// <summary>
    /// 仅用户显式永久删除时清理用户数据；目录解绑或外部暂时离线仅移出 images 索引，保留 asset_meta 以便重连。
    /// </summary>
    public void PurgeUserMetaForPaths(List<string> paths)
    {
        if (paths == null || paths.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (string p in paths)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM asset_meta WHERE image_path=@p; DELETE FROM collection_images WHERE image_path=@p; DELETE FROM file_fingerprints WHERE image_path=@p;";
            cmd.Parameters.AddWithValue("@p", p);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private static void ExecCol(SqliteConnection conn, SqliteTransaction tx, string sql, long id)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("@id", id);
        cmd.ExecuteNonQuery();
    }
}
