# 架构与安全模型

## 总览

绘匣是单进程 Windows 桌面应用：

```text
WinForms 窗口 (MainForm)
  └─ WebView2 控件（加载内嵌静态页面，禁用 DevTools / 右键 / 浏览器快捷键）
        │  同源 HTTP（127.0.0.1:<随机端口>/infinite_image_browsing）
        ▼
LocalServer (HttpListener，随机空闲端口，仅本机回环)
  ├─ ImageEndpoints         索引检索、图片/缩略图/元数据、文件移动、回收站永久删除、打开文件/目录
  ├─ LibraryEndpoints       评分/状态/备注/标签、虚拟相册、绑定目录、同步
  ├─ LoraAndStatsEndpoints  LoRA 汇总、本地 safetensors 头读取、统计
  ├─ RecipeEndpoints        配方、提示词片段、JSON 导入导出
  ├─ WorkflowExportEndpoints 工作流详情/导出、干净导出
  ├─ ComfyEndpoints         ComfyUI 状态、预检、队列、任务轮询
  ├─ RefineEndpoints        细化闭环：options / prepare / queue / jobs / cancel / retry / ack / lineage
  └─ SettingsEndpoints      版本、偏好（主题/缩略图尺寸/回收站路径）、回收站原路径映射
        │
        ▼
GalleryDb (SQLite / WAL) ── SyncService（扫描与回填） ── ThumbnailService / DbBackupService
        └─ RefineJobTracker（2.5s 轮询 ComfyUI /queue 与 /history，回收结果 + 写入血缘）
```

- **原生壳**：`Program` 先初始化数据目录与单实例互斥体，再创建 `MainForm`；`MainForm` 用 WebView2 加载内嵌静态资源（`GalleryWeb.*` 资源），不启动外部浏览器或 Python 子进程。
- **数据目录解析**（`AppPaths.Initialize`）：
  1. `--data-dir <DIR>` 或 `HUIXIA_DATA_DIR` 优先；
  2. 否则若从源码布局运行且 `<项目根>/runtime/data/native/gallery.db` 已存在，沿用旧目录（兼容历史升级，不迁移数据）；
  3. 否则使用 `%LOCALAPPDATA%\Huixia`。
  - 回收站默认 `<数据目录>\recycle`，可用 `HUIXIA_RECYCLE_DIR` 覆盖；导出目录默认 `<数据目录>\exports\{workflows,clean,recipes}`；细化结果目录固定为 `<数据目录>\refined`（由绘匣自动管理，不允许手动绑定）。
- **单实例**：默认数据目录使用固定互斥体 `Local\Huixia.Native.SingleInstance`；自定义数据目录使用按路径哈希区分的互斥体，方便在运行正式实例的同时执行隔离测试。
- **无界面模式**：`--headless` 仅初始化数据库、执行一次同步并启动 `LocalServer`，不创建窗口/WebView2，用于 CI 与自动化回归。

## 后端模块（`native/GalleryApp/src/`）

| 模块 | 职责 |
| --- | --- |
| `Program.cs` | 命令行/环境变量解析、`AppPaths`、单实例、`--headless` 启动 |
| `MainForm.cs` | 高 DPI 窗口、WebView2 初始化与重试、启动顺序（DB → 同步 → 本地服务 → 页面） |
| `PathSafety.cs` | 路径归一化、绑定目录/回收站/细化结果目录/LoRA 目录白名单、`IsAllowedImageFile`、`GetGalleryRoots` |
| `GalleryDb*.cs` | SQLite 建表与 CRUD：图片、标签、检索与分组、资产元数据、虚拟相册、指纹、配方/片段、LoRA、回收站映射、偏好 |
| `SyncService.cs` | 扫描绑定目录（仅 `*.png`，跳过回收站）、增量索引、外部改名/移动指纹重连、缺失元数据回填、孤儿缩略图清理、每日备份触发 |
| `MetadataParser.cs` / `PngChunkReader.cs` / `WorkflowSummary.cs` | PNG 文本块读取、ComfyUI/A1111 参数解析、管线/提示词哈希、干净副本写出（跳过 `tEXt/iTXt/zTXt/eXIf`，原样保留 IDAT 与 CRC） |
| `ThumbnailService.cs` | 缩略图缓存（`SHA256(路径)[..16]_maxSide.jpg`，按 mtime 失效，清理无主缓存） |
| `DbBackupService.cs` | 每个自然日首次有数据同步时，用 SQLite 在线备份 API 生成单文件备份（保留 7 份；空库不备份） |
| `SafetensorsReader.cs` | 只读 `.safetensors` 头部 JSON `__metadata__`（上限 32 MB，按 mtime 缓存） |
| `ComfyClient.cs` / `ComfyGraphBuilder.cs` / `ComfyPreflight.cs` | 查询 ComfyUI `/object_info`（30 秒缓存、禁用系统代理）、基于源图真实工作流改参数、在线核对节点/模型/LoRA/采样器/数值范围 |
| `RefineGraphBuilder.cs` | 细化模板构图：`img2img`（Checkpoint → LoRA 链 → CLIP → LoadImage → VAEEncode → KSampler → VAEDecode → SaveImage）与 `upscale`（LoadImage → UpscaleModelLoader → ImageUpscaleWithModel → ImageScale → SaveImage）；参数校验、目标尺寸计算（8 像素对齐、长边上限、4096×4096 上限）、源图默认值提取（prompt 优先，回退 exif） |
| `RefineService.cs` | 细化能力探测（options：节点/模型/LoRA/采样器枚举 + 默认值 + 不可用原因）、上传源图（`huixia_<sha256前16位>.png`，内容哈希去重）、构图 + 预检（远程地址在确认前不上传，`ComfyPreflight` 支持 `deferredUploads` 豁免） |
| `RefineJobTracker.cs` | 细化任务后台跟踪（单飞循环 2.5 秒）：`/queue` 判定 queued/running，`/history` 判定 success/failed/cancelled；结果回收坚持「本地助手」原则：图库目录（绑定目录含输出子目录、以及 `refined`）里能找到就直接认领（先按绑定目录相对路径认领，再按文件名匹配图库索引中的新文件，不认回收站），找不到才 `/view` 下载写入 `refined\<日期>\` 并入库；写入血缘；连续 3 次查不到标记 interrupted；离线保持原状态 |
| `GalleryDb.Refine.cs` | `refine_jobs`、`image_lineage` 的读写与按子/父/文件名查询 |
| `DirectoryWatcherService.cs` | 对 `PathSafety.GetGalleryRoots(db)` 挂 `FileSystemWatcher`（仅 `*.png`、含子目录、~900ms 防抖，触发后再补扫一次），绑定目录变化时 `Refresh()`；配合 `SyncService.Version` / `LastSyncMs` 供前端轮询 `/api/sync/status` |
| `DuplicateService.cs` | 后台计算 9×8 dHash 与 8×8 aHash 写入 `image_hashes`（按大小/mtime 判过期）；精确重复按 `file_fingerprints`，近似重复按 64 位 dHash 分桶 + 并查集（阈值 2–8），同提示词变体按 `prompt_hash` 分组并统计不同 seed；只分组，不删文件 |
| `GalleryDb.Organize.cs` | 哈希存取、重复/变体候选查询、`refine_presets` / `smart_albums` CRUD、标签用量统计（模型/LoRA 健康检查用） |
| `OrganizeEndpoints.cs` | `/api/duplicates*`、`/api/refine/presets*`、`/api/smart_albums*`、`GET /api/refine/queue_detail`（只读 `/queue` + `/system_stats`，匹配绘匣任务）、`GET /api/health/models`（只读 `/object_info` 核对模型/LoRA，缺失只提示） |
| `LocalServer.cs` | 路由表、请求来源与媒体类型校验、安全响应头、静态内嵌资源服务；持有 `DuplicateService` 与 `DirectoryWatcherService` |
| `*Endpoints.cs` | 各业务 HTTP 路由；统一 JSON 响应与错误码约定 |

### 数据库表

- 基础：`images`（主键 `path`，含 `width/height/arch_hash/prompt_hash`）、`tags`、`image_tags`、`meta`。
- 管理：`asset_meta`（评分/状态/备注）、`collections`、`collection_images`、`file_fingerprints`、`prompt_recipes`、`prompt_snippets`、`lora_meta`。
- 状态：`recycle_origins`（回收站完整路径 → 原路径）、`app_settings`（`theme`、`thumb_size`）。
- 细化闭环：`refine_jobs`（来源图、模式、实际参数 JSON、上传名、ComfyUI `prompt_id`、状态、错误摘要、输出 JSON、`notified` 已读标记、时间戳）、`image_lineage`（子图 → 父图 + 任务 + 模式 + 参数；同步发现子图已消失时一并清理）。
- 组织与效率：`image_hashes`（dHash/aHash + 文件大小/mtime）、`refine_presets`（名称唯一、模式限 img2img/upscale、参数 JSON）、`smart_albums`（保存筛选条件快照 JSON）。
- SQL 全部参数化；`LIKE` 统一使用 `ESCAPE '|'` 配合 `EscapeLike`，避免 Windows 路径中的 `\` 被当成转义符导致子目录搜索失效。

## 前端模块（`native/GalleryApp/web/js/`）

- 入口与状态：`app.js`（启动、视图切换、快捷键、2.5 秒同步版本探测 + 15 秒兜底自动同步）、`state.js`、`dom.js`（`h()` 统一 `textContent`，不拼接未转义 HTML；`infoTip()` 轻量提示标，说明文案放入悬停/聚焦提示，界面保持简洁）。
- 检索与导航：`search_controller.js`（分页/分组/筛选芯片/空状态、`collectFilterSnapshot` / `applyFilterSnapshot`）、`sidebar.js`（含智能相册列表与保存/重命名/删除）、`filters.js`、`view.js`。
- 资产管理：`lightbox.js`、`inspector.js`、`batch.js`、`batch_extra.js`。
- 业务视图：`loras.js`、`recipes.js`（含 `{{变量}}` 填充弹窗与单条 JSON 复制）、`analytics.js`（含模型/LoRA 健康检查）、`duplicates.js`、`settings.js`、`compare.js`（并排/滑动/差分）、`workflow_ui.js`、`comfy_ui.js`、`refine_ui.js`（细化弹窗与参数预设、批量细化、任务中心只读队列面板、3 秒轮询与完成提示、灯箱血缘展示）。
- 样式：`gallery.css`、`app-shell.css`、`modules.css`。
- 静态资源以嵌入资源方式打包，新增 `.js/.css` 时须同步加入 `GalleryApp.csproj` 的 `EmbeddedResource`（`LogicalName="GalleryWeb.<路径点分隔>"`）。
- 回收站目录由服务端 `GET /api/prefs` 返回，前端不在代码中硬编码任何本机路径。

## 本地 HTTP 安全模型

1. **回环与随机端口**：`HttpListener` 前缀仅为 `http://127.0.0.1:<端口>/`，端口在启动时动态分配，随进程结束关闭。
2. **请求来源校验**（所有路径，先于路由执行）：
   - `Host` 必须等于 `127.0.0.1:<端口>` 或 `localhost:<端口>`（防 DNS 重绑定）；
   - 若带 `Origin`，必须与服务同源，否则 `403`；
   - 若带 `Sec-Fetch-Site`，只接受 `same-origin` / `none`，否则 `403`；
   - 带请求体的非 GET/HEAD 请求必须是 `application/json`，否则 `415`；请求体超过 64 MB 返回 `413`。
   - 不带上述浏览器头的本机脚本/curl 仍可调用（测试即以此方式运行），因此该机制**只用于阻止恶意网页跨站访问本机服务**，不构成身份认证；请勿把端口暴露到公网或局域网。
3. **安全响应头**：`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Cross-Origin-Resource-Policy: same-origin`。
4. **路径边界**：`PathSafety` 统一归一化并区分大小写不敏感前缀，防止 `C:\data` 误匹配 `C:\data2`。
   - 读取/打开图片、缩略图、生成信息、工作流详情、配方来源图、干净导出源、ComfyUI 复刻源、细化源与血缘：必须位于已绑定扫描目录、回收站或细化结果目录内；
   - `GET /files` 列目录：只允许回收站或绑定目录；
   - `/delete_files`：仅回收站内文件（整批出现越界项即 400 拒绝）；
   - `/move_files`：源仅限绑定目录、回收站或细化结果目录，目标仅限回收站或绑定目录/回收站记录的恢复原路径（细化结果目录不作为写入目标，也不允许手动绑定）；
   - 工作流/干净副本/配方导出的目标目录：必须为绝对路径且不是磁盘根（允许用户选择任意导出位置，因为这是显式导出动作，且受来源校验保护）；
   - LoRA `.safetensors` 头读取：只允许已保存或由绑定目录推导出的 `models\loras` 目录。
5. **检索边界**：未绑定任何扫描目录时检索直接返回空；`folder` 筛选只能落在绑定目录之下，防止借参数读取任意磁盘索引。

## 回收站流程

```text
绑定目录图片 ──/move_files(dest=回收站)──▶ 回收站目录
     ▲                                      │ 写入 recycle_origins(回收站完整路径 → 原路径)
     └──────/move_files(dest=原目录)───────┘ 恢复后删除映射并重建索引
回收站视图 ──/delete_files (二次确认)──▶ 永久删除，仅允许回收站内路径
```

- 回收站目录不参与图库扫描（`SyncService` 跳过回收站内文件，设置接口也禁止把回收站目录本身加入绑定）。
- 永久删除入口只在前端回收站视图出现，且删除前弹出二次确认；服务端仍独立校验路径边界。

## ComfyUI 出图护栏

- 预检：前端调用 `/api/comfy/prepare`，服务端在线读取 ComfyUI `/object_info`，核对节点类、必填连线、模型/LoRA/采样器/调度器等下拉值与数值范围，返回 `preflight.ok` 和问题列表。
- 提交：即使前端显示通过，`POST /api/comfy/queue` 也会在服务端使用同一预检逻辑再次校验；任何预检失败都返回 `400`，不会调用 ComfyUI `/prompt`。通过后前端仍需用户在确认弹层中点击确认。
- 程序从不修改 ComfyUI 配置（如 `extra_model_paths.yaml`），也不会重启 ComfyUI。

## 细化闭环（ComfyUI 联动）

```text
图库选图 ──GET /api/refine/options──▶ 节点/模型探测 + 源图元数据默认值 + 可用性原因
   │
   ├─POST /api/refine/prepare──▶ 本机：上传源图 + 模板构图 + 预检（远程地址：暂不上传，仅构图 + 跳过 LoadImage 枚举校验）
   │
   └─POST /api/refine/queue────▶ 服务端重建 + 二次预检（不过 400 不调 /prompt）→ 上传 → InsertRefineJob → /prompt → 启动跟踪
                                              │
                        RefineJobTracker（2.5s）：/queue → queued/running；/history → success/failed/cancelled
                                              │ success
                        outputs[].images → 本地助手原则：图库目录里能找到就直接认领（绑定目录相对路径 / 按文件名匹配绑定目录+refined 内的新文件）；找不到才 /view 下载到 <数据目录>\refined\<日期>\ 并入库
                                              └─ LinkLineage(child, parent, job, mode, params)
```

- 两套模板构图（不改造源图工作流，也永不改写源图）：`img2img` 默认 denoise 0.35、seed 随机但落库实际值以便重试复现；`upscale` 走放大模型 + `ImageScale` 精确落到目标尺寸（8 像素对齐，受长边上限与 4096×4096 约束）。
- 取消：排队中走 `/queue {"delete":[id]}`；运行中仅当 ComfyUI `/queue` 的 `queue_running` 确认是本任务的 `prompt_id` 时才发 `/interrupt`，否则返回 409。
- 重试：仅终态任务可重试，读取落库的 `params_json`（含已解析的 seed）重新提交。
- 血缘：`/api/refine/lineage?path=` 返回 parent、children 与向上最多 20 层的迭代链；灯箱底部展示。
- 细化结果目录 `<数据目录>\refined` 由程序自动管理：`PathSafety.GetGalleryRoots` = 绑定目录 + refined（去重），参与检索/缩略图/再细化，但禁止手动绑定，也不作为 `IsAllowedDest` 写入目标；回收站原有护栏不变。
- 预设 / 批量 / 只读面板：细化预设只存参数（模式限 img2img/upscale）；`POST /api/refine/batch_queue` 逐张复用 `SubmitCoreAsync`（每张都做服务端二次预检，不过不调 `/prompt`，单张失败不阻断，1–50 张）；`/api/refine/queue_detail` 与 `/api/health/models` 均只读 ComfyUI，不改配置、不下载文件、不自动整理原图；重复整理只输出分组，用户确认后仅通过既有 `/move_files` 移入回收站。

## 同步、分页与备份

- 同步可由 `/db/update_image_data`、`/db/rebuild_index` 或目录监听触发；`SyncService.Version` 在有新增/待回填时自增，前端每 2.5 秒探测 `/api/sync/status`，版本变化才自动同步，另有 15 秒兜底；总数不变不重绘，总数变化按已加载数量重拉并恢复滚动位置；细化任务成功回流后也会主动触发一次同步。
- 外部改名/移动：扫描时对消失路径与新增路径按「文件大小 + 快速内容指纹」匹配并重连原有评分/标签/相册归属。
- 每日备份：仅当图库有图片时生成；备份文件改为 `journal_mode=DELETE` 单文件，自动保留最近 7 份。

## 已知限制

- 仅支持 Windows 10/11 x64；需要 WebView2 Runtime。
- 仅索引 PNG；不支持视频、语义向量检索/聚类。
- 本地 HTTP 服务不做账号鉴权，安全边界依赖回环绑定 + 来源校验 + 路径白名单。
- ComfyUI 相关能力要求本机或配置的 ComfyUI 在线；离线时预检会明确失败并禁止提交。
- UI 回归测试需要可交互桌面会话与 WebView2 调试端口；CI 默认运行无界面后端回归。