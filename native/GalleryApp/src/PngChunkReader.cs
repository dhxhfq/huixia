using System.Buffers.Binary;
using System.IO.Compression;
using System.Text;

namespace GalleryApp;

/// <summary>
/// 底层 PNG 块读取与无损净化工具。只操作 PNG 容器结构，不解码像素。
/// </summary>
public static class PngChunkReader
{
    public static readonly byte[] PngSig = [137, 80, 78, 71, 13, 10, 26, 10];

    public static (int Width, int Height) ReadPngSize(string path)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            Span<byte> head = stackalloc byte[24];
            if (fs.Read(head) < 24) return (0, 0);
            if (!head[..8].SequenceEqual(PngSig)) return (0, 0);
            return ((int)BinaryPrimitives.ReadUInt32BigEndian(head.Slice(16, 4)),
                    (int)BinaryPrimitives.ReadUInt32BigEndian(head.Slice(20, 4)));
        }
        catch { return (0, 0); }
    }

    public static Dictionary<string, string> ReadPngTextChunks(string path, out int ihdrW, out int ihdrH)
    {
        ihdrW = 0; ihdrH = 0;
        var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var ms = new MemoryStream();
        fs.CopyTo(ms);
        byte[] buf = ms.ToArray();
        if (buf.Length < 33 || !buf.AsSpan(0, 8).SequenceEqual(PngSig)) return result;

        int pos = 8;
        while (pos + 12 <= buf.Length)
        {
            int len = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(pos, 4));
            if (len < 0 || pos + 12 + len > buf.Length) break;
            string type = Encoding.ASCII.GetString(buf, pos + 4, 4);
            int dataStart = pos + 8;
            if (type == "IHDR" && len >= 8)
            {
                ihdrW = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(dataStart, 4));
                ihdrH = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(dataStart + 4, 4));
            }
            else if (type == "tEXt")
            {
                int sep = Array.IndexOf(buf, (byte)0, dataStart, len);
                if (sep > dataStart)
                {
                    string key = Encoding.Latin1.GetString(buf, dataStart, sep - dataStart);
                    string val = DecodeUtf8OrLatin1(buf, sep + 1, dataStart + len - sep - 1);
                    result[key] = val;
                }
            }
            else if (type == "iTXt")
            {
                int sep = Array.IndexOf(buf, (byte)0, dataStart, len);
                if (sep > dataStart && sep + 4 < dataStart + len)
                {
                    string key = Encoding.Latin1.GetString(buf, dataStart, sep - dataStart);
                    byte compFlag = buf[sep + 1];
                    int p = sep + 3;
                    while (p < dataStart + len && buf[p] != 0) p++;
                    p++;
                    while (p < dataStart + len && buf[p] != 0) p++;
                    p++;
                    int textLen = dataStart + len - p;
                    if (textLen > 0)
                    {
                        string val;
                        if (compFlag == 1)
                        {
                            using var compressed = new MemoryStream(buf, p, textLen);
                            using var z = new ZLibStream(compressed, CompressionMode.Decompress);
                            using var outMs = new MemoryStream();
                            z.CopyTo(outMs);
                            val = Encoding.UTF8.GetString(outMs.ToArray());
                        }
                        else
                        {
                            val = Encoding.UTF8.GetString(buf, p, textLen);
                        }
                        result[key] = val;
                    }
                }
            }
            else if (type == "IEND") break;
            pos += 12 + len;
        }
        return result;
    }

    private static string DecodeUtf8OrLatin1(byte[] buf, int offset, int count)
    {
        try { return new UTF8Encoding(false, true).GetString(buf, offset, count); }
        catch { return Encoding.Latin1.GetString(buf, offset, count); }
    }

    /// <summary>
    /// 无损生成去掉提示词/工作流/EXIF 文本块的 PNG 副本：原始像素块连同原 CRC 原封不动复制，像素零改动。
    /// 返回写入字节数。源图非 PNG 时抛 InvalidOperationException。
    /// </summary>
    public static long WriteCleanCopy(string srcPath, string destPath)
    {
        byte[] buf;
        using (var fs = new FileStream(srcPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        using (var ms = new MemoryStream())
        {
            fs.CopyTo(ms);
            buf = ms.ToArray();
        }
        if (buf.Length < 33 || !buf.AsSpan(0, 8).SequenceEqual(PngSig))
            throw new InvalidOperationException("不是有效的 PNG 文件：" + Path.GetFileName(srcPath));

        var skipTypes = new HashSet<string>(StringComparer.Ordinal) { "tEXt", "iTXt", "zTXt", "eXIf" };
        Directory.CreateDirectory(Path.GetDirectoryName(destPath)!);
        using var outFs = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.None);
        outFs.Write(PngSig, 0, PngSig.Length);

        int pos = 8;
        bool wroteIend = false;
        while (pos + 12 <= buf.Length)
        {
            int len = (int)BinaryPrimitives.ReadUInt32BigEndian(buf.AsSpan(pos, 4));
            if (len < 0 || pos + 12 + len > buf.Length) throw new InvalidDataException("PNG 块长度损坏");
            string type = Encoding.ASCII.GetString(buf, pos + 4, 4);
            if (!skipTypes.Contains(type))
            {
                outFs.Write(buf, pos, 12 + len);
            }
            pos += 12 + len;
            if (type == "IEND") { wroteIend = true; break; }
        }
        if (!wroteIend) throw new InvalidDataException("PNG 缺少 IEND 结束块，已中止导出避免写出损坏文件");
        outFs.Flush();
        return outFs.Length;
    }
}
