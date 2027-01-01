# TideTrace 第三阶段交付清单

> 2026-12-30 历史快照。下载与 Windows 验收状态见[当前进度](../submission/progress.md)。

版本：`0.3.0`  
日期：2026-12-30  

## 1. 已完成交付

### 可运行产品

- 完整源码：统一设计系统、八项信息架构、支持中英文和浅色/深色/跟随系统的 PWA；
- 本机启动：`npm run launch`，默认 `http://127.0.0.1:8787`；
- 历史检索：双图并排/滑动、缩放与平移、同步缩放、候选胶片条、复核面板、快捷键和批量操作；
- 证据与协作：原图、九宫格坐标、独立编号、修订、角色权限、离线队列、CSV/PDF 与备份恢复；
- 演示隔离配置：`TIDETRACE_MODE=demo` 强制使用独立 `demo-data/`；未预置演示样本。

### Windows 桌面与安装构建源

- 桌面宿主：`desktop/TideTrace.Desktop/`，.NET 10 LTS 自包含 WinForms + WebView2；
- Inno Setup 安装定义：`packaging/windows/TideTrace.iss`；
- 一键构建：`packaging/windows/build-windows.cmd` 与 `build.ps1`；
- 一键真机验收：`packaging/windows/acceptance-windows.cmd` 与 `acceptance.ps1`；
- 固定输入：`packaging/windows/versions.json` 与 `requirements-win.lock`；
- 第三方声明：`packaging/windows/THIRD_PARTY_NOTICES.txt`；
- CI：`.github/workflows/windows-build.yml`；
- 用户安装与回滚：`docs/WINDOWS_DESKTOP.md`。

**没有真实 Windows 产物。** 当前 Linux 机器不能编译 .NET/Inno Setup，也未安装 Wine；`TideTrace-Setup-x64.exe` 与 `TideTrace-Portable-x64.zip` 必须在 Windows 构建机运行一键工具或 CI 后产生。

Windows 构建输入已进一步审计：Inno Setup CI 版本改为当前实际可获取的 `6.7.1`；
Windows CPython 3.12 的 11 个 wheel 均固定到完整依赖闭包并带 SHA-256；
ONNX Runtime 原生扩展所需的 VC++ 2015-2022 x64 Runtime 与 ONNX Runtime 上游
MIT 许可证也改为固定、校验哈希的构建输入。桌面运行时已从 2026-11-10 停止支持的
.NET 8 迁到当前 LTS .NET 10；构建脚本硬校验 SDK 主版本与项目目标框架。只有安装包、
便携包和清单全部生成后才发布，缺少任一必收许可证、WebView2 许可或模型验签失败都会
让构建失败。Windows CI 的第三方 Actions 已固定到核对的官方发布提交，并禁止 checkout
在工作区持久化凭据；本地构建在探测 .NET 版本前关闭首次运行提示和本地化输出，避免全新
构建机上的文本污染版本解析。关闭应用时优先通过一次性密钥执行本地优雅关闭，超时才回收进程树。

### 验收与证据

- API、计分与 Windows 供应链门控测试：`tests/`，本轮 `15 pass / 0 fail / 0 skipped`（9.36 秒）；
- 浏览器测试：`tests/browser-smoke.mjs`，本轮 `24` 步通过；
- 机器可读报告：`outputs/stage3-browser-report.json`；
- 截图与视觉证据：`outputs/stage3-browser-evidence/`；
- 验收矩阵：`docs/STAGE3_ACCEPTANCE.md`；
- 资源实测：`docs/RESOURCE_REPORT.md`；
- 浏览器证据校验值：`outputs/stage3-browser-evidence/SHA256SUMS.txt`；验收脚本每次运行后自动更新，19 个证据文件本轮均校验通过。

浏览器证据包括八个主页面、深色检索、九宫格校正、390 px 移动端、三组桌面视口/DPR、官方采样底纸和工程透视九宫格。所有工程样图均明确标注，不能冒充现场样本或真实模型质量证据。

### 文档与许可证

- 最新使用说明：`README.md`；
- 开源依赖与商业使用边界：`docs/OPEN_SOURCE_LICENSES.md`；
- Windows 构建、安装、数据和回滚：`docs/WINDOWS_DESKTOP.md`；
- 第三阶段完整验收边界：`docs/STAGE3_ACCEPTANCE.md`；
- 真实资源记录：`docs/RESOURCE_REPORT.md`。

## 2. 源码与证据归档

从已提交 Git 树生成的干净源码归档位于 `outputs/tidetrace-nexus-source-0.3.0.zip`。它只包含受版本控制的源码、测试、文档和桌面构建源，不包含用户数据、秘密、模型、构建产物或 `outputs/`。

浏览器报告与截图另行归档为 `outputs/tidetrace-stage3-browser-evidence-0.3.0.zip`，避免把测试图片与报告混入源码仓库。

交付文件的 SHA-256 记录在 `outputs/STAGE3_SHA256SUMS.txt`。源码 ZIP 不能被当作安装包；Windows 产物生成后，构建脚本会另写 `outputs/windows/windows-build-info.json`，记录安装包和便携包各自的大小与哈希。

## 3. 复现与放行

Linux/Chromium：

```bash
npm test
npm run test:browser -- \
  --report outputs/stage3-browser-report.json \
  --evidence-dir outputs/stage3-browser-evidence
```

Windows 构建：

```text
packaging\windows\build-windows.cmd
```

只有当 Windows 产物实际生成并完成 `docs/STAGE3_ACCEPTANCE.md` 中的真机放行条件后，才能对外宣称“已完成 Windows 安装包验收”。本交付不包含未授权的公开发布、付费服务、代码签名、生产部署或其他项目改动。
