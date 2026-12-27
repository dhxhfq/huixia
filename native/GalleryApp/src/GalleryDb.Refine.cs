using Microsoft.Data.Sqlite;

namespace GalleryApp;

public sealed class RefineJobRow
{
    public long Id { get; set; }
    public string SourcePath { get; set; } = "";
    public string Mode { get; set; } = "";
    public string ParamsJson { get; set; } = "{}";
    public string UploadName { get; set; } = "";
    public string ComfyPromptId { get; set; } = "";
    public string Status { get; set; } = "";
    public string Error { get; set; } = "";
    public string OutputsJson { get; set; } = "[]";
    public long CreatedAt { get; set; }
    public long UpdatedAt { get; set; }
    public long FinishedAt { get; set; }
    public bool Notified { get; set; }
}

public sealed class LineageRow
{
    public string ChildPath { get; set; } = "";
    public string ParentPath { get; set; } = "";
    public long JobId { get; set; }
    public string Mode { get; set; } = "";
    public string ParamsJson { get; set; } = "{}";
    public long CreatedAt { get; set; }
}

public sealed partial class GalleryDb
{
    private static long NowMs() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    public long InsertRefineJob(string sourcePath, string mode, string paramsJson, string uploadName)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        long now = NowMs();
        cmd.CommandText = """
            INSERT INTO refine_jobs(source_path,mode,params_json,upload_name,status,created_at,updated_at)
            VALUES(@s,@m,@p,@u,'queued',@c,@c);
            SELECT last_insert_rowid();
            """;
        cmd.Parameters.AddWithValue("@s", Path.GetFullPath(sourcePath));
        cmd.Parameters.AddWithValue("@m", mode);
        cmd.Parameters.AddWithValue("@p", paramsJson);
        cmd.Parameters.AddWithValue("@u", uploadName);
        cmd.Parameters.AddWithValue("@c", now);
        return (long)cmd.ExecuteScalar()!;
    }

    public void SetRefineJobPrompt(long id, string promptId)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "UPDATE refine_jobs SET comfy_prompt_id=@pid, updated_at=@t WHERE id=@id";
        cmd.Parameters.AddWithValue("@pid", promptId);
        cmd.Parameters.AddWithValue("@t", NowMs());
        cmd.Parameters.AddWithValue("@id", id);
        cmd.ExecuteNonQuery();
    }

    public void UpdateRefineJobStatus(long id, string status, string? error = null, string? outputsJson = null, bool finished = false)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        long now = NowMs();
        cmd.CommandText = """
            UPDATE refine_jobs SET status=@st,
              error=CASE WHEN @err IS NULL THEN error ELSE @err END,
              outputs_json=CASE WHEN @out IS NULL THEN outputs_json ELSE @out END,
              updated_at=@t,
              finished_at=CASE WHEN @fin=1 THEN @t ELSE finished_at END
            WHERE id=@id
            """;
        cmd.Parameters.AddWithValue("@st", status);
        cmd.Parameters.AddWithValue("@err", (object?)error ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@out", (object?)outputsJson ?? DBNull.Value);
        cmd.Parameters.AddWithValue("@t", now);
        cmd.Parameters.AddWithValue("@fin", finished ? 1 : 0);
        cmd.Parameters.AddWithValue("@id", id);
        cmd.ExecuteNonQuery();
    }

    public void AckRefineJobs(IEnumerable<long> ids)
    {
        var list = ids.Where(i => i > 0).Distinct().ToList();
        if (list.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (long id in list)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "UPDATE refine_jobs SET notified=1 WHERE id=@id";
            cmd.Parameters.AddWithValue("@id", id);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    public RefineJobRow? GetRefineJob(long id)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id,source_path,mode,params_json,upload_name,comfy_prompt_id,status,error,outputs_json,created_at,updated_at,finished_at,notified FROM refine_jobs WHERE id=@id";
        cmd.Parameters.AddWithValue("@id", id);
        using var r = cmd.ExecuteReader();
        return r.Read() ? ReadRefineJob(r) : null;
    }

    public List<RefineJobRow> GetActiveRefineJobs()
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT id,source_path,mode,params_json,upload_name,comfy_prompt_id,status,error,outputs_json,created_at,updated_at,finished_at,notified FROM refine_jobs WHERE status IN ('queued','running') ORDER BY id ASC";
        var list = new List<RefineJobRow>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(ReadRefineJob(r));
        return list;
    }

    public List<RefineJobRow> ListRefineJobs(int limit = 30)
    {
        limit = Math.Clamp(limit, 1, 200);
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = $"SELECT id,source_path,mode,params_json,upload_name,comfy_prompt_id,status,error,outputs_json,created_at,updated_at,finished_at,notified FROM refine_jobs ORDER BY id DESC LIMIT {limit}";
        var list = new List<RefineJobRow>();
        using var r = cmd.ExecuteReader();
        while (r.Read()) list.Add(ReadRefineJob(r));
        return list;
    }

    private static RefineJobRow ReadRefineJob(SqliteDataReader r) => new()
    {
        Id = r.GetInt64(0),
        SourcePath = r.GetString(1),
        Mode = r.GetString(2),
        ParamsJson = r.GetString(3),
        UploadName = r.GetString(4),
        ComfyPromptId = r.GetString(5),
        Status = r.GetString(6),
        Error = r.GetString(7),
        OutputsJson = r.GetString(8),
        CreatedAt = r.GetInt64(9),
        UpdatedAt = r.GetInt64(10),
        FinishedAt = r.GetInt64(11),
        Notified = r.GetInt64(12) != 0,
    };

    public void LinkLineage(string childPath, string parentPath, long jobId, string mode, string paramsJson)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = """
            INSERT INTO image_lineage(child_path,parent_path,job_id,mode,params_json,created_at)
            VALUES(@c,@p,@j,@m,@pj,@t)
            ON CONFLICT(child_path) DO UPDATE SET parent_path=excluded.parent_path, job_id=excluded.job_id, mode=excluded.mode, params_json=excluded.params_json, created_at=excluded.created_at
            """;
        cmd.Parameters.AddWithValue("@c", Path.GetFullPath(childPath));
        cmd.Parameters.AddWithValue("@p", Path.GetFullPath(parentPath));
        cmd.Parameters.AddWithValue("@j", jobId);
        cmd.Parameters.AddWithValue("@m", mode);
        cmd.Parameters.AddWithValue("@pj", paramsJson);
        cmd.Parameters.AddWithValue("@t", NowMs());
        cmd.ExecuteNonQuery();
    }

    public LineageRow? GetLineageByChild(string childPath)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT child_path,parent_path,job_id,mode,params_json,created_at FROM image_lineage WHERE child_path=@c";
        cmd.Parameters.AddWithValue("@c", Path.GetFullPath(childPath));
        using var r = cmd.ExecuteReader();
        if (!r.Read()) return null;
        return new LineageRow
        {
            ChildPath = r.GetString(0), ParentPath = r.GetString(1), JobId = r.GetInt64(2),
            Mode = r.GetString(3), ParamsJson = r.GetString(4), CreatedAt = r.GetInt64(5),
        };
    }

    public List<LineageRow> GetLineageByParent(string parentPath)
    {
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT child_path,parent_path,job_id,mode,params_json,created_at FROM image_lineage WHERE parent_path=@p ORDER BY created_at ASC";
        cmd.Parameters.AddWithValue("@p", Path.GetFullPath(parentPath));
        var list = new List<LineageRow>();
        using var r = cmd.ExecuteReader();
        while (r.Read())
        {
            list.Add(new LineageRow
            {
                ChildPath = r.GetString(0), ParentPath = r.GetString(1), JobId = r.GetInt64(2),
                Mode = r.GetString(3), ParamsJson = r.GetString(4), CreatedAt = r.GetInt64(5),
            });
        }
        return list;
    }

    public void RemoveLineageForChildren(IEnumerable<string> childPaths)
    {
        var list = childPaths.Where(p => !string.IsNullOrWhiteSpace(p)).Select(Path.GetFullPath).Distinct(StringComparer.OrdinalIgnoreCase).ToList();
        if (list.Count == 0) return;
        using var conn = Open();
        using var tx = conn.BeginTransaction();
        foreach (string p in list)
        {
            using var cmd = conn.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "DELETE FROM image_lineage WHERE child_path=@c";
            cmd.Parameters.AddWithValue("@c", p);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    /// <summary>在已索引图片中按文件名查找最近写入的记录（用于把 ComfyUI 输出文件名解析为本地图库路径）。</summary>
    public string? FindRecentImageByName(string name, long minMtimeTicks)
    {
        if (string.IsNullOrWhiteSpace(name)) return null;
        using var conn = Open();
        using var cmd = conn.CreateCommand();
        cmd.CommandText = "SELECT path FROM images WHERE name=@n AND mtime>=@m ORDER BY mtime DESC LIMIT 1";
        cmd.Parameters.AddWithValue("@n", name);
        cmd.Parameters.AddWithValue("@m", minMtimeTicks);
        return cmd.ExecuteScalar() as string;
    }
}