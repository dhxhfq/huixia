param(
    [string]$Output = "",
    [switch]$NoRestore
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$project = Join-Path $root "native\GalleryApp\GalleryApp.csproj"
if (-not $Output) { $Output = Join-Path $root "native\publish" }

# 优先使用显式配置的 DOTNET_ROOT（便于同时装有运行时的机器指定 SDK），否则使用 PATH 中的 dotnet
$dotnet = ""
if ($env:DOTNET_ROOT) {
    $candidate = Join-Path $env:DOTNET_ROOT "dotnet.exe"
    if (Test-Path -LiteralPath $candidate) { $dotnet = $candidate }
}
if (-not $dotnet) {
    $cmd = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($cmd) { $dotnet = if ($cmd.Source) { $cmd.Source } else { $cmd.Name } }
}
if (-not $dotnet) { throw "未找到 dotnet，请安装 .NET 8 SDK 或设置 DOTNET_ROOT 指向 SDK 安装目录" }
$sdks = & $dotnet --list-sdks 2>$null
if (-not $sdks) { throw "未找到 .NET SDK（$dotnet）。请安装 .NET 8 SDK，或设置 DOTNET_ROOT 指向包含 dotnet.exe 与 sdk 的目录" }

$argsList = @("publish", $project, "-c", "Release", "-r", "win-x64", "--self-contained", "true", "-o", $Output)
if ($NoRestore) { $argsList += "--no-restore" }
& $dotnet @argsList
if ($LASTEXITCODE -ne 0) { throw "dotnet publish 失败，exit=$LASTEXITCODE" }
Write-Host "发布完成：$Output"