# 项目开发指引

## 项目定位

绘匣（Huixia）是 Windows 原生（WinForms + WebView2）的本地 AI 图片资产工作台，后端 C#/.NET 8 + SQLite，前端为内嵌 ES Module 静态页面。当前公开版本见根目录 `VERSION`。

## 常用命令

```powershell
# 编译单文件 EXE → native\publish\绘匣.exe
./scripts/build.ps1

# 完整自包含回归（合成 220 张 PNG → 无界面后端 4 套 → 界面 6 套 → 清理）
python scripts/run_tests.py

# 仅后端回归（CI 使用）
python scripts/run_tests.py --skip-ui

# 可选：本机 ComfyUI 在线时的人工回归（离线会 SKIP）
python native/test_comfy_api.py
```

- 环境：Windows 10/11 x64、.NET 8 SDK、Python 3.10+ 与 Pillow、Node.js 22+（UI 回归）、WebView2 Runtime。
- 构建与测试的详细说明见 `docs/BUILD.md`；架构与安全模型见 `docs/ARCHITECTURE.md`。

## 架构要点（需读多个文件才能理解的约束）

- **启动顺序**：`Program.Main` → `AppPaths.Initialize`（解析数据目录/回收站/导出目录）→ 单实例互斥体 → `MainForm`（DB、同步、`LocalServer`、WebView2）或 `--headless`（无界面服务）。`AppPaths.NativeDataDir` 下存放 `gallery.db`、`thumbs/`、`backups/`、`app.log`、`webview2/`。
- **前端嵌入**：`native/GalleryApp/web/` 下的 `.js/.css/.html/.png` 由 `GalleryApp.csproj` 逐个以 `EmbeddedResource` 嵌入，`LocalServer` 通过 `GalleryWeb.<路径点分隔>` 读取。新增静态文件必须同步修改 csproj。
- **路径安全**：所有文件读写接口必须经 `PathSafety` 校验（绑定目录 / 回收站 / LoRA 目录）；回收站目录与导出目录来自 `AppPaths`/`PathSafety`，禁止在代码或前端硬编码本机路径。
- **本地 HTTP 安全**：`LocalServer.HandleAsync` 统一校验 Host、Origin、Sec-Fetch-Site、JSON Content-Type 与请求体大小；路由注册集中在各 `*Endpoints.cs`。
- **原图红线**：相册内删除只移入回收站并写 `recycle_origins`；永久删除仅回收站视图且服务端只允许回收站路径；不提供批量重命名/整理原图接口；`/move_files` 源限绑定目录/回收站。
- **ComfyUI 护栏**：`/api/comfy/queue` 在服务端强制二次预检，失败返回 400 且不调用 ComfyUI `/prompt`；不修改 ComfyUI 配置文件、不重启 ComfyUI。
- **SQL**：全部参数化；`LIKE ... ESCAPE '|'` 配合 `EscapeLike`（不要用反斜杠转义）。

## 测试约定

- 测试通过 `HUIXIA_DATA_DIR` / `HUIXIA_RECYCLE_DIR` 使用隔离临时目录；`native/test_common.py` 统一解析日志、数据库、备份、缩略图与回收站路径。
- UI 回归通过 `ui_reset.mjs` 公共复位，在同一应用进程内顺序执行；调试端口由 `HUIXIA_DEBUG_PORT` 控制（默认 9333）。
- 测试必须清理自己创建的图片、标签、相册、配方、导出与临时截图，不依赖个人图库。

## 提交与版本

- 版本号唯一来源是根目录 `VERSION`，`GalleryApp.csproj` 自动注入；不要手改 csproj 版本号。
- 按改动大小升级版本（`X.0.0` 架构/不兼容，`X.Y.0` 功能/明显体验，`X.Y.Z` 修复/小改），并在 `CHANGELOG.md` 顶部追加记录。
- 不提交用户数据、数据库、日志、`runtime/` 导出与构建产物；不提交个人路径、密钥或内部交接资料（`docs-internal/` 已被忽略）。