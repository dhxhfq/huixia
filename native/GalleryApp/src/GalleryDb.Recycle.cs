using Microsoft.Data.Sqlite;

namespace GalleryApp;

/// <summary>
/// 回收站原路径映射（落在数据库里，不再依赖浏览器 localStorage——原生版每次启动端口随机，localStorage 跨重启会丢）
/// 与外观/偏好设置（theme、thumb_size）持久化。
/// </summary>
public sealed partial class GalleryDb
{
    public void UpsertRecycleOrigin(string recyclePath, string originPath)
    {
        string rp = Path.GetFullPath(recyclePath);
        string op = Path.GetFullPath(originPath);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO recycle_origins(recycle_path, origin_path, moved_at) VALUES(@r, @o, @t)
            ON CONFLICT(recycle_path) DO UPDATE SET origin_path=excluded.origin_path, moved_at=excluded.moved_at
            """;
        cmd.Parameters.AddWithValue("@r", rp);
        cmd.Parameters.AddWithValue("@o", op);
        cmd.Parameters.AddWithValue("@t", DateTimeOffset.UtcNow.ToUnixTimeSeconds());
        cmd.ExecuteNonQuery();
    }

    public void DeleteRecycleOrigin(string recyclePath)
    {
        if (string.IsNullOrWhiteSpace(recyclePath)) return;
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "DELETE FROM recycle_origins WHERE recycle_path=@r";
        cmd.Parameters.AddWithValue("@r", Path.GetFullPath(recyclePath));
        cmd.ExecuteNonQuery();
    }

    public void DeleteRecycleOrigins(IEnumerable<string> recyclePaths)
    {
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (string p in recyclePaths)
        {
            if (string.IsNullOrWhiteSpace(p)) continue;
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM recycle_origins WHERE recycle_path=@r";
            cmd.Parameters.AddWithValue("@r", p);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public Dictionary<string, string> GetRecycleOrigins()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT recycle_path, origin_path FROM recycle_origins ORDER BY moved_at DESC";
        var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        using var r = cmd.ExecuteReader();
        while (r.Read()) dict[r.GetString(0)] = r.GetString(1);
        return dict;
    }

    public string GetSetting(string key, string defaultValue = "")
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value FROM app_settings WHERE key=@k";
        cmd.Parameters.AddWithValue("@k", key);
        return cmd.ExecuteScalar() as string ?? defaultValue;
    }

    public void SetSetting(string key, string value)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO app_settings(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
        cmd.Parameters.AddWithValue("@k", key);
        cmd.Parameters.AddWithValue("@v", value);
        cmd.ExecuteNonQuery();
    }

    /// <summary>启动时清理历史遗留：孤儿指纹、全空的 asset_meta / lora_meta 行（测试空壳或已清空记录）。</summary>
    public int PurgeOrphanData()
    {
        using var conn = Open();
        int changes = 0;
        changes += ExecCount(conn, "DELETE FROM file_fingerprints WHERE image_path NOT IN (SELECT path FROM images)");
        changes += ExecCount(conn, "DELETE FROM image_hashes WHERE image_path NOT IN (SELECT path FROM images)");
        changes += ExecCount(conn, "DELETE FROM asset_meta WHERE rating=0 AND status=0 AND comment=''");
        changes += ExecCount(conn, "DELETE FROM lora_meta WHERE alias='' AND trigger_words='' AND notes='' AND favorite=0 AND cover_path='' AND tags_text=''");
        return changes;
    }

    private static int ExecCount(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        return cmd.ExecuteNonQuery();
    }
}