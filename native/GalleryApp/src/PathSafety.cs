namespace GalleryApp;

/// <summary>
/// 路径边界校验：所有文件操作只允许发生在「已绑定扫描目录」「回收站目录」与系统托管的「细化结果目录」内，防止越界读取/删除/移动。
/// </summary>
public static class PathSafety
{
    private static string _recycleDir = "";
    private static string _refinedDir = "";

    /// <summary>回收站目录（启动时由 AppPaths 配置，默认为数据目录下的 recycle）。</summary>
    public static string RecycleDir => _recycleDir;

    /// <summary>细化结果目录（启动时由 AppPaths 配置，默认为数据目录下的 refined；由绘匣自动管理，不允许手动绑定）。</summary>
    public static string RefinedDir => _refinedDir;

    public static void Configure(string recycleDir, string refinedDir = "")
    {
        _recycleDir = Normalize(recycleDir);
        _refinedDir = Normalize(refinedDir);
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

    public static bool IsInRefined(string path) => _refinedDir.Length > 0 && IsSameOrUnder(path, _refinedDir);

    public static bool IsInBoundDir(GalleryDb db, string path)
    {
        foreach (string dir in db.GetBoundDirs())
            if (IsSameOrUnder(path, dir)) return true;
        return false;
    }

    /// <summary>
    /// 图库的扫描根目录 = 用户绑定目录 + 系统托管的细化结果目录。
    /// 细化结果目录不在用户绑定列表里（设置页不展示、不可解绑），但参与扫描、检索与路径白名单。
    /// </summary>
    public static List<string> GetGalleryRoots(GalleryDb db)
    {
        var roots = new List<string>();
        foreach (string dir in db.GetBoundDirs())
        {
            string n = Normalize(dir);
            if (n.Length > 0 && !roots.Contains(n, StringComparer.OrdinalIgnoreCase)) roots.Add(n);
        }
        if (_refinedDir.Length > 0 && !roots.Contains(_refinedDir, StringComparer.OrdinalIgnoreCase))
        {
            // 细化目录若恰好位于某个绑定目录内部，绑定目录的递归扫描已经覆盖它，无需重复加入
            bool covered = roots.Any(r => IsSameOrUnder(_refinedDir, r));
            if (!covered) roots.Add(_refinedDir);
        }
        return roots;
    }

    /// <summary>是否位于图库目录（用户绑定目录或系统托管的细化结果目录；不含回收站）。</summary>
    public static bool IsInGalleryRoots(GalleryDb db, string path)
    {
        string full = Normalize(path);
        if (full.Length == 0) return false;
        return IsInBoundDir(db, full) || IsInRefined(full);
    }

    /// <summary>可读取/操作的图片路径：已绑定扫描目录、回收站或系统托管的细化结果目录内。</summary>
    public static bool IsAllowedImageFile(GalleryDb db, string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        string full = Normalize(path);
        if (full.Length == 0) return false;
        return IsInRecycle(full) || IsInBoundDir(db, full) || IsInRefined(full);
    }

    public static bool IsInLoraDirs(GalleryDb db, string path)
    {
        foreach (string dir in db.GetLoraDirs())
            if (IsSameOrUnder(path, dir)) return true;
        return false;
    }
}