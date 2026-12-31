# 项目开发指引

## 项目定位

绘匣（Huixia）是 Windows 原生（WinForms + WebView2）的本地 AI 图片资产工作台，后端 C#/.NET 8 + SQLite，前端为内嵌 ES Module 静态页面。当前公开版本见根目录 `VERSION`。

## 常用命令

```powershell
# 编译单文件 EXE → native\publish\绘匣.exe
./scripts/build.ps1

# 完整自包含回归（合成 220 张 PNG + LoRA 占位文件 → 无界面后端 7 套 → 界面 10 套 → 清理）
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
- **路径安全**：所有文件读写接口必须经 `PathSafety` 校验（绑定目录 / 回收站 / 细化结果目录 / LoRA 目录）；回收站目录、细化结果目录（`<数据目录>\refined`）与导出目录来自 `AppPaths`/`PathSafety`，禁止在代码或前端硬编码本机路径。`PathSafety.GetGalleryRoots(db)` = 绑定目录 + refined，是检索与同步的统一根目录口径；refined 由程序自动管理，禁止手动绑定，也不作为移动写入目标。
- **本地 HTTP 安全**：`LocalServer.HandleAsync` 统一校验 Host、Origin、Sec-Fetch-Site、JSON Content-Type 与请求体大小；路由注册集中在各 `*Endpoints.cs`。
- **原图红线**：相册内删除只移入回收站并写 `recycle_origins`；永久删除仅回收站视图且服务端只允许回收站路径；不提供批量重命名/整理原图接口；`/move_files` 源限绑定目录、回收站或细化结果目录。LoRA `.safetensors` 不是图片原图，`/api/loras/delete` 必须校验 LoRA 目录、扩展名、存在性与单次数量，经 `confirmed` 预检后走 Windows 系统回收站；不得删除 `lora_meta`、图片标签、图片索引或使用统计，同名多副本通过 `file_paths` 全量暴露给前端确认。
- **ComfyUI 护栏**：`/api/comfy/queue` 与 `/api/refine/queue` 都在服务端强制二次预检，失败返回 400 且不调用 ComfyUI `/prompt`；不修改 ComfyUI 配置文件、不在队列失败时自动重启。用户显式的本机进程控制由 `ComfyServiceManager` 与 `/api/comfy/service|config|start|stop` 承担：只管理回环地址对应实例，启动目录/Python/参数必须校验，绘匣启动并记录的进程可直接停止；停止端口对应的外部 Python 进程必须先返回 `requires_confirm` 并在 `force=true` 后执行，且拒绝结束非 Python 进程，不能按端口盲目杀整棵树。
- **细化闭环约束**：`RefineGraphBuilder` 使用固定模板构图（img2img / upscale），不改造源图工作流、永不改写源图；提交前必须上传源图（本机先传，远程地址仅在用户确认后上传，prepare 时用 `deferredUploads` 跳过 LoadImage 枚举校验）；结果回收坚持「本地助手」原则：图库目录（绑定目录含输出子目录、以及 refined）里能找到就直接认领（先按绑定目录相对路径认领，再按文件名匹配图库索引中的新文件，`IsInGalleryRoots` 不含回收站）；找不到才 `/view` 下载到 `refined\<日期>\` 并入库；`RefineJobTracker` 是单飞循环，离线时保持任务状态不变，运行中取消必须先确认 `/queue` 里运行的就是本任务才发 `/interrupt`；重试沿用落库的实际 seed。
- **SQL**：全部参数化；`LIKE ... ESCAPE '|'` 配合 `EscapeLike`（不要用反斜杠转义）。统计评分/状态等 `asset_meta` 口径时必须关联当前 `images` 索引，避免图片移走或删除后遗留元数据被计入；日期趋势按自然日补齐零值。
- **工作流状态**：固定 3 档（1 精选通过 / 2 淘汰 / 3 待精修，0 为清除），后端只接受 0–3；旧库 4/5 在 `EnsureSystemSchema` 中迁移到 3。状态元数据（label / action / hint）唯一来源是前端 `view.js` 的 `STATUS_META`，新增或调整状态需同步后端校验、迁移与 `STATUS_META`。界面只在图片区顶部 `#statusFilterBar` 放一排彩色快捷状态筛选，选中单状态显示处理方式提示条；侧栏不再重复状态导航，切换「全部图片 / 收藏夹」主导航时清空残留筛选（`switchView` 的 `!keepFilters` 分支）。

- **自动入库与整理增强（v1.5.0 / v1.11.1）**：`DirectoryWatcherService` 监听 `PathSafety.GetGalleryRoots(db)`（绑定目录 + refined，仅 `*.png`，防抖 900ms + 写入中最多补扫 3 次），只有事件/补扫/重试/巡检需求时才排定时器，空闲不得自续期；监听失败、目录暂不可用或恢复后由 15 秒健康检查自动重建并补扫，网络盘或监听异常时走 30 秒后端低频补扫（本地健康时 5 分钟静默核对）；`GET /api/sync/status` 返回 `watcher` 健康状态（`configured/active/missing/failed/polling/pending/running/last_error`），`SyncService.TrySync()` 返回 `Outcome`（Completed/SkippedBusy/Failed）与 `PendingWrites` 供监听区分跳过与写入中；`SyncService.Version` 经 `/api/sync/status` 供前端探测；`DuplicateService`/`GalleryDb.Organize.cs` 只做哈希分组（精确 / dHash 近似 / 同提示词变体），不自动删改原图，清理动作只走既有 `/move_files` 移回收站；`OrganizeEndpoints.cs` 承载重复、细化预设、智能相册、只读队列面板（`/api/refine/queue_detail`）与模型健康检查（`/api/health/models`，只读 `/object_info`，不下载、不改配置）；配方增强必须保持 `{{变量}}` 仅前端填充、不改原配方，导入兼容导出 DTO 的 `params_json`/`loras_json` 字段。前端说明文案优先放进 `infoTip()` 的「?」提示标（`dom.js`），且不要再给同一元素设置原生 `title`（自定义浮层与浏览器提示会重复出现）；弹层标题提示用 `openCustomModal` 第 5 参或 `showFormModal` 的 `tip`，界面只留操作焦点，不省略提示内容。
- **重复与变体（v1.13.0）**：近似分组先并查集召回、再按完全连接拆分，保证组内任意两张汉明距离 ≤ 阈值（超过 600 规模的连通块不拆分并标 `loose`，前端如实标注）；`max_distance` 必须是组内真实最大两两差异，不能只跟代表图比。**一对图要可合并必须同时满足：画幅一致（宽高比相对差 ≤3%，尺寸未知不拦截）、dHash ≤ 阈值、aHash ≤ 2×阈值**——单靠 dHash 在真实图库会出现「亮度分布碰巧相近但内容无关」的误报（实测 5 组里 3 组），改判定口径前必须先用真实数据量化误报/漏报。组内顺序即默认保留优先级（收藏 > 评分 > 工作流状态 > 像素数 > mtime > 路径），前端采用「选保留、其余待清理」模型：只有精确重复预选一张，近似与变体不做危险预选；清理仍只走 `/move_files` 移回收站。`dup_ignores` 只存组签名（`DuplicateService.ComputeSignature`，成员变化即失效），忽略/取消忽略接口不得移动或删除任何图片，路径必须过 `PathSafety` 图库根校验。卡片统一复用 `.module-card/.lift-card`、`.module-card-cover` 与自定义勾选框，勾选框必须重置全局 `input` 的 `min-width/min-height/padding`；组内次要操作复用 `context_menu.js` 的 `showContextMenu`。
- **提示标、下拉与对比弹层（v1.14.0）**：提示标说明文字只由 `dom.js` 的 `initTooltips()` 单一浮层 `.tip-layer` 渲染（宽度 `max(140, min(320, vw-20))`、左右夹取、下方空间不足向上翻转、滚动/缩放跟随、提示标被重绘摘掉时用 MutationObserver 收起）；**禁止**再给 `.info-tip` 加 CSS `::after` 或原生 `title`，也禁止新增第二套 tooltip 实现。全站 `select` 外观只在 `modules.css` 末尾维护一套（`appearance:none` + 内联 SVG 箭头 + `body.is-pointer select:focus` 去描边），各上下文只覆盖尺寸与底色；鼠标操作后不留焦点环靠 `initFocusMode()` 的 `body.is-pointer`，键盘操作必须保留焦点环。自定义勾选框统一走 `--check-size` 变量（LoRA 16px / 重复页 18px）与共享 `.ui-check`，新增勾选框不要再复制一套样式。对比弹层（`compare.js`）：图位缩略图 + 小图网格选择器（Esc 只关选择器）、`✕` 复用 `.circle-back-btn`；滑动画框尺寸必须由 `fitInto()` 按容器可用区域与图片真实宽高比计算（不要把 `clip-path` 绑在会留黑边的舞台宽度上）；工作流详情按 fullpath 走 `detailCache`，切换查看方式不得重复请求；**网格里放缩略图要用固定方形轨道**（`grid-auto-rows` + `width/height:100%`），`aspect-ratio` 网格项在定高容器里行高会被压成几像素。`/api/comfy/detect` 是只读探测：候选必须同时满足 `main.py` + `nodes.py` +（`comfy/` 或 `comfy_extras/`），`AutoDetectDir` 用同一判定；不得因为目录里有 `main.py` 就把 Python 包/脚本工程当候选（实测会从 2 个真候选膨胀到 32 个）。引擎面板的 KPI（`#refineKpiComfy`）只由 `refreshServicePanel` 写入，队列面板不得再写同一张卡；离线接口只回结论与 `error_code=unreachable`，原始异常文本放 `error_detail`，不得进界面或原生 `title`；地址非回环时引擎卡片只读，不提供启停与配置按钮。
- **灯箱操作信息架构（v1.8.0）**：图片详情采用独立滚动内容区 + 固定底部操作坞；收藏与回收站必须常驻可见，创作主操作（细化/放大、复刻/变体）形成第一视觉层级，对比/配方/更多为次级层级，复制与工作流等上下文操作跟随对应内容区块，返回入口放面板顶部。低频文件与诊断动作收进菜单但保留原元素 ID 和事件，回收站模式只显示恢复/永久删除；不要把所有按钮重新平铺成长列表。
- **页面层级与批量坞（v1.9.0）**：细化任务是侧栏一级页面 `#refineView`，单张参数/预检确认仍用模态框；`#drillBackBtn` 只用于 LoRA、统计等来源页下钻到图库的二级结果，一级导航和回收站不显示返回钮。回收站风险说明使用 `#recycleTitleTip`，不恢复常驻黄色长提示条或 `#backAlbumBtn`；回收站批量操作统一在 `#batchBar.is-recycle-dock`，图库右键与回收站右键必须按场景收敛，多选标签/相册/导出/细化等动作复用既有批量按钮，不复制业务实现。
- **固定操作栏（v1.10.2 / v1.10.3 / v1.11.0）**：各视图顶部改为一体化通栏——`.workspace-content` 顶部 padding 为 0、仅保留 `--workspace-pad-x: 14px` 左右内边距；`.gallery-quickbar` 与 `.sticky-ops` 用负左右外边距做通栏，`position:sticky; top:0`，背景取 `var(--panel)`，只有底边 1px 分隔线，**不要圆角、边框、独立卡片阴影或顶栏留白**（不得在顶栏和操作栏之间留空露出卡片）。`app.js` 的 `updateStickyOpsState()` 在滚动、内容变更与 resize 时统一切换 `.is-stuck`：仅在内容确实滚动且操作栏已吸附时加轻阴影。工具类视图用 `.sticky-ops.ops-inline` 把分段标签、搜索与操作按钮排在同一行（LoRA 工具栏与批量条同处 `.lora-ops`，配方库 `.recipes-ops` 模式标签用 `.tab-seg` 分段胶囊，重复与变体 `.dup-ops` 标签在左工具在右）；使用统计与细化任务的操作栏不再重复渲染 `h2`。工具栏与随选择出现的批量条必须放进同一个 `.sticky-ops` 容器，禁止按动态高度硬编码 `top`，也不要在各视图各写一套 sticky 样式；图库顶栏搜索框紧跟标题并吸收空白，排序/筛选/列表视图/同步新图收进右侧 `.topbar-actions.gallery-only-ctrl`。
- **LoRA 管理（v1.10.0 / v1.10.1 / v1.10.2）**：LoRA 卡片选择态、批量条和右键菜单只对存在 `file_path`/`file_paths` 的本地权重显示；缺权重历史卡片不提供删除入口。每张卡片左上角只保留一个 16px 自定义勾选框（`appearance:none`，选中时品牌色填充+白色对勾），外层标签只做透明点击热区，不再保留外层圆角框；`.lora-select-check input` 必须重置全局 `input` 的 `min-width/min-height/padding`，避免出现第二个白框。通用右键浮层复用 `context_menu.js` 的 `showContextMenu`，不要在 `loras.js` 复制一套菜单实现。删除必须遵循两步协议：前端先调用 `deleteLoraFiles(paths, false)` 取服务端预检清单（`requires_confirm/files`），用户确认后再以 `confirmed=true` 提交；`api.js` 的默认参数必须保持 `false`。界面文案与确认框必须明确「仅删除本地 `.safetensors` 权重并移入 Windows 系统回收站，不删除任何已生成图片、缩略图、图片标签、使用统计或卡片备注」；服务端返回 `scope=lora_weights_only`、`images_deleted=0`、`history_preserved=true`，删除成功后清空选择并重新拉取 `/api/loras`。

## 测试约定

- 测试通过 `HUIXIA_DATA_DIR` / `HUIXIA_RECYCLE_DIR` 使用隔离临时目录；`native/test_common.py` 统一解析日志、数据库、备份、缩略图与回收站路径。
- UI 回归通过 `ui_reset.mjs` 公共复位，在同一应用进程内顺序执行；调试端口由 `HUIXIA_DEBUG_PORT` 控制（默认 9333）。
- 测试必须清理自己创建的图片、标签、相册、配方、导出与临时截图，不依赖个人图库。

## 提交与版本

- 版本号唯一来源是根目录 `VERSION`，`GalleryApp.csproj` 自动注入；不要手改 csproj 版本号。
- 按改动大小升级版本（`X.0.0` 架构/不兼容，`X.Y.0` 功能/明显体验，`X.Y.Z` 修复/小改），并在 `CHANGELOG.md` 顶部追加记录。
- 不提交用户数据、数据库、日志、`runtime/` 导出与构建产物；不提交个人路径、密钥或内部交接资料（`docs-internal/` 已被忽略）。