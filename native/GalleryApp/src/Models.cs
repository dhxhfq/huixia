namespace GalleryApp;

public sealed class ImageRow
{
    public string Path { get; set; } = "";
    public string Name { get; set; } = "";
    public string Folder { get; set; } = "";
    public string Date { get; set; } = "";
    public long Mtime { get; set; }
    public long Size { get; set; }
    public int Width { get; set; }
    public int Height { get; set; }
    public string Exif { get; set; } = "";
    public string ArchHash { get; set; } = "";
    public string PromptHash { get; set; } = "";
    public int Rating { get; set; }
    public int Status { get; set; }
    public string Comment { get; set; } = "";
    public bool Favorite { get; set; }
    public List<string> UserTags { get; set; } = new();
}

public sealed record TagCountItem(long Id, string Name, string Type, long Count);

public sealed record ParsedFile(
    string Path, string Name, string Folder, string Date, long Mtime, long Size,
    string Exif, List<(string Name, string Type)> Tags,
    int Width = 0, int Height = 0, string ArchHash = "", string PromptHash = "");
