using System.Security.Cryptography;
using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed partial class GalleryDb
{
    public static string ComputeFastHash(string path, long size)
    {
        const int block = 65536;
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        byte[] buffer = new byte[block];
        using var sha = SHA256.Create();
        int readHead = fs.Read(buffer, 0, block);
        byte[] headHash = sha.ComputeHash(buffer.AsSpan(0, readHead).ToArray());

        byte[] combined;
        if (size <= block * 3)
        {
            combined = headHash;
        }
        else
        {
            fs.Position = Math.Max(0, size / 2 - block / 2);
            int readMid = fs.Read(buffer, 0, block);
            fs.Position = Math.Max(0, size - block);
            int readTail = fs.Read(buffer, 0, block);
            byte[] mid = sha.ComputeHash(buffer.AsSpan(0, readMid).ToArray());
            // 读中间后 buffer 被改写前已先取哈希，重新读尾部后算尾哈希
            byte[] tail = sha.ComputeHash(buffer.AsSpan(0, readTail).ToArray());
            combined = new byte[headHash.Length + mid.Length + tail.Length];
            headHash.CopyTo(combined, 0);
            mid.CopyTo(combined, headHash.Length);
            tail.CopyTo(combined, headHash.Length * 2);
        }
        return Convert.ToHexString(SHA256.HashData(combined))[..24];
    }

    public void UpsertFingerprint(string path, long size, string hash)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO file_fingerprints(image_path,size,hash) VALUES(@p,@s,@h) ON CONFLICT(image_path) DO UPDATE SET size=excluded.size, hash=excluded.hash";
        cmd.Parameters.AddWithValue("@p", path);
        cmd.Parameters.AddWithValue("@s", size);
        cmd.Parameters.AddWithValue("@h", hash);
        cmd.ExecuteNonQuery();
    }

    public Dictionary<string, (long Size, string Hash)> GetAllFingerprints()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT image_path, size, hash FROM file_fingerprints";
        var dict = new Dictionary<string, (long, string)>(StringComparer.OrdinalIgnoreCase);
        using var r = cmd.ExecuteReader();
        while (r.Read()) dict[r.GetString(0)] = (r.GetInt64(1), r.GetString(2));
        return dict;
    }

    /// <summary>
    /// 外部改名/移动重连：旧索引路径消失、新路径出现且大小+快速内容指纹一致时，
    /// 将旧路径的评分/状态/备注、自定义标签与收藏、虚拟相册关系整体迁移到新路径（单事务原子执行）。
    /// </summary>
    public int ReconnectMovedFiles(Dictionary<string, string> oldToNew)
    {
        if (oldToNew.Count == 0) return 0;
        int moved = 0;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (var (oldPath, newPath) in oldToNew)
        {
            ExecWith(conn, tx, "UPDATE OR IGNORE asset_meta SET image_path=@new WHERE image_path=@old", oldPath, newPath);
            ExecWith(conn, tx, "DELETE FROM asset_meta WHERE image_path=@old", oldPath, null);
            ExecWith(conn, tx, "UPDATE OR IGNORE collection_images SET image_path=@new WHERE image_path=@old", oldPath, newPath);
            ExecWith(conn, tx, "DELETE FROM collection_images WHERE image_path=@old", oldPath, null);
            // 收藏与自定义标签迁移（排除由图片内容决定的自动标签）
            using (var c = conn.CreateCommand())
            {
                c.Transaction = tx;
                c.CommandText = "INSERT OR IGNORE INTO image_tags(image_path,tag_id) SELECT @new, tag_id FROM image_tags WHERE image_path=@old AND tag_id IN (SELECT id FROM tags WHERE type IN ('custom','user_tag'))";
                c.Parameters.AddWithValue("@old", oldPath);
                c.Parameters.AddWithValue("@new", newPath);
                c.ExecuteNonQuery();
            }
            ExecWith(conn, tx, "DELETE FROM file_fingerprints WHERE image_path=@old", oldPath, null);
            moved++;
        }
        tx.Commit();
        return moved;
    }

    private static void ExecWith(SqliteConnection conn, SqliteTransaction tx, string sql, string oldPath, string? newPath)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = sql;
        if (sql.Contains("@old")) cmd.Parameters.AddWithValue("@old", oldPath);
        if (sql.Contains("@new") && newPath != null) cmd.Parameters.AddWithValue("@new", newPath);
        cmd.ExecuteNonQuery();
    }

    public List<(string Path, long Size)> GetMissingFingerprints()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT i.path, i.size FROM images i LEFT JOIN file_fingerprints f ON f.image_path=i.path WHERE f.image_path IS NULL OR f.size <> i.size";
        var list = new List<(string, long)>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), r.GetInt64(1)));
        return list;
    }

    public List<(string Path, string Exif, long Size)> GetImagesNeedingMetaBackfill(int limit = 5000)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT path, exif, size FROM images WHERE width=0 OR arch_hash='' OR prompt_hash='' LIMIT @l";
        cmd.Parameters.AddWithValue("@l", limit);
        var list = new List<(string, string, long)>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add((r.GetString(0), r.GetString(1), r.GetInt64(2)));
        return list;
    }

    public void BackfillMeta(string path, int width, int height, string archHash, string promptHash)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE images SET width=CASE WHEN @w>0 THEN @w ELSE width END, height=CASE WHEN @h>0 THEN @h ELSE height END, arch_hash=CASE WHEN @ah<>'' THEN @ah ELSE arch_hash END, prompt_hash=CASE WHEN @ph<>'' THEN @ph ELSE prompt_hash END WHERE path=@p";
        cmd.Parameters.AddWithValue("@p", path);
        cmd.Parameters.AddWithValue("@w", width);
        cmd.Parameters.AddWithValue("@h", height);
        cmd.Parameters.AddWithValue("@ah", archHash);
        cmd.Parameters.AddWithValue("@ph", promptHash);
        cmd.ExecuteNonQuery();
    }
}
