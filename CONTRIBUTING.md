# 参与贡献

感谢你愿意改进绘匣！提交 Issue 或 Pull Request 前请先阅读本说明。

## 开发环境

- Windows 10/11 x64
- .NET 8 SDK
- Python 3.10+ 与 Pillow（自动化测试）
- Node.js 22+（UI 回归）
- WebView2 Runtime

## 本地构建与测试

```powershell
./scripts/build.ps1                 # 构建 native\publish\绘匣.exe
python scripts/run_tests.py         # 完整自包含回归（后端 7 套 + UI 10 套）
python scripts/run_tests.py --skip-ui
```

提交前请至少保证：

1. `scripts/build.ps1` 构建成功；
2. `python scripts/run_tests.py --skip-ui` 通过；
3. 涉及界面的改动，在可交互桌面上跑通完整 `python scripts/run_tests.py`；
4. 修改 ComfyUI 相关逻辑时，手动验证预检失败禁止提交且不会向 ComfyUI 发送任务（本机 ComfyUI 在线时可参考 `native/test_comfy_api.py`）。

## 代码约定

- **C#**：保持 `src/` 下单个文件聚焦、可读；新增 SQL 必须参数化，`LIKE` 统一 `ESCAPE '|'` 配合 `EscapeLike`；所有涉及文件的接口必须经过 `PathSafety` 校验，只允许绑定目录、回收站或明确配置的 LoRA 目录。
- **前端**：使用 `dom.js` 的 `h()` 与 `textContent`，禁止把未转义数据拼进 `innerHTML`；新增 `.js/.css` 必须同步加入 `GalleryApp.csproj` 的 `EmbeddedResource`。
- **禁止硬编码本机路径**：数据目录、回收站、导出目录通过 `AppPaths` 解析；测试通过 `HUIXIA_DATA_DIR` / `HUIXIA_RECYCLE_DIR` 使用隔离目录。
- **保留红线**：相册内删除只进应用回收站；永久删除只在回收站视图且二次确认；`/delete_files` 只接受回收站内文件；不新增批量重命名/整理原图接口；LoRA 删除仅限 LoRA 目录内 `.safetensors`，必须两步协议（预检清单→用户确认）后进入 Windows 系统回收站，只删权重本身，不删除任何已生成图片、缩略图、历史标签、统计或卡片元数据；`/api/comfy/queue` 必须先经过服务端二次预检，不自动提交出图。
- **安全**：不要放宽 `LocalServer` 的 Host / Origin / Sec-Fetch-Site / Content-Type 校验；新增文件读写接口必须声明并校验路径范围。
- **测试**：新增功能请补充对应后端或 UI 回归；测试必须自包含、清理自己创建的临时文件/状态，不依赖个人图库或本机私有机路径。
- **版本与文档**：版本号唯一来源是根目录 `VERSION`；用户可见行为变化同步更新 `CHANGELOG.md` 与相关文档（README / docs）。

## 提交与 Pull Request

- 推荐使用 Conventional Commits 风格，例如 `fix(api): ...`、`feat(ui): ...`、`docs: ...`、`test: ...`。
- 一个 PR 尽量聚焦一个主题；说明改动原因、验证方式与可能的影响范围。
- 不要在 Issue、PR、日志或截图中暴露个人路径、密钥、Token、私有图片或 ComfyUI 模型清单等隐私信息。
- 提交贡献即表示你同意以项目的 MIT 许可证发布你的贡献。

## 报告问题

- 功能缺陷 / 使用问题：使用 Issue 模板提交，附上版本号、复现步骤、预期结果与实际结果；日志请先删除本机路径等隐私信息。
- 安全问题：请不要公开提交 Issue，按 [SECURITY.md](SECURITY.md) 私下反馈。
- 参与讨论请遵守 [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)。