# 绘匣（Huixia）· AI 图片资产工作台

[![CI](https://github.com/dhxhfq/huixia/actions/workflows/ci.yml/badge.svg)](https://github.com/dhxhfq/huixia/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078D4)

绘匣是一款面向本地 AI 绘画工作流的 **Windows 原生 PNG 资产管理与检索工具**。它为 ComfyUI / A1111 生成的图片建立本地索引，解析提示词、模型、LoRA 与生成参数，提供模糊搜索、收藏与状态整理、重复/变体分组、统计看板、虚拟相册、双图对比、工作流导出、干净导出、ComfyUI 预检复刻与细化结果回流等能力。界面按高频操作优先组织，所有数据保存在本机 SQLite，不联网、不上传。

> 当前源码版本 **v1.14.0**（Windows 10/11 x64，自带 .NET 8 运行时；发布版可从 Releases 下载，也可按下方说明从源码构建）。

![绘匣主界面](docs/screenshots/main.png)

## 功能概览

- **本地 PNG 索引与自动入库**：扫描用户绑定的目录，只收录 PNG；解析 ComfyUI `prompt` 工作流与 A1111 `parameters` 元数据，回填分辨率、管线哈希与提示词哈希。`DirectoryWatcherService` 监听绑定目录与 `refined`，ComfyUI 新出图/细化结果落入后防抖自动入库（空闲即停止，不后台空转）；监听出错或目录暂时不可用恢复后自动重建并补扫，网络盘/监听异常时启用后端低频补扫，前端通过 `/api/sync/status` 版本探测联动刷新（同接口返回监听健康状态）。
- **找图与筛选**：搜索框默认按空白分词，对文件名、提示词与备注做模糊匹配；同时兼容 `,`（且）、`;`（或）、`!`（排除）与英文引号精确短语等高级语法。支持标签包含/排除、状态、星级、日期、最小像素、LoRA 快速分类、文件夹树、按管线/LoRA 分组与真分页（每页 200）。**智能相册**保存筛选条件快照，点开时重新检索，图库增减自动跟随。
- **重复与变体整理**：独立视图按「精确重复 / 近似重复（64 位 dHash + aHash，阈值 4/6/8）/ 同提示词变体（按提示词哈希与 seed 数）」分组，只分组不自动删。交互采用**保留模型**：勾选要保留的图，其余标记为待清理，确认后移入回收站（原图红线不变）。精确重复默认保留最优一张（收藏 > 评分 > 工作流状态 > 像素数 > 修改时间），近似重复与变体**不做危险预选**，必须人工挑；近似分组按完全连接拆分，且一对图要同时满足画幅一致（宽高比相对差 ≤3%）、dHash ≤ 阈值、aHash ≤ 2×阈值才会合并，组内任意两张都不超过所选阈值，不会再因链式相似或亮度分布碰巧相近把不相干的图串进同一组；每张卡片给出与基准图的差异位数、seed、日期、所在文件夹与状态/收藏/评分，可直接「只留这张」或打开双图对比；误报可「忽略这组」，忽略只记组签名、不动任何图片，并可随时恢复。
- **资产整理**：1–5 星评分、3 档工作流状态（精选通过 / 淘汰 / 待精修，各带对应处理方式）、备注、自定义标签、收藏夹、虚拟相册；切换「全部图片 / 收藏夹」时会清空上一次的临时筛选，避免收藏内容被残留条件遮蔽。所有整理数据写入本地数据库，不改动原图文件。
- **灯箱与工作流工具**：详情内容独立滚动，底部固定操作坞把主创作操作（「细化 / 放大」「复刻 / 变体出图」）与高频整理操作（收藏、回收站、对比、存配方）分组展示；打开原图、打开所在文件夹、干净导出、找同管线图等低频动作收入「更多」菜单，提示词复制和工作流导出跟随对应内容区块。支持滚轮 / 双击 / 工具栏 / `+` `-` `R` 缩放、放大后拖动平移与 1:1 查看；回收站图片只显示恢复与永久删除，移入回收站后自动跳到下一张继续浏览。
- **双图对比**：头部用左右两个图位缩略图换图（点开是按视口夹取的小图网格选择器，Esc 只关选择器）、`⇄` 互换与右上角 `✕` 关闭；「查看方式」分段切换 **并排对比**（同步缩放/平移、适应窗口/放大/缩小）、**滑动对比**（画框按容器与图片真实宽高比自适应，分界线与画面严格对齐，整幅可拖动，键盘 ←/→ 微调、Shift 快调、Home/End、双击回中）与 **像素差分**（红色热图 + 图例色带 + 差异像素占比/平均亮度差/最大差/两图尺寸）；差异表高亮模型、CLIP、VAE、Steps、CFG、采样器、调度器、种子、尺寸、LoRA 组合与正负提示词的差异，切换查看方式不会重复拉取两图参数。
- **LoRA 库、配方库与统计看板**：LoRA 卡片严格对应本地 LoRA 目录中真实存在的 `.safetensors` 权重（同名多目录副本合并）；图片标签、叠加使用关系、备注与统计只用于卡片详情和用图展示，不会反向生成缺权重卡片或“组合 LoRA”卡片。读取权重文件头说明，支持勾选批量管理和右键操作：可打开所在文件夹，或先经服务端预检清单、再由用户确认，**仅**把 `.safetensors` 权重文件移入 Windows 系统回收站；不会删除任何已生成图片、缩略图、图片标签、使用统计或卡片备注，同名多副本会在确认框中按实际文件数提示。删除权重后卡片从库中移除，补回同名权重后自动恢复备注、封面与用图关联。保存/复用提示词配方与提示词片段，支持 `{{主题}}` 变量占位符填充、单条配方复制 JSON 与整库导入导出（导出→导入参数/LoRA 不丢失）。统计页按核心指标、近 14 天趋势、评分/状态构成与模型/LoRA/采样器排行组织，并可对照当前 ComfyUI 做模型/LoRA 健康检查（只提示缺失，不自动下载、不改配置）。图片引用了本地不存在的 LoRA 时，不影响图片元数据、搜索和整理，只在图片详情与健康检查中提示。
- **ComfyUI 连接与本机服务控制**：可配置 ComfyUI 地址、本机目录、Python 可执行文件与可选启动参数；在「细化任务」页查看在线状态、端口/PID、运行与排队数量、可用内存和队列负载，并可由用户显式启动或关闭本机 ComfyUI。引擎卡片提供 **一键导入**（只读探测本机 ComfyUI：正在监听当前端口的进程 → 环境变量 `COMFYUI_DIR` → 项目同级目录 → 固定盘受限扫描；候选必须同时有 `main.py`、`nodes.py` 与 `comfy/`，无关的 Python 工程不会进列表）与 **手动填写**，操作说明收在提示标内。状态细分为在线 / 启动中 / 端口被占用 / 未运行 / 待配置 / 远程地址（只读）；绘匣托管启动的进程可直接关闭，若端口对应外部手动启动的 Python 进程会先展示 PID/进程名并要求二次确认，非 Python 进程不提供关闭。服务控制不会修改 ComfyUI 配置文件，也不会在队列失败时自动重启；离线时界面只给结论与下一步，不透出底层连接异常。
- **ComfyUI 预检出图**：基于源图/配方的真实工作流改参数，向已配置的 ComfyUI 查询节点、模型、LoRA、采样器与参数范围并预检；**未通过预检不可提交**，通过后仍需人工确认，服务端提交前会二次预检。
- **ComfyUI 细化闭环**：在图库里对任意 PNG 点「细化 / 放大」（灯箱底部按钮、右键菜单或侧栏「细化任务」），选「轻量重绘（img2img）」或「模型放大（upscale）」，默认参数取自源图元数据（模型、LoRA、提示词、步数、CFG、采样器），可改提示词与重绘强度；支持保存/套用细化参数预设，批量选中最多 50 张按同一预设逐张预检入队（预检不过不调 `/prompt`，单张失败不阻断并逐张列出原因）。任务在独立的「细化任务」页面集中跟踪，页内以状态指标条、任务分布条、服务控制台和只读实时队列展示运行情况，并标出哪些是绘匣任务；单张参数确认仍保留为上下文弹窗。结果自动回流图库（本地助手原则：图库目录里能找到就直接认领——绑定目录中的输出，含 ComfyUI 输出子目录；找不到才下载到 `<数据目录>\refined\` 并立即入库），记录来源图 / 模式 / 参数的血缘，可在灯箱查看「细化自」「细化结果」「迭代链」，并支持与原图滑动对比 / 像素差分、按原参数原 seed 重试、对结果继续细化。永不改写源图，也不改造源图自带工作流。
- **右键菜单与多选整理**：图库与回收站使用不同右键矩阵：图库提供打开、目录、细化、收藏、状态、标签、相册、对比、导出、批量细化和删除；回收站只提供打开、回收站目录、恢复与永久删除。Ctrl / Shift 多选和列表复选框会自动进入批量模式，回收站批量坞固定提供全部选中、取消选中、恢复选中和删除选中。
- **克制的界面层级**：各视图顶部改为一体化通栏——顶栏与当前视图的操作栏直接相连、不再分成两张独立卡片，向下滚动时整条操作栏无缝吸附在顶栏下方（同一套规则，仅吸附后加轻阴影）；图库顶栏按「标题/统计 → 搜索 → 排序/筛选/列表/同步」排布，LoRA、配方库、重复与变体等把分段标签、搜索与批量操作收进同一行；状态筛选集中为图片区顶部的一排彩色快捷芯片，文件夹、相册与高级设置的补充说明收进 `?` 提示标或折叠面板；LoRA 卡片左上角只保留一个 16px 自定义勾选框，选中显示对勾；LoRA、统计等下钻结果使用左上角圆形返回，一级页面不重复放置返回按钮；回收站自动隐藏搜索、排序、筛选等无关图库工具，风险说明收进标题提示标，减少重复入口和视觉噪音；全站 `?` 提示标共用同一层自适应浮层（宽度随视口收敛、左右夹取、下方空间不足时向上翻转），不会再被容器边界裁切，也不会同时弹出两套提示。
- **安全的原图管理**：相册内删除只把文件移入「回收站」目录并记录原路径映射；恢复时回到原位置；永久删除只在回收站视图提供，需二次确认，服务端拒绝删除回收站以外的文件。
- **本地优先与备份**：SQLite 单文件数据库 + 每日自动备份（保留最近 7 份）+ 可重建的缩略图缓存；运行日志与全部数据都在本机。

## 快速开始

1. 从 [Releases](https://github.com/dhxhfq/huixia/releases/tag/v1.9.0) 下载 `Huixia-v1.9.0-win-x64.exe`（Windows 10/11 x64，需要系统已安装 WebView2 Runtime；Windows 11 默认自带）。也可按下方说明从源码构建。
2. 双击运行；首次启动点击左下角 **设置**，添加存放 PNG 图片的目录（例如 ComfyUI 的 `output` 目录）。
3. 后续直接在相册中搜索、评分、整理；需要复刻出图时，在左下角 **设置** 中确认 ComfyUI 地址（默认 `http://127.0.0.1:8188`）。也可进入 **细化任务 → 启动设置**，填写 ComfyUI 根目录、该实例使用的 Python（通常是 `.venv\Scripts\python.exe` 或 `venv\Scripts\python.exe`）和启动参数，之后在同一页面启动/关闭本机服务。

默认数据位置：

| 内容 | 默认路径 |
| --- | --- |
| 数据根目录 | `%LOCALAPPDATA%\Huixia`（从旧源码布局 `runtime/data/native/gallery.db` 升级时沿用原目录） |
| 数据库 | `<数据目录>\native\gallery.db` |
| 每日备份 | `<数据目录>\native\backups\gallery-YYYYMMDD-HHmmss.db`（保留 7 份） |
| 缩略图缓存 | `<数据目录>\native\thumbs\`（可删除，自动重建） |
| 运行日志 | `<数据目录>\native\app.log` |
| ComfyUI 托管进程日志 | `<数据目录>\native\comfy-service.log`（仅记录通过绘匣启动的进程输出） |
| 图片回收站 | `<数据目录>\recycle`（可用 `HUIXIA_RECYCLE_DIR` 覆盖）；LoRA 权重删除进入 Windows 系统回收站 |
| 细化结果目录 | `<数据目录>\refined\<YYYYMMDD>\`（绘匣自动管理，不可手动绑定，随检索一起索引） |
| 默认导出 | `<数据目录>\exports\{workflows,clean,recipes}` |

### 命令行与环境变量

| 名称 | 说明 |
| --- | --- |
| `--data-dir <DIR>` / `HUIXIA_DATA_DIR` | 指定数据根目录（数据库、缓存、日志、默认回收站与导出目录都放在该目录下） |
| `HUIXIA_RECYCLE_DIR` | 指定回收站目录（建议位于所有绑定扫描目录之外） |
| `HUIXIA_IIB_DB` | 可选：首次启动时从旧 IIB `iib.db` 只读导入元数据（仅迁移用途） |
| `--headless` | 无界面启动数据库、扫描与本地 HTTP 服务，供自动化测试/CI 使用（需配合独立数据目录） |
| `HUIXIA_DEBUG_PORT` | UI 回归脚本读取，默认 `9333`（仅测试时配合 WebView2 远程调试端口使用） |

> 回收站与环境变量覆盖均只影响新启动的进程；已有数据库中的绑定目录、评分、标签、相册不会因更换数据目录而自动搬家。

## 从源码构建与测试

环境要求：Windows 10/11 x64、.NET 8 SDK、Python 3.10+（测试用 Pillow）、Node.js 22+（仅 UI 回归需要）、WebView2 Runtime。

```powershell
# 编译单文件 EXE 到 native\publish\绘匣.exe
./scripts/build.ps1

# 自包含回归：临时目录生成 220 张合成 PNG 与 LoRA 占位文件 → 无界面后端 7 套 → 界面 10 套 → 自动清理
python scripts/run_tests.py

# 仅后端（不启动 WebView2，CI 使用）
python scripts/run_tests.py --skip-ui
```

构建说明、测试夹具与 CI 细节见 [docs/BUILD.md](docs/BUILD.md)，架构与本地 API 安全模型见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)，完整使用说明见 [docs/USER_GUIDE.md](docs/USER_GUIDE.md)。

## 安全与边界

- **仅本机监听**：内嵌 `HttpListener` 只绑定 `127.0.0.1` 的随机空闲端口；随机端口随进程退出关闭。
- **跨站防护**：本地接口校验 `Host`、`Origin` 与 `Sec-Fetch-Site`，拒绝跨站来源；带请求体的接口要求 `application/json`，拦截浏览器 `text/plain` 简单请求。该机制用于防御恶意网页访问本机接口，**不是登录鉴权**，请勿将端口暴露到公网或局域网。
- **路径白名单**：图片读取、缩略图、元数据、移动与删除只允许操作「已绑定扫描目录」与「回收站」内的文件（细化结果目录 `<数据目录>\refined` 额外允许读取与再细化，但不能被手动绑定，也不作为移动写入目标）；工作流读取、干净导出与配方来源图同样受此限制；LoRA 文件头读取、打开目录与权重删除只允许已配置/推导出的 LoRA 目录内的 `.safetensors` 文件，删除走 Windows 系统回收站且不清理图片历史标签、统计或卡片元数据。
- **原图保护**：相册内不提供永久删除入口；`/delete_files` 只接受回收站内文件；`/move_files` 的源仅限绑定目录/回收站，目标仅限回收站或已绑定目录（恢复原位置）；不提供批量重命名/批量整理原图的接口。
- **ComfyUI 提交与进程护栏**：`POST /api/comfy/queue` 在服务端强制执行二次预检，未通过返回 `400` 且不会调用 ComfyUI `/prompt`；前端预检通过后仍需用户点击确认。服务启动/关闭是独立的显式操作：绘匣只直接结束自己启动并记录的进程；关闭端口对应的外部 Python 进程前必须二次确认，且拒绝结束非 Python 进程，不按端口盲目清理整棵进程树，也不修改 ComfyUI 配置或在任务失败时自动重启。
- **本地数据**：程序不采集遥测、不主动访问外网；只有用户配置的 ComfyUI 地址会在预检/查询状态时被访问。

发现安全问题请按 [SECURITY.md](SECURITY.md) 私下反馈，不要直接公开可利用细节。

## 目录结构

```text
native/GalleryApp/          C# WinForms + WebView2 原生应用（src/ 后端、web/ 前端、tests/ UI 回归）
native/test_*.py            后端接口回归脚本（共享 test_common.py 路径配置）
scripts/build.ps1           dotnet publish 封装
scripts/run_tests.py        自包含回归运行器（合成 PNG 夹具 + 后端/UI）
docs/                       架构、构建、用户指南与截图
licenses/                   第三方组件完整许可文本
```

## 贡献与许可

- 欢迎提交 Issue 与 Pull Request，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。
- 参与本项目即表示同意遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。
- 本项目以 [MIT License](LICENSE) 开源；第三方组件声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
- 早期版本参考过 Infinite Image Browsing（IIB）的设计思路与接口约定，当前代码与界面均为独立原生实现。

---

## English Overview

**Huixia** is a local-first Windows desktop workbench for browsing and managing PNG assets generated by ComfyUI / A1111. It indexes PNG metadata into a local SQLite database and offers fuzzy search, ratings, workflow status, favorites, tags, smart/virtual albums, duplicate and variant grouping, usage statistics, side-by-side and slider comparison, workflow export, metadata-stripped clean export, a local LoRA library, prompt recipes, preflight-checked ComfyUI generation, and an img2img/upscale refinement loop with automatic result recovery. The lightbox keeps frequent actions in a fixed bottom dock and moves low-frequency file/workflow actions into contextual menus. Refinement jobs have a dedicated top-level page, drill-down results use a consistent circular back button, and recycle-bin selection exposes only restore/delete actions in a right-aligned batch dock. Local LoRA cards represent actual local weight files only; image-side multi-LoRA usage remains an image relationship and never creates combination cards. The refinement page provides a graphical job overview plus explicit local ComfyUI start/stop controls; externally started Python processes require confirmation before termination. Source images are never modified in place: deletion moves files into a configurable recycle bin with origin mapping, and permanent deletion is only available inside the recycle view with double confirmation. The embedded HTTP server binds to `127.0.0.1` on a random port and rejects cross-origin requests and out-of-scope paths. No telemetry, no cloud upload.

See [docs/BUILD.md](docs/BUILD.md) for build/test instructions, [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the architecture and security model, and [LICENSE](LICENSE) for the MIT license.