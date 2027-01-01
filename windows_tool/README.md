# TideTrace Windows 本地视觉计算端

这个工具在 Windows 电脑上运行冻结的 **DINOv2-small ONNX** 模型，为 TideTrace 创建 384 维图像向量。图形启动器同时管理本地网站、隔离 Python 环境、模型校验、视觉 Worker、浏览器启动和错误诊断；图片仍由网站按任务短时提供，不调用付费 API，也不需要 GPU 或 PyTorch。

## 运行环境

- Windows 10/11，64 位
- Python 3.10–3.12（推荐从 python.org 安装并勾选 `Add python.exe to PATH`）
- Node.js 22.5+；推荐当前 24 LTS
- 约 650 MiB 空闲磁盘（隔离环境、依赖与 88.5 MB 模型）
- 建议 8 GB 内存；CPU 推理即可
- 首次准备依赖和在线下载模型时需要访问 PyPI 与 Hugging Face

服务器只负责存储、同步、精确余弦检索与报告，不运行模型。部署时不要把虚拟环境或模型传到 2 核 4 GB 的云服务器。

## 一键本地版本【优先】

先解压完整的 `tidetrace-windows-local-0.2.0.zip`，再双击：

```text
windows_tool\TideTrace.cmd
```

启动器不会要求日常使用者打开终端。它会：

1. 检查 Node.js 22.5+、Python 3.10–3.12、磁盘空间和可用端口；
2. 在包内 `local-data/` 初始化独立数据库、管理员与本机 Worker 凭据，不修改其他 TideTrace 数据；
3. 在 `windows_tool/.venv/` 创建隔离环境，安装 `requirements.txt` 中的 CPU 推理依赖；
4. 下载固定 revision 的模型并核对精确大小与 SHA-256；
5. 启动本地网站和 Worker，确认 `/api/health` 中的连接状态；
6. 通过仅监听回环地址的一次性本地启动密钥打开浏览器并建立本机会话；
7. 在图形界面持续显示网站、Worker、端口、模型和错误诊断，不显示令牌或密码。

后续每天再次双击即可复用本地数据、依赖与已校验模型。关闭窗口会停止本地网站与 Worker，但不会删除 `local-data/`。

如果模型下载失败，不需要重装：在另一网络下载完全相同的 `dinov2-small.onnx`，回到启动器点击“导入本地模型”。导入前后都会校验大小和 SHA-256，错误文件不会被接受。

图形界面的“真实图片验收”会要求选择一个或多个真实 JPG/PNG/WebP/BMP/TIFF 文件，并调用 `acceptance.py` 在进程内运行固定 ONNX 模型。工具不接受人工构造向量，输出同时记录模型/运行时、图片 SHA-256、大小、实际推理耗时、384 维输出范数、有限性检查和成对余弦相似度。余弦只用于排序，不能写成识别准确率。

## 连接已有服务器的手动方式

1. 在服务器仓库执行 `node scripts/setup.mjs`（或 `node scripts/worker-token.mjs`），私有文件 `data/worker-config.json` 会包含 worker token。该文件已被 `.gitignore` 排除。
2. 通过受信任渠道将 `data/worker-config.json` 复制为 `windows_tool/worker-config.json`。
3. 将文件中的 `serverUrl` 改为浏览器实际访问的 HTTPS 地址，例如 `https://tidetrace.example.org`；不要保留 `127.0.0.1`，除非本地测试。不要通过聊天、邮件正文或 Git 传递这个文件。
4. 双击或在 PowerShell 中运行：

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\start.ps1
```

首次运行时，`start.ps1` 会：

- 在 `windows_tool/.venv` 创建隔离 Python 环境；
- 安装 `onnxruntime`、`numpy`、`Pillow`、`requests`；
- 从固定 Hugging Face commit 下载 `onnx/model.onnx`；
- 校验精确大小 88,513,997 字节与 SHA-256 `6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18`；
- 启动 SSE 工作者。

模型只下载一次。以后启动不会重复下载或安装依赖。连接云端服务器时不要使用图形启动器生成的 `local-data` 配置；应使用这里的私有 `worker-config.json`。

## 连通性与模型 I/O 自检

```powershell
.\start.ps1 -Check
```

该命令连接 `/api/health`，核对服务器 `activeModel`，加载模型，并打印真实输入/输出张量名称和维度。它还会用全零测试张量检查图能否运行；这一步仅验证工程 I/O，**不是视觉准确率测试，也不能作为盲测结果**。需要验证真实图片时使用启动器“真实图片验收”或：

```powershell
.\.venv\Scripts\python.exe .\acceptance.py --images C:\path\to\photo.jpg --output .\real-inference.json
```

## 日常启动

```powershell
.\start.ps1
```

或使用指定 CPU 线程数：

```powershell
.\start.ps1 -Threads 4
```

工作者断线后会以 2–30 秒退避重连。服务器通过 SSE 心跳维持连接；客户端不做高频轮询。服务器任务租约 5 分钟，工作者异常退出后未完成任务会重新入队。结果接口支持幂等重传。

## 安全与排错

- `worker-config.json` 含 Bearer token。不要截图、提交到 Git 或粘贴到公开表单。
- 收到 401/403 时会立即停止，避免无效重试。此时在服务器执行 `node scripts/worker-token.mjs --rotate`，重新复制配置。
- 若提示 `model_mismatch`，检查服务器环境变量 `TIDETRACE_MODEL` 与配置里的 `model` 是否一致。
- 若浏览器“协作与导出”页显示未连接，先确认 Windows 机器能打开服务器 `/api/health`，且防火墙允许出站 HTTPS。
- 模型来源、固定 revision 与哈希见 `model-manifest.json`。许可证和上游归属见仓库 `docs/OPEN_SOURCE_LICENSES.md`。
- 当前仓库开发环境运行在磁盘仅余约 246 MiB 的 Linux 服务器上，因此**没有在服务器下载或执行该模型**。PowerShell 启动器已做静态审阅，但当前没有 Windows 真机，不能声称首次安装、GUI 点击、模型执行、实际单图耗时或内存峰值已通过。打开 Windows 电脑后应先使用“真实图片验收”，再按 `docs/STAGE2_ACCEPTANCE.md` 记录结果。
