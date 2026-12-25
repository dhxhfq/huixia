using Microsoft.Data.Sqlite;

namespace GalleryApp;

/// <summary>
/// gallery.db 自动在线备份：每个自然日首次同步/启动时备份一份到 &lt;数据目录&gt;/native/backups/，
/// 图库为空时不生成无意义备份；用 SQLite 在线备份 API（WAL 下安全），只保留最近 KeepCount 份。
/// </summary>
public static class DbBackupService
{
    private const int KeepCount = 7;
    private static readonly object Gate = new();
    private static string _lastDoneDay = "";

    public static string? EnsureDailyBackup(GalleryDb db)
    {
        string today = DateTime.Now.ToString("yyyyMMdd");
        lock (Gate)
        {
            if (_lastDoneDay == today) return null;
            try
            {
                // 空图库不生成无意义备份；等首次索引到图片后的同步再备份
                using (var probe = new SqliteConnection(new SqliteConnectionStringBuilder
                { DataSource = db.DatabasePath, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString()))
                {
                    probe.Open();
                    using var countCmd = probe.CreateCommand();
                    countCmd.CommandText = "SELECT COUNT(*) FROM images";
                    if (Convert.ToInt64(countCmd.ExecuteScalar() ?? 0) == 0) return null;
                }
                string dir = Path.Combine(AppPaths.NativeDataDir, "backups");
                Directory.CreateDirectory(dir);
                var existing = Directory.GetFiles(dir, "gallery-*.db").OrderBy(f => f, StringComparer.Ordinal).ToList();
                if (existing.Any(f => Path.GetFileName(f).StartsWith($"gallery-{today}-", StringComparison.Ordinal)))
                {
                    _lastDoneDay = today;
                    return null;
                }

                string name = $"gallery-{DateTime.Now:yyyyMMdd-HHmmss}.db";
                string tmp = Path.Combine(dir, name + ".tmp");
                string final = Path.Combine(dir, name);
                try
                {
                    using var src = new SqliteConnection(new SqliteConnectionStringBuilder
                    { DataSource = db.DatabasePath, Mode = SqliteOpenMode.ReadOnly, Pooling = false }.ToString());
                    src.Open();
                    using var dst = new SqliteConnection(new SqliteConnectionStringBuilder
                    { DataSource = tmp, Mode = SqliteOpenMode.ReadWriteCreate, Pooling = false }.ToString());
                    dst.Open();
                    src.BackupDatabase(dst);
                    // 备份文件改为单文件回滚日志模式，避免日积月累的 -wal/-shm 旁路文件
                    try
                    {
                        using var pragma = dst.CreateCommand();
                        pragma.CommandText = "PRAGMA journal_mode=DELETE;";
                        pragma.ExecuteNonQuery();
                    }
                    catch { }
                }
                catch
                {
                    try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
                    throw;
                }
                File.Move(tmp, final, true);

                int removable = existing.Count - (KeepCount - 1);
                foreach (var old in existing.Take(Math.Max(0, removable)))
                {
                    try { File.Delete(old); } catch { }
                }
                foreach (var stale in Directory.GetFiles(dir, "*.tmp"))
                {
                    try { File.Delete(stale); } catch { }
                }
                _lastDoneDay = today;
                AppPaths.Log($"DB backup created: {Path.GetFileName(final)}");
                return final;
            }
            catch (Exception ex)
            {
                AppPaths.Log("DB backup failed: " + ex.Message);
                return null;
            }
        }
    }
}