namespace GalleryApp;

/// <summary>
/// 路径边界校验：所有文件操作只允许发生在「已绑定扫描目录」与「回收站目录」内，防止越界读取/删除/移动。
/// </summary>
public static class PathSafety
{
    private static string _recycleDir = "";

    /// <summary>回收站目录（启动时由 AppPaths 配置，默认为数据目录下的 recycle）。</summary>
    public static string RecycleDir => _recycleDir;

    public static void Configure(string recycleDir)
    {
        _recycleDir = Normalize(recycleDir);
    }

    public static string Normalize(string path)
    {
        try { return Path.GetFullPath(path).TrimEnd('\\', '/'); }
        catch { return ""; }
    }

    /// <summary>path 是否等于 dir 或位于 dir 之下（Windows 忽略大小写，防前缀混淆）。</summary>
    public static bool IsSameOrUnder(string path, string dir)
    {
        string p = Normalize(path);
        string d = Normalize(dir);
        if (p.Length == 0 || d.Length == 0) return false;
        if (string.Equals(p, d, StringComparison.OrdinalIgnoreCase)) return true;
        return p.StartsWith(d + "\\", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsInRecycle(string path) => _recycleDir.Length > 0 && IsSameOrUnder(path, _recycleDir);

    public static bool IsInBoundDir(GalleryDb db, string path)
    {
        foreach (string dir in db.GetBoundDirs())
            if (IsSameOrUnder(path, dir)) return true;
        return false;
    }

    /// <summary>可读取/操作的图片路径：已绑定扫描目录或回收站内。</summary>
    public static bool IsAllowedImageFile(GalleryDb db, string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        string full = Normalize(path);
        if (full.Length == 0) return false;
        return IsInRecycle(full) || IsInBoundDir(db, full);
    }

    public static bool IsInLoraDirs(GalleryDb db, string path)
    {
        foreach (string dir in db.GetLoraDirs())
            if (IsSameOrUnder(path, dir)) return true;
        return false;
    }
}