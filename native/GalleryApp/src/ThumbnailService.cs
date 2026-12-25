using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Security.Cryptography;
using System.Text;

namespace GalleryApp;

public static class ThumbnailService
{
    /// <summary>缓存文件名前缀：小写完整路径的 SHA256 前 16 位（与 mtime 解耦，便于按图库路径清理孤儿缩略图）。</summary>
    public static string PathKey(string path)
    {
        byte[] hash = SHA256.HashData(Encoding.UTF8.GetBytes(path.ToLowerInvariant()));
        return Convert.ToHexString(hash)[..16];
    }

    public static byte[]? GetThumbnail(string path, int maxSide = 256)
    {
        if (!File.Exists(path)) return null;
        maxSide = Math.Clamp(maxSide, 64, 1024);
        try
        {
            var fi = new FileInfo(path);
            string cacheFile = Path.Combine(AppPaths.ThumbDir, $"{PathKey(path)}_{maxSide}.jpg");
            if (File.Exists(cacheFile))
            {
                try
                {
                    // 源图被改写（mtime 更新）时缩略图自动失效重建
                    if (File.GetLastWriteTimeUtc(cacheFile) >= fi.LastWriteTimeUtc)
                        return File.ReadAllBytes(cacheFile);
                }
                catch { }
            }

            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var img = Image.FromStream(fs, true, false);
            double scale = Math.Min((double)maxSide / img.Width, (double)maxSide / img.Height);
            if (scale > 1) scale = 1;
            int w = Math.Max(1, (int)Math.Round(img.Width * scale));
            int h = Math.Max(1, (int)Math.Round(img.Height * scale));

            using var bmp = new Bitmap(w, h, PixelFormat.Format24bppRgb);
            using (var g = Graphics.FromImage(bmp))
            {
                g.Clear(Color.FromArgb(30, 33, 38));
                g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                g.SmoothingMode = System.Drawing.Drawing2D.SmoothingMode.HighQuality;
                g.DrawImage(img, 0, 0, w, h);
            }

            using var outMs = new MemoryStream();
            var codec = ImageCodecInfo.GetImageEncoders().First(c => c.MimeType == "image/jpeg");
            using var ep = new EncoderParameters(1);
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 85L);
            bmp.Save(outMs, codec, ep);
            byte[] bytes = outMs.ToArray();
            try { File.WriteAllBytes(cacheFile, bytes); } catch { }
            return bytes;
        }
        catch (Exception ex)
        {
            AppPaths.Log($"Thumbnail failed for {path}: {ex.Message}");
            return null;
        }
    }

    /// <summary>删除已不在图库索引中的孤儿缩略图（含旧版 path|mtime|size 命名的遗留缓存），返回删除数量。</summary>
    public static int CleanupOrphans(IEnumerable<string> imagePaths)
    {
        int removed = 0;
        try
        {
            if (!Directory.Exists(AppPaths.ThumbDir)) return 0;
            var valid = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (string p in imagePaths) valid.Add(PathKey(p));
            foreach (string file in Directory.EnumerateFiles(AppPaths.ThumbDir, "*.jpg"))
            {
                string name = Path.GetFileNameWithoutExtension(file);
                int us = name.LastIndexOf('_');
                string key = us > 0 ? name[..us] : "";
                if (key.Length == 0 || !valid.Contains(key))
                {
                    try { File.Delete(file); removed++; } catch { }
                }
            }
        }
        catch (Exception ex) { AppPaths.Log("ThumbCleanup failed: " + ex.Message); }
        return removed;
    }
}