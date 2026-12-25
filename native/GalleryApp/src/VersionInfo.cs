using System.Reflection;

namespace GalleryApp;

/// <summary>
/// 统一读取程序集版本（构建时由项目根 VERSION 文件写入），供窗口标题、设置页与 /api/version 使用。
/// </summary>
internal static class VersionInfo
{
    public static string Version { get; } = Resolve();

    public static string DisplayTitle => $"绘匣 v{Version} · AI 图片资产工作台";

    private static string Resolve()
    {
        var asm = Assembly.GetExecutingAssembly();
        string raw = asm.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion
            ?? asm.GetName().Version?.ToString(3)
            ?? "0.0.0";
        int plus = raw.IndexOf('+');
        if (plus >= 0) raw = raw[..plus];
        return raw.Trim();
    }
}