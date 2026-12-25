using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed partial class GalleryDb
{
    private static readonly string[] FilterableTypes = { "Model", "lora", "Sampler", "size", "custom", "user_tag" };

    public List<TagCountItem> GetBasicInfoTags()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            SELECT t.id, t.name, t.type, COUNT(it.image_path) AS cnt
            FROM tags t JOIN image_tags it ON it.tag_id = t.id
            INNER JOIN images i ON i.path = it.image_path
            WHERE t.type IN ('Model','lora','Sampler','size','custom','user_tag')
            GROUP BY t.id
            ORDER BY t.type ASC, cnt DESC, t.name ASC
            """;
        var list = new List<TagCountItem>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(new TagCountItem(r.GetInt64(0), r.GetString(1), r.GetString(2), r.GetInt64(3)));
        return list;
    }

    public List<TagCountItem> GetImageTags(string path)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT t.id, t.name, t.type FROM tags t JOIN image_tags it ON it.tag_id=t.id WHERE it.image_path=@p ORDER BY t.id";
        cmd.Parameters.AddWithValue("@p", path);
        var list = new List<TagCountItem>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(new TagCountItem(r.GetInt64(0), r.GetString(1), r.GetString(2), 0));
        return list;
    }

    public bool ToggleCustomTag(string imgPath, long tagId)
    {
        using var conn = Open();
        using var check = conn.CreateCommand();
        check.CommandText = "SELECT COUNT(*) FROM image_tags WHERE image_path=@p AND tag_id=@t";
        check.Parameters.AddWithValue("@p", imgPath);
        check.Parameters.AddWithValue("@t", tagId);
        long exists = (long)check.ExecuteScalar()!;
        using var cmd = conn.CreateCommand();
        cmd.Parameters.AddWithValue("@p", imgPath);
        cmd.Parameters.AddWithValue("@t", tagId);
        if (exists > 0)
        {
            cmd.CommandText = "DELETE FROM image_tags WHERE image_path=@p AND tag_id=@t";
            cmd.ExecuteNonQuery();
            return false;
        }
        cmd.CommandText = "INSERT OR IGNORE INTO image_tags(image_path,tag_id) VALUES(@p,@t)";
        cmd.ExecuteNonQuery();
        return true;
    }

    internal static long EnsureTag(SqliteConnection conn, SqliteTransaction tx, string name, string type)
    {
        using (var ins = conn.CreateCommand())
        {
            ins.Transaction = tx;
            ins.CommandText = "INSERT INTO tags(name,type) VALUES(@n,@t) ON CONFLICT(name,type) DO NOTHING";
            ins.Parameters.AddWithValue("@n", name);
            ins.Parameters.AddWithValue("@t", type);
            ins.ExecuteNonQuery();
        }
        using var q = conn.CreateCommand();
        q.Transaction = tx;
        q.CommandText = "SELECT id FROM tags WHERE name=@n AND type=@t";
        q.Parameters.AddWithValue("@n", name);
        q.Parameters.AddWithValue("@t", type);
        return (long)q.ExecuteScalar()!;
    }

    internal static void LinkTag(SqliteConnection conn, SqliteTransaction tx, string imagePath, long tagId)
    {
        using var ins = conn.CreateCommand();
        ins.Transaction = tx;
        ins.CommandText = "INSERT OR IGNORE INTO image_tags(image_path,tag_id) VALUES(@p,@t)";
        ins.Parameters.AddWithValue("@p", imagePath);
        ins.Parameters.AddWithValue("@t", tagId);
        ins.ExecuteNonQuery();
    }

    private static string EscapeLike(string s) => s.Replace("|", "||").Replace("%", "|%").Replace("_", "|_");
}
