# 构建、测试与发布

## 环境要求

- Windows 10/11 x64（源码构建与运行）
- [.NET 8 SDK](https://dotnet.microsoft.com/download/dotnet/8.0)（`dotnet` 在 PATH 中，或设置 `DOTNET_ROOT`）
- Python 3.10+ 与 Pillow（运行自动化测试；`pip install pillow`）
- Node.js 22+（仅 UI 回归需要；脚本使用 Node 原生 WebSocket）
- Microsoft Edge WebView2 Runtime（运行界面与 UI 回归需要）

## 构建

```powershell
# 发布自包含单文件 EXE 到 native\publish\绘匣.exe
./scripts/build.ps1

# 可选参数
./scripts/build.ps1 -Output "D:\build\huixia"
./scripts/build.ps1 -NoRestore
```

手动执行等价命令：

```powershell
dotnet publish native/GalleryApp/GalleryApp.csproj `
  -c Release -r win-x64 --self-contained true -o native/publish
```

- 版本号唯一来源为仓库根目录 `VERSION`（`x.y.z`），`GalleryApp.csproj` 在构建时读取并注入程序集/文件/信息版本；不要手动修改 csproj 中的版本号。
- 升级规则：架构/不兼容/数据迁移级改动 → `X.0.0`；新增功能或明显体验升级 → `X.Y.0`；修复/性能/文案小改 → `X.Y.Z`。
- 每次发版同步更新 `CHANGELOG.md`，并打标签 `vX.Y.Z`。
- 修改前端 `.js` 后可先做语法检查：

```powershell
node --input-type=module --check web/js/app.js
```

（`web/` 位于 `native/GalleryApp/web/`。）

## 自包含回归测试

```powershell
# 完整回归：后端 5 套 + UI 9 套（推荐）
python scripts/run_tests.py

# CI 模式：只跑无界面后端 5 套
python scripts/run_tests.py --skip-ui

# 指定可执行文件、保留临时夹具用于排查
python scripts/run_tests.py --exe native/publish/绘匣.exe --keep
```

运行器会在系统临时目录生成隔离测试环境：

1. 用 Pillow 合成 **220 张 PNG**（其中 2 个 LoRA 各 110 张；含 ComfyUI `prompt`/`workflow` 文本块与子目录 `CommonStyle`、`set_b`），并在推导的 `models\loras` 目录生成两个不加载的 `.safetensors` 占位文件。
2. 以 `HUIXIA_DATA_DIR`、`HUIXIA_RECYCLE_DIR` 指向临时目录，启动 `绘匣.exe --headless`，绑定测试图片目录，确认索引总数为 220。
3. 依次运行后端回归：
   - `native/test_native_api.py`：基础接口、回收站进出与映射、批量 60 张移入/永久删除；
   - `native/test_library_api.py`：分页、标签/关键词语法、评分/状态/备注/自定义标签、虚拟相册、外部改名重连、回收站删除；
   - `native/test_workflow_api.py`：工作流详情/导出、干净导出像素一致性（IDAT 不变、元数据块清零）、非法路径与超限拦截；
   - `native/test_p0_p1.py`：版本号一致、跨站 Origin `403`、`text/plain` 请求 `415`、越界删除/移动/枚举拦截、回收站映射清理、偏好持久化、每日备份完整性、孤儿指纹清理；
   - `native/test_refine_api.py`：细化闭环接口，脚本内置回环地址 Mock ComfyUI（随机端口，离线可用），不触碰真实 ComfyUI / GPU。覆盖 options 默认值、img2img/upscale 模板构图与预检、服务端二次预检拒绝、后台跟踪 queued→running→success、`/view` 下载回收与本地认领、三代血缘、失败摘要、排队取消、运行中中断、原参数重试、消失任务标记中断、离线保持状态、细化结果目录保护与测试后清理；
   - `native/test_organize_api.py`：目录监听、重复/变体分组、细化预设、智能相册、只读队列、模型健康检查、统计口径、批量细化护栏与配方导入导出；
   - `native/test_lora_api.py`：LoRA 列表完整路径、删除前预检清单与范围字段、目录穿越/扩展名/目录/缺失文件拦截，确认后进入 Windows 系统回收站，并校验图片索引、标签、`lora_meta` 与代表图片均未变化、历史卡片仍保留；测试按唯一文件名清理系统回收站中的探针文件。
4. 关闭无界面实例，以同一临时数据目录启动界面实例，并设置 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<HUIXIA_DEBUG_PORT>`；依次运行 10 套 UI 脚本：
   - `ui_smoke.mjs`（模块加载、首屏 100–200 张分页、批量全选、灯箱）
   - `ui_shell_test.mjs`（标签芯片、列表视图、目录树、评分/状态/快捷键、收藏往返、专注模式、设置弹窗）
   - `ui_recipe_test.mjs`（配方保存、标签切换、片段插入/新建/删除、最终配方数归零）
   - `ui_compare_test.mjs`（节点详情、工作流导出、干净导出校验、同管线筛选、管线分组、双图对比差异表）
   - `ui_comfy_test.mjs`（ComfyUI 预检面板与设置连接测试；ComfyUI 离线时验证的是「预检失败并锁死提交」，不会提交任务）
   - `ui_refine_test.mjs`（侧栏「细化任务」一级页面、灯箱「细化 / 放大」弹窗结构与离线态提示、右键菜单「ComfyUI 细化…」入口、灯箱血缘占位；不提交任何任务）
   - `ui_organize_test.mjs`（智能相册、重复整理、配方变量、模型健康检查、LoRA 多选/右键删除确认、只读队列与批量细化入口）
   - `ui_persistence_test.mjs`（加载更多后等待 16.5 秒自动同步不截断、主题往返持久化）
5. 结束进程并删除临时目录（`--keep` 可保留）。

> UI 回归需要桌面会话且有可见窗口（WebView2 截图依赖页面未被标记为隐藏；脚本已开启 `Emulation.setFocusEmulationEnabled`）。在无桌面会话的 CI 中请使用 `--skip-ui`。

### 可选：ComfyUI 在线回归

`native/test_comfy_api.py` 用于已启动 ComfyUI 的机器，验证在线预检、非法模型拦截、服务端二次预检拒绝与「零任务提交」。ComfyUI 离线时脚本会打印 `[SKIP]` 并以 0 退出。它需要真实 ComfyUI 与真实图库样本，不在合成夹具流程中运行；可先以隔离或现有实例启动应用，再直接执行：

```powershell
python native/test_comfy_api.py
```

脚本通过 `HUIXIA_DATA_DIR`（或旧布局 `runtime/data`）定位运行中实例日志与数据库。

## 数据目录与隔离

- 测试永远使用 `HUIXIA_DATA_DIR`/`HUIXIA_RECYCLE_DIR` 指向的临时目录，不触碰正式数据。
- 同一数据目录单实例运行；自定义数据目录使用按路径哈希区分的互斥体，因此可以在正式实例运行时并行启动测试实例。
- 测试结束会清理各自生成的图片、相册、标签、配方和系统临时截图目录。

## 持续集成

`.github/workflows/ci.yml` 在 `windows-latest` 上执行：

1. 安装 .NET 8、Python 3.11、Pillow、Node 22；
2. `dotnet publish` 构建单文件 EXE；
3. `python scripts/run_tests.py --skip-ui` 运行无界面自包含后端回归（含来源校验、路径边界、备份与回收站用例）；
4. 对前端 JS 做语法检查，并对 Python 脚本做语法编译检查。

## 常见问题

- **`dotnet` 找不到**：安装 .NET 8 SDK，或设置 `DOTNET_ROOT` 后重新运行 `scripts/build.ps1`。
- **缺少 WebView2**：安装 Microsoft Edge WebView2 Runtime；无界面后端模式不依赖 WebView2。
- **UI 测试报 `NO_PAGE_TARGET`**：确认启动时设置了 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`，且 `HUIXIA_DEBUG_PORT` 与之一致；不要与另一个占用 9333 的实例冲突。
- **ComfyUI 未启动**：预检会显示具体连接失败原因并禁用提交；ComfyUI 测试脚本会自动跳过。
- **首次启动没有图片**：这是预期行为，开源版本不内置任何本机路径；请在「设置」中添加 PNG 目录。