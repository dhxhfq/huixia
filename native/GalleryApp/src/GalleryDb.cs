using System.Text.Json;
using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed partial class GalleryDb : IDisposable
{
    private readonly string _connString;
    private readonly string _dbPath;

    public GalleryDb(string dbPath, string? iibDbPath)
    {
        _dbPath = dbPath;
        Directory.CreateDirectory(Path.GetDirectoryName(dbPath)!);
        _connString = new SqliteConnectionStringBuilder { DataSource = dbPath, Mode = SqliteOpenMode.ReadWriteCreate }.ToString();
        using var conn = Open();
        Exec(conn, """
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS images(
              path TEXT PRIMARY KEY COLLATE NOCASE,
              name TEXT NOT NULL,
              folder TEXT NOT NULL COLLATE NOCASE,
              date TEXT NOT NULL,
              mtime INTEGER NOT NULL,
              size INTEGER NOT NULL DEFAULT 0,
              exif TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_images_folder ON images(folder);
            CREATE INDEX IF NOT EXISTS idx_images_mtime ON images(mtime DESC);
            CREATE TABLE IF NOT EXISTS tags(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              type TEXT NOT NULL,
              UNIQUE(name, type)
            );
            CREATE TABLE IF NOT EXISTS image_tags(
              image_path TEXT NOT NULL COLLATE NOCASE,
              tag_id INTEGER NOT NULL,
              PRIMARY KEY(image_path, tag_id)
            );
            CREATE INDEX IF NOT EXISTS idx_image_tags_tag ON image_tags(tag_id);
            CREATE INDEX IF NOT EXISTS idx_image_tags_image ON image_tags(image_path);
            CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
            """);

        EnsureSystemSchema(conn);

        if (GetMeta(conn, "seeded") == null)
        {
            SeedFromIib(conn, iibDbPath);
            SetMeta(conn, "seeded", "1");
        }
        if (GetMeta(conn, "bound_dirs") == null)
        {
            // 开源默认不内置任何本机路径：首次启动由用户在「设置」里添加 PNG 目录
            SaveBoundDirs(conn, new List<string>());
        }
        try
        {
            int purged = PurgeOrphanData();
            if (purged > 0) AppPaths.Log($"PurgeOrphanData: {purged} rows");
        }
        catch (Exception ex) { AppPaths.Log("PurgeOrphanData failed: " + ex.Message); }
    }

    public string DatabasePath => _dbPath;

    private void EnsureSystemSchema(SqliteConnection conn)
    {
        EnsureColumn(conn, "images", "width", "INTEGER NOT NULL DEFAULT 0");
        EnsureColumn(conn, "images", "height", "INTEGER NOT NULL DEFAULT 0");
        EnsureColumn(conn, "images", "arch_hash", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(conn, "images", "prompt_hash", "TEXT NOT NULL DEFAULT ''");

        Exec(conn, """
            CREATE INDEX IF NOT EXISTS idx_images_arch ON images(arch_hash);
            CREATE INDEX IF NOT EXISTS idx_images_phash ON images(prompt_hash);

            CREATE TABLE IF NOT EXISTS asset_meta(
              image_path TEXT PRIMARY KEY COLLATE NOCASE,
              rating INTEGER NOT NULL DEFAULT 0,
              status INTEGER NOT NULL DEFAULT 0,
              comment TEXT NOT NULL DEFAULT '',
              updated_at INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_asset_meta_rating ON asset_meta(rating);
            CREATE INDEX IF NOT EXISTS idx_asset_meta_status ON asset_meta(status);
            """);
        // 工作流状态精简为 3 档：1 精选通过 / 2 淘汰 / 3 待精修。
        // 旧版 4「待定」、5「待精修」合并进 3（幂等；旧 3「待审稿」沿用 3，语义同为待处理）。
        Exec(conn, "UPDATE asset_meta SET status = 3 WHERE status IN (4, 5);");
        Exec(conn, """

            CREATE TABLE IF NOT EXISTS collections(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE COLLATE NOCASE,
              note TEXT NOT NULL DEFAULT '',
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS collection_images(
              collection_id INTEGER NOT NULL,
              image_path TEXT NOT NULL COLLATE NOCASE,
              PRIMARY KEY(collection_id, image_path)
            );
            CREATE INDEX IF NOT EXISTS idx_ci_image ON collection_images(image_path);

            CREATE TABLE IF NOT EXISTS file_fingerprints(
              image_path TEXT PRIMARY KEY COLLATE NOCASE,
              size INTEGER NOT NULL,
              hash TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_fp_size ON file_fingerprints(size);

            CREATE TABLE IF NOT EXISTS prompt_recipes(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              title TEXT NOT NULL,
              positive TEXT NOT NULL DEFAULT '',
              negative TEXT NOT NULL DEFAULT '',
              params_json TEXT NOT NULL DEFAULT '{}',
              loras_json TEXT NOT NULL DEFAULT '[]',
              source_image TEXT NOT NULL DEFAULT '',
              cover_path TEXT NOT NULL DEFAULT '',
              favorite INTEGER NOT NULL DEFAULT 0,
              note TEXT NOT NULL DEFAULT '',
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_recipes_title ON prompt_recipes(title);

            CREATE TABLE IF NOT EXISTS prompt_snippets(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              category TEXT NOT NULL,
              title TEXT NOT NULL,
              content TEXT NOT NULL,
              created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS lora_meta(
              key TEXT PRIMARY KEY COLLATE NOCASE,
              alias TEXT NOT NULL DEFAULT '',
              trigger_words TEXT NOT NULL DEFAULT '',
              notes TEXT NOT NULL DEFAULT '',
              favorite INTEGER NOT NULL DEFAULT 0,
              cover_path TEXT NOT NULL DEFAULT '',
              tags_text TEXT NOT NULL DEFAULT '',
              updated_at INTEGER NOT NULL DEFAULT 0
            );

            CREATE TABLE IF NOT EXISTS recycle_origins(
              recycle_path TEXT PRIMARY KEY COLLATE NOCASE,
              origin_path TEXT NOT NULL,
              moved_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS app_settings(
              key TEXT PRIMARY KEY,
              value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS refine_jobs(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              source_path TEXT NOT NULL COLLATE NOCASE,
              mode TEXT NOT NULL,
              params_json TEXT NOT NULL DEFAULT '{}',
              upload_name TEXT NOT NULL DEFAULT '',
              comfy_prompt_id TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL DEFAULT 'queued',
              error TEXT NOT NULL DEFAULT '',
              outputs_json TEXT NOT NULL DEFAULT '[]',
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL,
              finished_at INTEGER NOT NULL DEFAULT 0,
              notified INTEGER NOT NULL DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_refine_jobs_status ON refine_jobs(status);
            CREATE INDEX IF NOT EXISTS idx_refine_jobs_created ON refine_jobs(created_at DESC);

            CREATE TABLE IF NOT EXISTS image_lineage(
              child_path TEXT PRIMARY KEY COLLATE NOCASE,
              parent_path TEXT NOT NULL COLLATE NOCASE,
              job_id INTEGER NOT NULL DEFAULT 0,
              mode TEXT NOT NULL DEFAULT '',
              params_json TEXT NOT NULL DEFAULT '{}',
              created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_lineage_parent ON image_lineage(parent_path);

            CREATE TABLE IF NOT EXISTS image_hashes(
              image_path TEXT PRIMARY KEY COLLATE NOCASE,
              size INTEGER NOT NULL DEFAULT 0,
              mtime INTEGER NOT NULL DEFAULT 0,
              dhash TEXT NOT NULL DEFAULT '',
              ahash TEXT NOT NULL DEFAULT '',
              computed_at INTEGER NOT NULL DEFAULT 0
            );

            -- 用户手动忽略的重复分组（误报不再提示）；signature 由组内路径稳定计算，成员变化后自动失效。
            CREATE TABLE IF NOT EXISTS dup_ignores(
              signature TEXT PRIMARY KEY,
              kind TEXT NOT NULL DEFAULT '',
              member_count INTEGER NOT NULL DEFAULT 0,
              created_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS refine_presets(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE COLLATE NOCASE,
              mode TEXT NOT NULL,
              params_json TEXT NOT NULL DEFAULT '{}',
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );

            CREATE TABLE IF NOT EXISTS smart_albums(
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL UNIQUE COLLATE NOCASE,
              query_json TEXT NOT NULL DEFAULT '{}',
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            """);
        try { RepairTruncatedLoraTags(conn); }
        catch (Exception ex) { AppPaths.Log("RepairTruncatedLoraTags failed: " + ex.Message); }
    }

    // 旧版解析器会把 <lora:foo-1.1_rank16:w> 中的 ".1_rank16" 误当扩展名截断，
    // 导致同图多出一条 "foo 1" 幻影 LoRA 标签。升级后一次性按 exif 中的真实 LoRA 名清理截断标签。
    private static void RepairTruncatedLoraTags(SqliteConnection conn)
    {
        if (GetMeta(conn, "lora_tag_repair_v1") != null) return;
        var rows = new List<(string Path, long TagId, string TagName, string Exif)>();
        using (var q = conn.CreateCommand())
        {
            q.CommandText = """
                SELECT it.image_path, t.id, t.name, COALESCE(i.exif,'')
                FROM image_tags it
                JOIN tags t ON t.id = it.tag_id
                JOIN images i ON i.path = it.image_path
                WHERE t.type = 'lora'
                """;
            using var r = q.ExecuteReader();
            while (r.Read()) rows.Add((r.GetString(0), r.GetInt64(1), r.GetString(2), r.GetString(3)));
        }
        int removed = 0;
        using var tx = conn.BeginTransaction();
        foreach (var grp in rows.GroupBy(r => r.Path, StringComparer.OrdinalIgnoreCase))
        {
            var correct = MetadataParser.ExtractLoraTagNames(grp.First().Exif);
            if (correct.Count == 0) continue;
            foreach (var row in grp)
            {
                if (correct.Contains(row.TagName)) continue;
                bool isTruncated = correct.Any(c => c.Length > row.TagName.Length
                    && c.StartsWith(row.TagName, StringComparison.OrdinalIgnoreCase)
                    && c[row.TagName.Length] == '.');
                if (!isTruncated) continue;
                using var del = conn.CreateCommand();
                del.Transaction = tx;
                del.CommandText = "DELETE FROM image_tags WHERE image_path=@p AND tag_id=@t";
                del.Parameters.AddWithValue("@p", row.Path);
                del.Parameters.AddWithValue("@t", row.TagId);
                removed += del.ExecuteNonQuery();
            }
            foreach (var name in correct)
            {
                long tid = EnsureTag(conn, tx, name, "lora");
                LinkTag(conn, tx, grp.Key, tid);
            }
        }
        ExecTx(conn, tx, "DELETE FROM tags WHERE type='lora' AND id NOT IN (SELECT tag_id FROM image_tags)");
        SetMeta(conn, tx, "lora_tag_repair_v1", "1");
        tx.Commit();
        if (removed > 0) AppPaths.Log($"Repaired truncated LoRA tags: removed={removed}");
    }

    private static void EnsureColumn(SqliteConnection conn, string table, string column, string definition)
    {
        using var check = conn.CreateCommand();
        check.CommandText = $"PRAGMA table_info({table})";
        using var r = check.ExecuteReader();
        while (r.Read())
        {
            if (string.Equals(r.GetString(1), column, StringComparison.OrdinalIgnoreCase)) return;
        }
        r.Close();
        Exec(conn, $"ALTER TABLE {table} ADD COLUMN {column} {definition}");
    }

    internal SqliteConnection Open()
    {
        var conn = new SqliteConnection(_connString);
        conn.Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "PRAGMA busy_timeout=8000;";
        cmd.ExecuteNonQuery();
        return conn;
    }

    private static void Exec(SqliteConnection conn, string sql)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = sql;
        cmd.ExecuteNonQuery();
    }

    internal string? GetMeta(string key)
    {
        using var conn = Open();
        return GetMeta(conn, key);
    }

    internal void SetMeta(string key, string value)
    {
        using var conn = Open();
        SetMeta(conn, key, value);
    }

    private static string? GetMeta(SqliteConnection conn, string key)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT value FROM meta WHERE key=@k";
        cmd.Parameters.AddWithValue("@k", key);
        return cmd.ExecuteScalar() as string;
    }

    private static void SetMeta(SqliteConnection conn, string key, string value)
    {
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "INSERT INTO meta(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
        cmd.Parameters.AddWithValue("@k", key);
        cmd.Parameters.AddWithValue("@v", value);
        cmd.ExecuteNonQuery();
    }

    private static void SetMeta(SqliteConnection conn, SqliteTransaction tx, string key, string value)
    {
        using var cmd = conn.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "INSERT INTO meta(key,value) VALUES(@k,@v) ON CONFLICT(key) DO UPDATE SET value=excluded.value";
        cmd.Parameters.AddWithValue("@k", key);
        cmd.Parameters.AddWithValue("@v", value);
        cmd.ExecuteNonQuery();
    }

    private static void SaveBoundDirs(SqliteConnection conn, List<string> dirs)
    {
        var clean = dirs.Where(d => !string.IsNullOrWhiteSpace(d)).Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        SetMeta(conn, "bound_dirs", JsonSerializer.Serialize(clean));
    }

    public List<string> GetBoundDirs()
    {
        using var conn = Open();
        var json = GetMeta(conn, "bound_dirs");
        if (string.IsNullOrWhiteSpace(json)) return new List<string>();
        try { return JsonSerializer.Deserialize<List<string>>(json) ?? new List<string>(); }
        catch { return new List<string>(); }
    }

    public List<string> UpdateBoundDirs(List<string> dirs)
    {
        using var conn = Open();
        SaveBoundDirs(conn, dirs);
        return GetBoundDirs();
    }

    private void SeedFromIib(SqliteConnection conn, string? iibDbPath)
    {
        if (string.IsNullOrEmpty(iibDbPath) || !File.Exists(iibDbPath)) return;
        try
        {
            using var iib = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = iibDbPath, Mode = SqliteOpenMode.ReadOnly }.ToString());
            iib.Open();

            var boundDirs = new List<string>();
            using (var cmd = iib.CreateCommand())
            {
                cmd.CommandText = "SELECT path FROM extra_path WHERE type LIKE '%scanned%' OR type LIKE '%walk%'";
                using var r = cmd.ExecuteReader();
                while (r.Read()) if (!r.IsDBNull(0)) boundDirs.Add(r.GetString(0));
            }
            if (boundDirs.Count > 0) SaveBoundDirs(conn, boundDirs);

            using var tx = conn.BeginTransaction();
            var tagMap = new Dictionary<long, long>();
            using (var cmd = iib.CreateCommand())
            {
                cmd.CommandText = "SELECT id, name, type FROM tag WHERE type IN ('Model','lora','Sampler','custom') OR id=1";
                using var r = cmd.ExecuteReader();
                while (r.Read())
                {
                    long oldId = r.GetInt64(0);
                    string name = r.GetString(1);
                    string type = r.GetString(2);
                    using var ins = conn.CreateCommand();
                    ins.Transaction = tx;
                    ins.CommandText = "INSERT INTO tags(id,name,type) VALUES(@id,@n,@t) ON CONFLICT(name,type) DO NOTHING";
                    ins.Parameters.AddWithValue("@id", oldId);
                    ins.Parameters.AddWithValue("@n", name);
                    ins.Parameters.AddWithValue("@t", type);
                    ins.ExecuteNonQuery();
                    using var q = conn.CreateCommand();
                    q.Transaction = tx;
                    q.CommandText = "SELECT id FROM tags WHERE name=@n AND type=@t";
                    q.Parameters.AddWithValue("@n", name);
                    q.Parameters.AddWithValue("@t", type);
                    tagMap[oldId] = (long)q.ExecuteScalar()!;
                }
            }

            var oldImgToNewPath = new Dictionary<long, string>();
            using (var cmd = iib.CreateCommand())
            {
                cmd.CommandText = "SELECT id, path, exif, size, date FROM image";
                using var r = cmd.ExecuteReader();
                while (r.Read())
                {
                    long id = r.GetInt64(0);
                    string path = r.GetString(1);
                    if (!File.Exists(path)) continue;
                    string exif = r.IsDBNull(2) ? "" : r.GetString(2);
                    long size = r.IsDBNull(3) ? 0 : r.GetInt64(3);
                    string date = r.IsDBNull(4) ? "" : r.GetString(4);
                    var fi = new FileInfo(path);
                    long mtime = fi.LastWriteTimeUtc.Ticks;
                    if (size == 0) size = fi.Length;
                    if (string.IsNullOrWhiteSpace(date)) date = fi.LastWriteTime.ToString("yyyy-MM-dd HH:mm:ss");
                    string folder = Path.GetDirectoryName(path) ?? "";
                    UpsertImageCore(conn, tx, path, Path.GetFileName(path), folder, date, mtime, size, exif, new List<(string, string)>());
                    oldImgToNewPath[id] = Path.GetFullPath(path).ToLowerInvariant();
                }
            }

            using (var cmd = iib.CreateCommand())
            {
                cmd.CommandText = "SELECT it.image_id, it.tag_id FROM image_tag it";
                using var r = cmd.ExecuteReader();
                while (r.Read())
                {
                    long oldImg = r.GetInt64(0);
                    long oldTag = r.GetInt64(1);
                    if (!oldImgToNewPath.TryGetValue(oldImg, out var path) || !tagMap.TryGetValue(oldTag, out long newTag)) continue;
                    using var ins = conn.CreateCommand();
                    ins.Transaction = tx;
                    ins.CommandText = "INSERT OR IGNORE INTO image_tags(image_path,tag_id) VALUES(@p,@t)";
                    ins.Parameters.AddWithValue("@p", path);
                    ins.Parameters.AddWithValue("@t", newTag);
                    ins.ExecuteNonQuery();
                }
            }

            foreach (var kv in oldImgToNewPath.Values.ToList())
            {
                try
                {
                    var (w, h) = PngChunkReader.ReadPngSize(kv);
                    if (w > 0 && h > 0)
                    {
                        long tagId = EnsureTag(conn, tx, $"{w} × {h}", "size");
                        LinkTag(conn, tx, kv, tagId);
                    }
                }
                catch { }
            }

            tx.Commit();
            AppPaths.Log($"Seeded from iib.db: {oldImgToNewPath.Count} images");
        }
        catch (Exception ex)
        {
            AppPaths.Log("SeedFromIib failed (non-fatal): " + ex.Message);
        }
    }

    public void Dispose() { }
}
