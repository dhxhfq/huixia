using System.Buffers.Binary;
using System.Text.Json;

namespace GalleryApp;

/// <summary>
/// 只读解析 .safetensors 文件头的 JSON __metadata__ 字段（纯 BCL，不加载权重张量、不修改文件）。
/// </summary>
public static class SafetensorsReader
{
    private const long MaxHeaderBytes = 32L * 1024 * 1024;
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (long Mtime, Dictionary<string, string> Meta)> Cache = new(StringComparer.OrdinalIgnoreCase);

    public static Dictionary<string, string> ReadHeaderMetadata(string path)
    {
        var fi = new FileInfo(path);
        if (!fi.Exists) throw new FileNotFoundException("权重文件不存在：" + fi.Name);
        if (Cache.TryGetValue(path, out var cached) && cached.Mtime == fi.LastWriteTimeUtc.Ticks)
            return cached.Meta;

        var result = new Dictionary<string, string>();
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            Span<byte> lenBuf = stackalloc byte[8];
            if (fs.Read(lenBuf) < 8) return result;
            ulong headerLen = BinaryPrimitives.ReadUInt64LittleEndian(lenBuf);
            if (headerLen == 0 || headerLen > MaxHeaderBytes) return result;

            byte[] buf = new byte[headerLen];
            int total = 0;
            while (total < buf.Length)
            {
                int n = fs.Read(buf, total, buf.Length - total);
                if (n <= 0) break;
                total += n;
            }
            using var doc = JsonDocument.Parse(buf.AsMemory(0, total));
            if (doc.RootElement.TryGetProperty("__metadata__", out var m) && m.ValueKind == JsonValueKind.Object)
            {
                foreach (var p in m.EnumerateObject().Take(160))
                {
                    string val = p.Value.ValueKind == JsonValueKind.String ? p.Value.GetString() ?? "" : p.Value.GetRawText();
                    if (val.Length > 2000) val = val[..2000] + "…（内容过长已截断）";
                    result[p.Name] = val;
                }
            }
        }
        catch (Exception ex)
        {
            AppPaths.Log($"Read safetensors header failed {path}: {ex.Message}");
        }

        Cache[path] = (fi.LastWriteTimeUtc.Ticks, result);
        return result;
    }

    public static string PickSummaryKey(Dictionary<string, string> meta, params string[] keys)
    {
        foreach (string k in keys) if (meta.TryGetValue(k, out var v) && !string.IsNullOrWhiteSpace(v)) return v.Length > 220 ? v[..220] + "…" : v;
        return "";
    }
}
