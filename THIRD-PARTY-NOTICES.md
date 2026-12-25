# 第三方组件与许可声明（Third-Party Notices）

绘匣（Huixia）以 MIT 许可证发布，见根目录 [LICENSE](LICENSE)。发布的可执行文件及源码构建产物包含下列第三方组件，其版权与许可声明随仓库保留在 `licenses/` 目录。发布二进制时请一并附带本文件与 `licenses/` 目录。

| 组件 | 版本 | 许可 | 版权 / 项目 |
| --- | --- | --- | --- |
| Microsoft.Web.WebView2 SDK | 1.0.4402.50 | Microsoft WebView2 许可（BSD-3 风格）及第三方声明 | © Microsoft Corporation |
| Microsoft.Data.Sqlite / Microsoft.Data.Sqlite.Core | 8.0.34 | MIT | © Microsoft Corporation |
| SQLitePCLRaw.bundle_e_sqlite3 / core / lib.e_sqlite3 / provider.e_sqlite3 | 2.1.13 | Apache-2.0 | Copyright 2014-2024 SourceGear, LLC |
| .NET 8 Runtime | 8.0.x | MIT | © .NET Foundation and Contributors |
| SQLite（e_sqlite3 内置） | 3.x | Public Domain | SQLite Consortium |

## 完整许可文本位置

- WebView2 SDK：`licenses/WebView2-LICENSE.txt`、`licenses/WebView2-NOTICE.txt`
- Apache License 2.0（SQLitePCLRaw）：`licenses/Apache-2.0.txt`
- .NET Runtime：`licenses/dotnet-runtime-LICENSE.txt`

### Microsoft.Data.Sqlite（MIT）

```text
Copyright © Microsoft Corporation. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 图标与界面素材

`native/GalleryApp/app.ico` 与 `native/GalleryApp/web/icon.png` 是项目于 2026-12-25 重新绘制的原创图标（深墨底色上的叠放照片卡片、落日山景与星芒），不包含任何第三方素材，随项目以 MIT 许可发布。

## 致谢

- 早期版本参考过 Infinite Image Browsing（IIB）的设计思路与接口约定；本项目当前为独立 Windows 原生实现，前端与后端均已重写并独立维护。