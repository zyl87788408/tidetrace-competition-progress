# TideTrace Windows 桌面应用构建、安装与回滚

版本基线：`0.3.0`  
目标平台：Windows 10/11 x64  
当前 Linux 服务器验证状态：桌面源码、安装定义、配置和脚本已静态检查；**未在 Windows 上编译、安装或运行**。

## 1. 交付边界

本仓库提供完整的 Windows 桌面构建源，不在 Linux 服务器生成伪 EXE。当前交付中不存在已编译的 `TideTrace-Setup-x64.exe` 或 `TideTrace-Portable-x64.zip`；它们只能由 Windows 10/11 x64 构建机生成。

- 一键构建入口：`packaging\windows\build-windows.cmd`
- 真机验收入口：`packaging\windows\acceptance-windows.cmd`
- 构建逻辑：`packaging/windows/build.ps1`
- 安装器定义：`packaging/windows/TideTrace.iss`
- 桌面宿主：`desktop/TideTrace.Desktop/`
- 自动构建：`.github/workflows/windows-build.yml`
- 固定版本、URL、大小和 SHA-256：`packaging/windows/versions.json`

不得把源码压缩包改名为 `.exe`，也不得把 Linux Chromium 测试称为 Windows 真机验收。

## 2. 桌面架构

| 层 | 实现 | 职责 |
| --- | --- | --- |
| 独立窗口 | .NET 10 WinForms + WebView2 | 无终端窗口的桌面容器、高 DPI、单实例、窗口记忆、错误面板 |
| Web 应用 | 打包的 `src/` 与 `public/` | 保持现有 Node.js 后端、PWA 和全部调查功能，不重写业务层 |
| 本机服务 | 随包 Node.js 24.24.0 | 只监听 `127.0.0.1` 随机空闲端口；会话通过一次性 launch key 建立 |
| 视觉 Worker | 随包 Python 3.12.10 + ONNX Runtime CPU | 使用内置 DINOv2-small ONNX 生成冻结图像特征 |
| C++ 运行库 | 随包 Microsoft VC++ 2015-2022 x64 Redistributable 14.44.35211.0 | ONNX Runtime 原生扩展的 `MSVCP140` 与 `VCRUNTIME140` 依赖；缺少时调用官方安装器 |
| 模型 | `dinov2-small.onnx` | 88,513,997 字节；在交给 ONNX Runtime 解析前校验固定大小与 SHA-256 |
| 浏览器运行时 | Microsoft Edge WebView2 | 优先复用系统 Runtime；缺失时使用随包官方离线安装器 |

桌面宿主每次启动时执行以下步骤：校验程序文件与模型；验证 WebView2 可用；初始化本机数据目录；启动 Node 服务和 Python Worker；等待健康检查；建立本机会话并进入 WebView。关闭主窗口时先终止 Worker，再用本次启动密钥调用仅回环可用的本地关闭端点，让 Node 完成 SQLite 关闭并以退出码 0 退出；5 秒兜底后才会强制回收进程树。真机验收脚本只接受本次关闭新追加的 `server_shutdown_graceful` 日志，不能用旧日志通过。

其他桌面行为：

- `Local\TideTrace.Desktop.Instance` 互斥量保证单实例，第二次启动会激活已有窗口。
- 窗口默认 `1440×900`，保存位置、大小和最大化状态，并裁剪到当前显示器工作区。
- 最小逻辑尺寸 `680×420`，适配 1366×768 高缩放屏幕。
- 后台服务异常退出时最多自动恢复三次；连续失败后停止重试并显示可诊断错误面板。
- WebView 只允许导航到本次本机服务的 loopback 端口，阻止新窗口。
- 日志不写入管理员密码或 Worker token。

## 3. 构建机要求

在 Windows 10/11 x64 上准备：

1. .NET 10 SDK（当前 LTS 支持至 2028-11-14；构建脚本拒绝其他 SDK 主版本）；
2. 64 位 Python 3.12，并可在 `PATH` 中找到；
3. Inno Setup 6.4 或更高版本；CI 固定使用 `versions.json` 中记录的
   `ciPinnedVersion`（该版本尚未在本项目 Windows 构建机实测）；
4. 网络连接，用于下载并校验固定输入；
5. 建议至少预留 3 GiB 可用磁盘空间。

这些是**构建机要求**。最终安装后的用户电脑不需要 Node.js、Python、.NET SDK、Inno Setup 或命令行。

## 4. 生成安装包与便携包

双击：

```text
packaging\windows\build-windows.cmd
```

或在 PowerShell 中执行：

```powershell
.\packaging\windows\build.ps1
```

脚本会：

1. 检查 Windows x64、.NET 10 SDK、Python 3.12 和 Inno Setup，并核对桌面项目目标框架；
2. 下载并校验 Node.js、嵌入版 Python、VC++ 运行库、WebView2 离线安装器、模型和带 SHA-256 的 Python wheel；
3. 在隔离 staging 中安装 CPU 推理依赖并收集各包许可证；
4. 发布自包含 win-x64 的 `TideTrace.exe`；
5. 将同一份运行时载荷封装为便携 ZIP 和 Inno Setup 安装器；
6. 强制收集每个随包组件的许可证/声明文件，缺失时停止构建；
7. 写出实际字节数、SHA-256、实际 .NET SDK 版本，并在安装包与便携包都成功后才发布清单。

产物位于：

```text
outputs\windows\TideTrace-Setup-x64.exe
outputs\windows\TideTrace-Portable-x64.zip
outputs\windows\windows-build-info.json
```

也可以手动触发 GitHub Actions 的 `Build Windows desktop release` 工作流。CI 会先执行 `npm test` 与 Chromium 浏览器测试，再构建并上传 Windows 产物。当前构建脚本不执行真实安装在虚拟机中的安装/卸载/升级验收，这些仍必须在 Windows 真机完成。

工作流中的第三方 Actions 固定到已核对的官方发布提交，避免可变主版本标签；checkout 不把仓库凭据持久化到构建工作区。本地构建脚本在读取 .NET SDK 版本前关闭首次运行提示、遥测与本地化输出，并容错解析 Inno Setup 的文件版本，避免全新构建机上的提示文本或版本后缀让构建误判。

`.NET 8` 已于 2026-11-10 停止支持；本项目依据微软官方生命周期策略改用 .NET 10 LTS，而不是继续打包已停止维护的运行时。构建清单记录实际使用的 `dotnetSdk` 与 `dotnetTargetFramework`。

## 5. 安装、升级与卸载

安装器需要 Windows 管理员授权，默认安装到：

```text
%ProgramFiles%\TideTrace
```

它创建开始菜单和可选的桌面快捷方式，不修改系统级服务，并在缺少 Microsoft
Visual C++ 2015-2022 x64 Runtime 或 WebView2 Runtime 时调用随包官方安装器。
安装完成时启动独立桌面窗口。

用户数据固定放在：

```text
%LOCALAPPDATA%\TideTrace\data
%LOCALAPPDATA%\TideTrace\logs
%LOCALAPPDATA%\TideTrace\webview2
%LOCALAPPDATA%\TideTrace\window-state.json
```

升级只替换程序目录，不覆盖上述用户目录。卸载默认保留 `%LOCALAPPDATA%\TideTrace`，其中可能包含未同步调查、原始证据、数据库与修订历史；用户必须明确选择是否另行备份或删除。

程序运行不需要联网。若系统缺少 WebView2，安装器和宿主使用随包离线安装器；DINOv2 模型已内置。安装包当前未做 Authenticode 代码签名，Windows SmartScreen 可能显示“未知发布者”。

## 6. 许可证收集

构建脚本把以下文本放入程序目录的 `runtime\licenses\`：

- TideTrace MIT；
- Node.js；
- Python；
- ONNX Runtime、NumPy、Pillow、Requests、传递 Python wheel；
- DINOv2 Apache-2.0；
- .NET Runtime；
- 固定版本 WebView2 SDK 包内可取得的许可文件。

WebView2 Runtime 由 Microsoft 官方安装器安装，不由 TideTrace 解包或修改。Inno Setup 只用于构建，不随应用运行。完整说明见 [OPEN_SOURCE_LICENSES.md](OPEN_SOURCE_LICENSES.md) 与 `packaging/windows/THIRD_PARTY_NOTICES.txt`。

## 7. 必须补做的 Windows 真机验收

当前状态均为**未验证**，不能标为通过：

- Windows 10/11 x64 全新安装；
- 未预装 Node.js/Python 的启动；
- 中文用户名及含空格路径；
- 断网首次启动、真实 DINOv2 推理、单图与九宫格向量；
- 单实例、窗口记忆、关闭进程清理、异常恢复；
- 正常卸载、升级保留数据；
- 1366×768、1920×1080、2K 与 125%/150% 系统缩放；
- 实际安装包体积、启动耗时、峰值内存与推理耗时；
- Authenticode 签名与 SmartScreen 行为。

仓库提供 `packaging\windows\acceptance-windows.cmd` 作为统一真机验收入口。它会在
Windows 上请求管理员授权并保留含空格路径，核对 `windows-build-info.json` 中的大小与 SHA-256。
缺少清单、清单未列出待执行产物、哈希或字节数不一致时，它会在安装前停止。
随后在干净的 Windows VM 上自动执行：

1. 静默安装、程序文件及桌面/开始菜单快捷方式检查；
2. 启动安装版，确认随机回环端口、Node 服务、已连接 Worker，验证第二次启动会激活且不替换已有单实例，恢复并保存预设窗口尺寸，并记录启动到 Worker 就绪耗时与进程内存；
3. 关闭窗口，确认应用、Node 和 Python 子进程全部退出；
4. 传入 `-ImagePath` 时，用安装包内固定模型和 ONNX Runtime 对真实图片执行推理；
5. 重装或从 `-PreviousInstaller` 与 `-PreviousSha256` 提供的可追溯上一版升级，确认独立用户数据标记不丢失；
6. 静默卸载并确认程序移除但 `%LOCALAPPDATA%\TideTrace` 中的用户数据仍保留；
7. 解压并启动便携包，重复健康、关闭清理检查；
8. 记录操作系统版本、架构、用户名/路径特征、主屏分辨率、实际缩放、验收工具自身 SHA-256、步骤、耗时、内存、哈希和未测试项，写入 `outputs\windows-acceptance\windows-acceptance-report.json`。

示例：

```powershell
.\packaging\windows\acceptance-windows.cmd `
  -ImagePath "C:\Acceptance\real-packaging-photo.jpg" `
  -ExpectedScalePercent 125 `
  -RequireOffline
```

`-RequireOffline` 只有在所有物理网卡均断开时才会记为通过；`-ExpectedScalePercent`
只接受 `125` 或 `150`，并与当前 Windows 桌面缩放核对。发现 PATH 中存在外部 Node.js
或 Python 时不会冒充“无 Node/Python 环境”验证；英文 Windows 用户也不会冒充中文用户
验证。缺少真实图片、清单、DPI 声明、干净运行环境或联网条件时，对应项保持
`not_tested`/`incomplete`，工具以非零状态结束。该工具已写入源码但当前仍**未在
Windows 真机执行**，不能把脚本存在当作真机验收通过。

建议至少在 Windows 10 和 Windows 11 各准备一台干净虚拟机或实体机，记录构建信息文件中的 SHA-256，并保存截图、任务管理器/性能计数、安装日志和真实模型推理 JSON。

## 8. 备份与回滚

升级前先关闭 TideTrace，并复制整个用户目录到其他磁盘：

```powershell
$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
Copy-Item "$env:LOCALAPPDATA\TideTrace" "D:\TideTrace-backup-$stamp" -Recurse
```

回滚步骤：

1. 关闭桌面应用，确认没有 TideTrace、Node 或 Worker 进程；
2. 保留当前 `%LOCALAPPDATA%\TideTrace`，不要直接覆盖；
3. 卸载当前版本并安装上一份可信版本；
4. 若旧版本不能读取新 schema，不要把旧程序强行指向新数据库；改用升级前备份，并用与备份对应的程序版本启动；
5. 记录故障原因与版本号，再决定修复后重新升级。

Stage 3 的 Git 恢复点为分支 `stage3-baseline-e6e53c6` 和提交 `e6e53c6`。源码回滚不会自动回滚已经迁移的用户数据库。
