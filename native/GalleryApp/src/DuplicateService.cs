using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Numerics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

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

    /// <summary>超过该规模的候选连通块不再做完全连接拆分（O(n³) 成本过高），按链式分组返回并标记 loose。</summary>
    private const int LooseComponentLimit = 600;

    /// <summary>不可合并的候选对（画幅或 aHash 不一致）在聚类矩阵里用该哨兵距离占位。</summary>
    private const int BlockedDistance = 1_000_000;

    /// <summary>近似重复要求画幅一致：两张图的宽高比相对差异不超过该比例。</summary>
    private const double AspectTolerance = 0.03;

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

    /// <summary>组内成员不变则签名不变；成员增删后签名自动变化，忽略记录随之失效。</summary>
    public static string ComputeSignature(IEnumerable<string> paths)
    {
        var sorted = paths
            .Where(p => !string.IsNullOrWhiteSpace(p))
            .Select(p => p.Trim())
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();
        using var sha = SHA256.Create();
        byte[] bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(string.Join("\n", sorted)));
        return Convert.ToHexString(bytes)[..16].ToLowerInvariant();
    }

    private sealed class DupGroup
    {
        public string Kind = "";
        public string Signature = "";
        public string PromptHash = "";
        public int Count;
        public int MaxDistance;
        public int SeedCount;
        public long TotalSize;
        public bool Loose;
        public bool Ignored;
        public List<object> Files = new();
    }

    /// <summary>读取当前分组结果；threshold 仅允许 2..8（9 段分桶在 8 位汉明距离内保证召回）。</summary>
    public object GetGroups(int threshold, int band)
    {
        threshold = Math.Clamp(threshold, 2, 8);
        var roots = PathSafety.GetGalleryRoots(_db);
        bool Under(string p) => UnderRoots(roots, p);

        // 精确重复（全文件指纹一致且大小一致）
        var exactRaw = _db.GetExactFingerprintGroups().Select(g => (g.Key, Paths: g.Paths.Where(Under).ToList())).Where(g => g.Paths.Count >= 2).ToList();
        var exactPathSet = new HashSet<string>(exactRaw.SelectMany(g => g.Paths), StringComparer.OrdinalIgnoreCase);

        // 近似重复：先用 9 段 × 7 位分桶 + 并查集做高召回候选连通块，
        // 再按完全连接拆成「组内两两汉明距离都不超过阈值」的簇，避免 A≈B、B≈C 把不相干的 A、C 串成一组。
        // 单靠 dHash 会把「亮度分布碰巧相近但内容无关」的图判成近似（实测真实图库 5 组里 3 组是误报），
        // 因此一对图要同时满足：画幅一致、dHash ≤ 阈值、aHash ≤ 2 × 阈值。
        var hashes = _db.GetAllHashes().Where(h => Under(h.Path)).ToList();
        int n = hashes.Count;
        ulong[] vals = new ulong[n];
        ulong[] avals = new ulong[n];
        int[] widths = new int[n];
        int[] heights = new int[n];
        var valByPath = new Dictionary<string, ulong>(StringComparer.OrdinalIgnoreCase);

        // 同提示词变体分组
        var variantRaw = _db.GetPromptVariantGroups();

        // 批量加载卡片行（聚类要用宽高做画幅校验，分组阶段复用同一份）
        var allPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var g in exactRaw) foreach (var p in g.Paths) allPaths.Add(p);
        foreach (var h in hashes) allPaths.Add(h.Path);
        foreach (var v in variantRaw) foreach (var p in v.Paths) allPaths.Add(p);
        var rowMap = _db.GetImagesByPaths(allPaths).ToDictionary(r => r.Path, StringComparer.OrdinalIgnoreCase);
        var ignored = _db.GetIgnoredDuplicateSignatures();

        for (int i = 0; i < n; i++)
        {
            vals[i] = ParseHex(hashes[i].DHash);
            avals[i] = ParseHex(hashes[i].AHash);
            valByPath[hashes[i].Path] = vals[i];
            if (rowMap.TryGetValue(hashes[i].Path, out var row)) { widths[i] = row.Width; heights[i] = row.Height; }
        }

        // 画幅一致：宽高比相对差异 ≤ AspectTolerance；尺寸未知时不做拦截，避免误丢真实重复。
        bool SameAspect(int i, int j)
        {
            if (widths[i] <= 0 || heights[i] <= 0 || widths[j] <= 0 || heights[j] <= 0) return true;
            double ri = (double)widths[i] / heights[i];
            double rj = (double)widths[j] / heights[j];
            return Math.Abs(ri - rj) <= AspectTolerance * Math.Max(ri, rj);
        }

        bool CanLink(int i, int j)
            => BitOperations.PopCount(vals[i] ^ vals[j]) <= threshold
               && BitOperations.PopCount(avals[i] ^ avals[j]) <= threshold * 2
               && SameAspect(i, j);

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
                    if (CanLink(i, j)) Union(i, j);
                }
                list.Add(i);
            }
        }
        var components = new Dictionary<int, List<int>>();
        for (int i = 0; i < n; i++)
        {
            int r = Find(i);
            if (!components.TryGetValue(r, out var list)) { list = new List<int>(); components[r] = list; }
            list.Add(i);
        }

        int PairDistance(int i, int j) => CanLink(i, j) ? BitOperations.PopCount(vals[i] ^ vals[j]) : BlockedDistance;

        var nearClusters = new List<(List<int> Members, bool Loose)>();
        foreach (var comp in components.Values)
        {
            if (comp.Count < 2) continue;
            if (comp.Count > LooseComponentLimit) { nearClusters.Add((comp, true)); continue; }
            foreach (var cluster in SplitCompleteLinkage(comp, PairDistance, threshold))
                if (cluster.Count >= 2) nearClusters.Add((cluster, false));
        }

        // 组内顺序 = 默认保留优先级：收藏 > 评分 > 工作流状态 > 像素数 > 修改时间 > 路径
        static int StatusRank(int s) => s == 1 ? 3 : s == 3 ? 2 : s == 0 ? 1 : 0;
        List<string> OrderForKeep(IEnumerable<string> paths) => paths
            .Where(rowMap.ContainsKey)
            .OrderByDescending(p => rowMap[p].Favorite)
            .ThenByDescending(p => rowMap[p].Rating)
            .ThenByDescending(p => StatusRank(rowMap[p].Status))
            .ThenByDescending(p => (long)rowMap[p].Width * rowMap[p].Height)
            .ThenByDescending(p => rowMap[p].Mtime)
            .ThenBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();

        DupGroup? BuildGroup(string kind, IEnumerable<string> paths, Func<string, int> distanceOf,
            Dictionary<string, string>? seeds, int maxDistance, int seedCount, bool loose, string promptHash)
        {
            var ordered = OrderForKeep(paths);
            if (ordered.Count < 2) return null;
            var group = new DupGroup
            {
                Kind = kind, PromptHash = promptHash, MaxDistance = maxDistance,
                SeedCount = seedCount, Loose = loose,
            };
            foreach (string p in ordered)
            {
                var row = rowMap[p];
                group.TotalSize += row.Size;
                string seed = "";
                if (seeds != null && seeds.TryGetValue(p, out var s)) seed = s;
                group.Files.Add(WithExtras(row, distanceOf(p), seed, exactPathSet.Contains(p)));
            }
            group.Count = group.Files.Count;
            group.Signature = ComputeSignature(ordered);
            group.Ignored = ignored.Contains(group.Signature);
            return group;
        }

        static object ToDto(DupGroup g) => new
        {
            kind = g.Kind,
            signature = g.Signature,
            prompt_hash = g.PromptHash,
            count = g.Count,
            max_distance = g.MaxDistance,
            seed_count = g.SeedCount,
            total_size = g.TotalSize,
            loose = g.Loose,
            ignored = g.Ignored,
            files = g.Files,
        };

        var exactGroups = exactRaw
            .Select(g => BuildGroup("exact", g.Paths, _ => 0, null, 0, 0, false, g.Key))
            .Where(g => g != null).Select(g => g!)
            .OrderByDescending(g => g.Count).ThenByDescending(g => g.TotalSize)
            .Take(100).ToList();

        var nearGroups = new List<DupGroup>();
        foreach (var (members, loose) in nearClusters)
        {
            var ordered = OrderForKeep(members.Select(i => hashes[i].Path));
            if (ordered.Count < 2) continue;
            ulong repVal = valByPath[ordered[0]];
            int maxPair = 0;
            foreach (string a in ordered)
            {
                foreach (string b in ordered)
                {
                    int d = BitOperations.PopCount(valByPath[a] ^ valByPath[b]);
                    if (d > maxPair) maxPair = d;
                }
            }
            var group = BuildGroup("near", ordered,
                p => (int)BitOperations.PopCount(valByPath[p] ^ repVal),
                null, maxPair, 0, loose, "");
            if (group != null) nearGroups.Add(group);
        }
        nearGroups = nearGroups
            .OrderByDescending(g => g.Count).ThenBy(g => g.MaxDistance)
            .Take(100).ToList();

        var variantGroups = variantRaw
            .Select(v => BuildGroup(v.SeedCount >= 2 ? "seed" : "params", v.Paths, _ => 0, v.SeedByPath, 0, v.SeedCount, false, v.PromptHash))
            .Where(g => g != null).Select(g => g!)
            .OrderByDescending(g => g.Count)
            .Take(80).ToList();

        return new
        {
            threshold,
            exact = exactGroups.Select(ToDto).ToList(),
            near = nearGroups.Select(ToDto).ToList(),
            variants = variantGroups.Select(ToDto).ToList(),
            exact_count = exactGroups.Count(g => !g.Ignored),
            near_count = nearGroups.Count(g => !g.Ignored),
            variant_count = variantGroups.Count(g => !g.Ignored),
            ignored_count = exactGroups.Count(g => g.Ignored) + nearGroups.Count(g => g.Ignored) + variantGroups.Count(g => g.Ignored),
            indexed_hashes = n,
            status = GetStatus(),
        };
    }

    /// <summary>把卡片 DTO 补上整理专用字段：与代表图的汉明距离、seed、是否已在精确重复中、mtime 与所在文件夹。</summary>
    private static object WithExtras(ImageRow row, int distance, string seed, bool inExact)
    {
        object dto = LibraryEndpoints.ToFileDto(row);
        if (JsonSerializer.SerializeToNode(dto, HttpApiHelpers.JsonOpts) is not JsonObject node) return dto;
        node["distance"] = distance;
        node["seed"] = seed;
        node["in_exact"] = inExact;
        node["mtime"] = row.Mtime;
        node["folder"] = row.Folder;
        return node;
    }

    /// <summary>完全连接聚类：只有当两簇合并后组内最大两两距离仍 ≤ threshold 才合并。
    /// distance 返回 BlockedDistance 的候选对（画幅或 aHash 不一致）永远不会被合并。</summary>
    private static List<List<int>> SplitCompleteLinkage(List<int> members, Func<int, int, int> distance, int threshold)
    {
        var result = new List<List<int>>();
        int n = members.Count;
        if (n < 2) return result;

        var dist = new int[n][];
        for (int i = 0; i < n; i++) dist[i] = new int[n];
        for (int i = 0; i < n; i++)
        {
            for (int j = i + 1; j < n; j++)
            {
                int d = distance(members[i], members[j]);
                dist[i][j] = d;
                dist[j][i] = d;
            }
        }

        var alive = new bool[n];
        var clusters = new List<List<int>>(n);
        for (int i = 0; i < n; i++) { alive[i] = true; clusters.Add(new List<int> { i }); }

        while (true)
        {
            int bestA = -1, bestB = -1, best = int.MaxValue;
            for (int a = 0; a < n; a++)
            {
                if (!alive[a]) continue;
                var row = dist[a];
                for (int b = a + 1; b < n; b++)
                {
                    if (!alive[b]) continue;
                    int d = row[b];
                    if (d < best) { best = d; bestA = a; bestB = b; }
                }
            }
            if (bestA < 0 || best > threshold) break;

            for (int k = 0; k < n; k++)
            {
                if (!alive[k] || k == bestA || k == bestB) continue;
                int merged = Math.Max(dist[bestA][k], dist[bestB][k]);
                dist[bestA][k] = merged;
                dist[k][bestA] = merged;
            }
            clusters[bestA].AddRange(clusters[bestB]);
            clusters[bestB].Clear();
            alive[bestB] = false;
        }

        foreach (var cluster in clusters)
            if (cluster.Count >= 2) result.Add(cluster.Select(i => members[i]).ToList());
        return result;
    }

    /// <summary>忽略一组（误报不再提示）。只写签名，不移动、不删除任何图片；路径必须在图库根内。</summary>
    public (bool Ok, string Error, string Signature) IgnoreGroup(IReadOnlyList<string> paths, string kind)
    {
        var roots = PathSafety.GetGalleryRoots(_db);
        var clean = paths
            .Where(p => !string.IsNullOrWhiteSpace(p) && UnderRoots(roots, p))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (clean.Count < 2) return (false, "至少需要 2 张图库内的图片", "");
        string signature = ComputeSignature(clean);
        _db.IgnoreDuplicateGroup(signature, kind ?? "", clean.Count);
        return (true, "", signature);
    }

    public (bool Ok, string Error, string Signature, bool Removed) UnignoreGroup(IReadOnlyList<string> paths)
    {
        var roots = PathSafety.GetGalleryRoots(_db);
        var clean = paths
            .Where(p => !string.IsNullOrWhiteSpace(p) && UnderRoots(roots, p))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();
        if (clean.Count < 2) return (false, "至少需要 2 张图库内的图片", "", false);
        string signature = ComputeSignature(clean);
        bool removed = _db.UnignoreDuplicateGroup(signature);
        return (true, "", signature, removed);
    }
}
