using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Numerics;

namespace GalleryApp;

/// <summary>
/// 重复 / 近似重复整理服务：后台增量计算缩略图 dHash/aHash（64 位），只生成整理分组供人工挑选。
/// 绝不自动删除或移动任何原图；清理动作仍走前端确认 + 现有回收站接口。
/// </summary>
public sealed class DuplicateService
{
    private readonly GalleryDb _db;
    private readonly object _gate = new();
    private bool _running;
    private int _processed;
    private int _total;
    private int _lastPending;
    private long _lastRunMs;
    private string _lastError = "";

    public DuplicateService(GalleryDb db) { _db = db; }

    public object GetStatus()
    {
        lock (_gate)
        {
            return new { running = _running, processed = _processed, total = _total, pending = _lastPending, last_error = _lastError, last_run_ms = _lastRunMs };
        }
    }

    public object StartScan()
    {
        lock (_gate)
        {
            if (_running) return GetStatus();
            _running = true;
            _processed = 0;
            _total = 0;
            _lastError = "";
        }
        _ = Task.Run(() => RunScan());
        return GetStatus();
    }

    private static bool UnderRoots(List<string> roots, string path)
        => roots.Any(r => PathSafety.IsSameOrUnder(path, r));

    private void RunScan()
    {
        try
        {
            _db.CleanupOrphanHashes();
            var roots = PathSafety.GetGalleryRoots(_db);
            var stored = _db.GetStoredHashStamps();
            var all = _db.GetAllImageStamps().Where(x => UnderRoots(roots, x.Path)).ToList();
            var todo = all.Where(x => !stored.TryGetValue(x.Path, out var st) || st.Size != x.Size || st.Mtime != x.Mtime).ToList();
            lock (_gate) { _total = todo.Count; _processed = 0; }
            int done = 0;
            foreach (var item in todo)
            {
                try
                {
                    if (File.Exists(item.Path) && TryComputeHashes(item.Path, out string dhash, out string ahash))
                        _db.UpsertImageHash(item.Path, item.Size, item.Mtime, dhash, ahash);
                }
                catch (Exception ex) { AppPaths.Log($"Hash failed {item.Path}: {ex.Message}"); }
                done++;
                lock (_gate) { _processed = done; }
            }
            // 清理已不存在于当前图库根的旧哈希
            var valid = new HashSet<string>(all.Select(x => x.Path), StringComparer.OrdinalIgnoreCase);
            foreach (string p in stored.Keys)
                if (!valid.Contains(p)) _db.DeleteImageHash(p);
            lock (_gate)
            {
                _lastPending = 0;
                _lastRunMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            }
        }
        catch (Exception ex)
        {
            lock (_gate) { _lastError = ex.Message; _lastRunMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); }
            AppPaths.Log("Duplicate scan failed: " + ex.Message);
        }
        finally
        {
            lock (_gate) { _running = false; }
        }
    }

    public static bool TryComputeHashes(string path, out string dhashHex, out string ahashHex)
    {
        dhashHex = ""; ahashHex = "";
        using var src = new Bitmap(path);
        byte[,] g9 = ResizeGray(src, 9, 8);
        byte[,] g8 = ResizeGray(src, 8, 8);
        ulong d = 0, a = 0;
        int bit = 0;
        for (int y = 0; y < 8; y++)
            for (int x = 0; x < 8; x++)
            {
                if (g9[x, y] > g9[x + 1, y]) d |= 1UL << bit;
                bit++;
            }
        int sum = 0;
        for (int y = 0; y < 8; y++) for (int x = 0; x < 8; x++) sum += g8[x, y];
        int mean = sum / 64;
        bit = 0;
        for (int y = 0; y < 8; y++)
            for (int x = 0; x < 8; x++)
            {
                if (g8[x, y] >= mean) a |= 1UL << bit;
                bit++;
            }
        dhashHex = d.ToString("x16");
        ahashHex = a.ToString("x16");
        return true;
    }

    private static byte[,] ResizeGray(Bitmap src, int w, int h)
    {
        using var small = new Bitmap(w, h, PixelFormat.Format32bppArgb);
        using (var g = Graphics.FromImage(small))
        {
            g.InterpolationMode = InterpolationMode.HighQualityBilinear;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.DrawImage(src, new Rectangle(0, 0, w, h));
        }
        var gray = new byte[w, h];
        for (int y = 0; y < h; y++)
            for (int x = 0; x < w; x++)
            {
                var c = small.GetPixel(x, y);
                gray[x, y] = (byte)Math.Clamp((int)Math.Round(0.299 * c.R + 0.587 * c.G + 0.114 * c.B), 0, 255);
            }
        return gray;
    }

    private static ulong ParseHex(string hex)
    {
        try { return Convert.ToUInt64(hex, 16); } catch { return 0; }
    }

    /// <summary>读取当前分组结果；threshold 仅允许 2..8（9 段分桶在 8 位汉明距离内保证召回）。</summary>
    public object GetGroups(int threshold, int band)
    {
        threshold = Math.Clamp(threshold, 2, 8);
        var roots = PathSafety.GetGalleryRoots(_db);
        bool Under(string p) => UnderRoots(roots, p);

        // 精确重复（全文件指纹一致且大小一致）
        var exactRaw = _db.GetExactFingerprintGroups().Select(g => (g.Key, Paths: g.Paths.Where(Under).ToList())).Where(g => g.Paths.Count >= 2).ToList();
        var exactPaths = exactRaw.SelectMany(g => g.Paths).Distinct(StringComparer.OrdinalIgnoreCase).ToList();

        // 近似重复：9 段 × 7 位分桶 + 并查集（汉明距离 ≤ threshold 归为一组）
        var hashes = _db.GetAllHashes().Where(h => Under(h.Path)).ToList();
        int n = hashes.Count;
        ulong[] vals = new ulong[n];
        for (int i = 0; i < n; i++) vals[i] = ParseHex(hashes[i].DHash);
        var parent = new int[n];
        for (int i = 0; i < n; i++) parent[i] = i;
        int Find(int x) { while (parent[x] != x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; }
        void Union(int a, int b) { int ra = Find(a), rb = Find(b); if (ra != rb) parent[rb] = ra; }
        var buckets = new Dictionary<(int Band, ulong Key), List<int>>(n * 2);
        for (int i = 0; i < n; i++)
        {
            for (int b = 0; b < 9; b++)
            {
                ulong key = (vals[i] >> (b * 7)) & 0x7FUL;
                var k = (b, key);
                if (!buckets.TryGetValue(k, out var list)) { list = new List<int>(); buckets[k] = list; }
                foreach (int j in list)
                {
                    if (Find(i) == Find(j)) continue;
                    if (BitOperations.PopCount(vals[i] ^ vals[j]) <= threshold) Union(i, j);
                }
                list.Add(i);
            }
        }
        var nearGroups = new Dictionary<int, List<int>>();
        for (int i = 0; i < n; i++)
        {
            int r = Find(i);
            if (!nearGroups.TryGetValue(r, out var list)) { list = new List<int>(); nearGroups[r] = list; }
            list.Add(i);
        }
        var near = nearGroups.Values.Where(g => g.Count >= 2).ToList();

        // 同提示词变体分组
        var variantRaw = _db.GetPromptVariantGroups();

        // 批量加载卡片行
        var allPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var g in exactRaw) foreach (var p in g.Paths) allPaths.Add(p);
        foreach (var h in hashes) allPaths.Add(h.Path);
        foreach (var v in variantRaw) foreach (var p in v.Paths) allPaths.Add(p);
        var rowMap = _db.GetImagesByPaths(allPaths).ToDictionary(r => r.Path, StringComparer.OrdinalIgnoreCase);
        List<object> Rows(IEnumerable<string> paths) => paths.Where(rowMap.ContainsKey).Select(p => (object)LibraryEndpoints.ToFileDto(rowMap[p])).ToList();

        var exactGroups = exactRaw
            .Select(g => new { key = g.Key, count = g.Paths.Count, files = Rows(g.Paths) })
            .Where(g => g.files.Count >= 2)
            .OrderByDescending(g => g.count).Take(100).Cast<object>().ToList();

        var nearOut = near
            .Select(g =>
            {
                // 组内选一条路径作代表，记录与代表的最大汉明距离
                var ordered = g.OrderByDescending(i => hashes[i].Path).ToList();
                ulong baseVal = vals[ordered[0]];
                int maxDist = ordered.Skip(1).Select(i => BitOperations.PopCount(baseVal ^ vals[i])).DefaultIfEmpty(0).Max();
                return new { max_distance = maxDist, count = ordered.Count, files = Rows(ordered.Select(i => hashes[i].Path)) };
            })
            .Where(g => g.files.Count >= 2)
            .OrderByDescending(g => g.count).ThenBy(g => g.max_distance).Take(100).Cast<object>().ToList();

        var variants = variantRaw
            .Select(v => new
            {
                prompt_hash = v.PromptHash,
                seed_count = v.SeedCount,
                kind = v.SeedCount >= 2 ? "seed" : "params",
                count = v.Paths.Count,
                files = Rows(v.Paths),
            })
            .Where(v => v.files.Count >= 2)
            .OrderByDescending(v => v.count).Take(80).Cast<object>().ToList();

        var status = GetStatus();
        return new
        {
            threshold,
            exact = exactGroups,
            near = nearOut,
            variants,
            exact_count = exactGroups.Count,
            near_count = nearOut.Count,
            variant_count = variants.Count,
            indexed_hashes = hashes.Count,
            status,
        };
    }
}