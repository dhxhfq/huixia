using System.Net;
using System.Text;
using System.Text.Json;

namespace GalleryApp;

public static class HttpApiHelpers
{
    public static readonly JsonSerializerOptions JsonOpts = new() { WriteIndented = false };

    public static async Task WriteJsonAsync(HttpListenerContext ctx, object obj, int status = 200)
    {
        byte[] bytes = JsonSerializer.SerializeToUtf8Bytes(obj, JsonOpts);
        ctx.Response.StatusCode = status;
        await WriteBytesAsync(ctx, bytes, "application/json; charset=utf-8");
    }

    public static async Task WriteTextAsync(HttpListenerContext ctx, string text, int status = 200)
    {
        ctx.Response.StatusCode = status;
        await WriteBytesAsync(ctx, Encoding.UTF8.GetBytes(text), "text/plain; charset=utf-8");
    }

    public static async Task WriteBytesAsync(HttpListenerContext ctx, byte[] bytes, string contentType)
    {
        ctx.Response.ContentType = contentType;
        ctx.Response.ContentLength64 = bytes.Length;
        try
        {
            await ctx.Response.OutputStream.WriteAsync(bytes, 0, bytes.Length);
        }
        catch (HttpListenerException) { }
        catch (IOException) { }
    }

    public static async Task<JsonDocument> ReadJsonAsync(HttpListenerContext ctx)
    {
        using var sr = new StreamReader(ctx.Request.InputStream, ctx.Request.ContentEncoding ?? Encoding.UTF8);
        string text = await sr.ReadToEndAsync();
        return JsonDocument.Parse(string.IsNullOrWhiteSpace(text) ? "{}" : text);
    }

    public static string Query(HttpListenerContext ctx, string key, string def = "") => ctx.Request.QueryString[key] ?? def;

    public static int QueryInt(HttpListenerContext ctx, string key, int def)
        => int.TryParse(ctx.Request.QueryString[key], out int v) ? v : def;

    public static string GetStr(JsonElement root, string name, string def = "")
        => root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.String ? el.GetString() ?? def : def;

    public static int GetInt(JsonElement root, string name, int def)
        => root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out int v) ? v : def;

    public static long GetLong(JsonElement root, string name, long def = 0)
        => root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out long v) ? v : def;

    public static bool GetBool(JsonElement root, string name, bool def)
    {
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty(name, out var el)) return def;
        if (el.ValueKind == JsonValueKind.True) return true;
        if (el.ValueKind == JsonValueKind.False) return false;
        return def;
    }

    public static List<string> GetStrList(JsonElement root, string name)
    {
        var list = new List<string>();
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
        foreach (var item in el.EnumerateArray()) if (item.ValueKind == JsonValueKind.String) list.Add(item.GetString()!);
        return list;
    }

    public static List<long> GetLongList(JsonElement root, string name)
    {
        var list = new List<long>();
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
        foreach (var item in el.EnumerateArray()) if (item.ValueKind == JsonValueKind.Number && item.TryGetInt64(out long v)) list.Add(v);
        return list;
    }

    public static List<int> GetIntList(JsonElement root, string name)
    {
        var list = new List<int>();
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty(name, out var el) || el.ValueKind != JsonValueKind.Array) return list;
        foreach (var item in el.EnumerateArray()) if (item.ValueKind == JsonValueKind.Number && item.TryGetInt32(out int v)) list.Add(v);
        return list;
    }
}
