using System.Text.Json;

namespace GalleryApp;

public sealed partial class GalleryDb
{
    public List<Dictionary<string, object?>> GetAllLoraMetaRows()
    {
        var list = new List<Dictionary<string, object?>>();
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT key, alias, trigger_words, notes, favorite, cover_path, tags_text FROM lora_meta";
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            list.Add(new Dictionary<string, object?>
            {
                ["key"] = r.GetString(0), ["alias"] = r.GetString(1), ["trigger_words"] = r.GetString(2),
                ["notes"] = r.GetString(3), ["favorite"] = r.GetInt32(4) != 0, ["cover_path"] = r.GetString(5),
                ["tags_text"] = r.GetString(6),
            });
        }
        return list;
    }

    public void SaveLoraMeta(string key, string alias, string triggerWords, string notes, bool favorite, string coverPath, string tagsText)
    {
        string k = (key ?? "").Trim();
        if (k.Length == 0 || k.Length > 200) throw new ArgumentException("LoRA 标识不能为空且不超过 200 字");
        if ((notes?.Length ?? 0) > 5000 || (triggerWords?.Length ?? 0) > 2000) throw new ArgumentException("备注或触发词文本过长");
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO lora_meta(key, alias, trigger_words, notes, favorite, cover_path, tags_text, updated_at)
            VALUES(@k,@a,@tw,@n,@f,@c,@t,@u)
            ON CONFLICT(key) DO UPDATE SET alias=excluded.alias, trigger_words=excluded.trigger_words, notes=excluded.notes,
              favorite=excluded.favorite, cover_path=excluded.cover_path, tags_text=excluded.tags_text, updated_at=excluded.updated_at
            """;
        cmd.Parameters.AddWithValue("@k", k);
        cmd.Parameters.AddWithValue("@a", (alias ?? "").Trim());
        cmd.Parameters.AddWithValue("@tw", triggerWords ?? "");
        cmd.Parameters.AddWithValue("@n", notes ?? "");
        cmd.Parameters.AddWithValue("@f", favorite ? 1 : 0);
        cmd.Parameters.AddWithValue("@c", coverPath ?? "");
        cmd.Parameters.AddWithValue("@t", tagsText ?? "");
        cmd.Parameters.AddWithValue("@u", DateTime.UtcNow.Ticks);
        cmd.ExecuteNonQuery();
    }

    public List<string> GetLoraDirs()
    {
        string? json = GetMeta("lora_dirs");
        if (!string.IsNullOrWhiteSpace(json))
        {
            try
            {
                var saved = JsonSerializer.Deserialize<List<string>>(json);
                if (saved != null && saved.Count > 0) return saved;
            }
            catch { }
        }
        // 无保存配置时，从已绑定目录动态推导常见的 ComfyUI models/loras 位置，不内置任何本机路径。
        var found = new List<string>();
        foreach (string bound in GetBoundDirs())
        {
            try
            {
                string? parent = Directory.GetParent(bound.TrimEnd('\\', '/'))?.FullName;
                if (parent == null) continue;
                string candidate = Path.Combine(parent, "models", "loras");
                if (Directory.Exists(candidate)
                    && !found.Contains(candidate, StringComparer.OrdinalIgnoreCase))
                    found.Add(candidate);
            }
            catch { }
        }
        return found;
    }

    public void SaveLoraDirs(List<string> dirs)
    {
        SetMeta("lora_dirs", JsonSerializer.Serialize(dirs));
    }
}
