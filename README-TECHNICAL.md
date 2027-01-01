# TideTrace｜拾证

TideTrace 是一套用于海岸、河流与社区环境调查的**可追溯视觉证据档案**。志愿者在清理现场拍摄分拣后的物品，系统保留完整原图、独立编号、批次、地点、采集时间与修订历史；未来出现新的研究问题时，研究人员可以用新物品照片检索历史档案，由人工确认、排除或创建新类别，再对历史数据重新分类和统计。

项目的核心不是“自动识别垃圾”，而是**跨时间重新调查**：让当时没有被定义、没有被模型识别甚至被模型漏掉的实物证据，在实物运走之后仍能被找回、复核和重新解释。

## 当前能力

- **证据优先采集**：手机拍照、批量上传、单图九宫格与离线 IndexedDB 队列；九宫格模式自动识别采样底纸的四个定位标记，执行透视校正和 3×3 分割，提示空格、重复与异常格位。四角和四条内部切割线均可手工调整。清晰度、亮度、对比度、遮挡/偏暗与 dHash 重复提示均为启发式信号，原图永不因模型结果被丢弃。
- **持久证据档案**：同一完整原图只保存一次并可被多个格位物品共同追溯；每件物品仍有独立编号、原图坐标、派生裁切和向量任务。支持人工框选、透视校正派生图、补录、撤回、恢复和修订回退。校正和裁切只生成派生结果，不覆盖原图。
- **跨时间视觉检索**：Windows 计算端使用冻结的 DINOv2-small ONNX 生成 384 维向量，服务端做带时间、地点、批次、类别与状态过滤的精确余弦检索。系统展示候选排名、原图、时间与区域分布，并明确标注相似度不是准确率或概率。
- **人工决策闭环**：审核员可确认、排除、标记不确定，或在看完候选后记录“均不匹配”；人工确认才进入主统计，AI 候选、无法判断和未分类分开计数。
- **动态调查**：创建新类别后可直接筛选和重分类历史证据，无须重新采集；每次修改写入修订历史。
- **环境分析**：时间柱状图、区域分布、批次对比、采样面积/工作量归一化、简单异常增长提示及数据不足警告。系统不把相关性写成污染来源或因果结论。
- **协作与导出**：项目、邀请、记录员/审核员/管理员权限、SSE 准实时更新、可追溯 CSV 与规范 PDF 报告。
- **离线与恢复**：PWA 缓存应用壳，断网时照片进入本机队列；重新联网后按 `clientId` 和原图 SHA-256 幂等同步。单张逐件原图仍按 SHA-256 去重；九宫格则按“原图 + 格位”建立独立物品，不会被整图哈希误删。备份包含数据库快照、图片和逐文件 SHA-256 清单。

## 当前验证状态

查看[比赛进度报告](submission/progress.md)和[验收摘要](submission/verification.md)，其中记录 Windows 运行、公开下载和最新测试的实际范围。工程测试使用合成样本与确定性向量。现场真实样本盲测和手机真机验收仍待执行。

## 一键启动（Linux 服务器）

要求 Node.js 22.5 或更高版本；推荐 Node.js 24。项目不需要 `npm install`，服务端没有第三方 npm 依赖，使用 Node 内置 `node:sqlite`。

```bash
npm run launch
```

或分步执行：

```bash
node scripts/setup.mjs
node src/server.mjs
```

默认监听 `http://127.0.0.1:8787`。首次初始化会创建：

- `data/bootstrap.json`：管理员账号与初始密码；
- `data/worker-config.json`：Windows 计算端 Bearer token；
- `data/tidetrace.sqlite` 与图片目录。

这些文件均被 `.gitignore` 排除，脚本不会把密码或 token 打印到终端。请仅通过受信任通道查看和转交，不要截图、提交到 Git、贴入聊天或公开表单。可通过 `HOST`、`PORT` 或 `TIDETRACE_DATA_DIR` 调整监听地址、端口与数据目录。

浏览器打开服务地址后：

1. 管理员用 `data/bootstrap.json` 登录。
2. 在“协作与导出”创建调查批次和记录员/审核员邀请。
3. 在采集页建立批次、拍照或批量上传；离线时先进入本机队列。
4. 在 Windows 计算端接入模型，等待上传图片完成向量索引。
5. 在“跨时间检索”上传查询照片，由审核员复核候选。
6. 在“分析”或“报告”查看统计并点击数字回到原始证据。

## Windows 桌面应用与一键构建

第三阶段源码包含 Windows 10/11 x64 的 WebView2/WinForms 桌面宿主、离线运行时组装脚本、Inno Setup 安装定义和 GitHub Actions 配置。桌面宿主使用微软当前 LTS 的 .NET 10；桌面版的目标体验是：安装 `TideTrace-Setup-x64.exe` 后双击独立窗口运行，无需 Node.js、Python、CMD、PowerShell 或外网。关闭窗口时先停止 Worker，再通过带一次性启动密钥的本地端点优雅关闭 Node 与 SQLite，超时才回收整个进程树；调查数据保存在 `%LOCALAPPDATA%\TideTrace`，与程序目录分离。

比赛版的完整 Windows 安装器和便携包已在[官网下载站](https://zylnb666.xyz/tidetrace-download/)发布。当前公开 EXE 由 Linux `makensis` 基于已组装的 Windows x64 运行时编译，安装定义见 [TideTrace.nsi](packaging/windows/TideTrace.nsi)。以下流程用于从零组装运行时和构建传统 Windows 安装包。

构建机需要 64 位 Windows 10/11、.NET 10 SDK（构建脚本硬校验 10.x）、64 位 Python 3.12 与 Inno Setup 6.4+。双击：

```text
packaging\windows\build-windows.cmd
```

脚本会下载并校验固定版本的 Node.js、Python、VC++ 运行库、WebView2
离线运行时、带 SHA-256 的 Windows CPU wheel 闭包和 DINOv2-small ONNX，把应用、
Worker、模型和许可证一起组装到真实自包含 EXE，最终生成：

- `outputs\windows\TideTrace-Setup-x64.exe`
- `outputs\windows\TideTrace-Portable-x64.zip`
- `outputs\windows\windows-build-info.json`

安装后运行不需要构建机上的 Node.js 或 Python。模型已内置并经大小与 SHA-256 校验，断网仍可完成本机采集和检索。安装包当前没有 Authenticode 签名。完整流程、未验证边界与回滚方式见 [docs/WINDOWS_DESKTOP.md](docs/WINDOWS_DESKTOP.md)。

真实 Windows 验收机可双击 `packaging\windows\acceptance-windows.cmd`。该工具以精确哈希核对产物，自动完成静默安装、快捷方式检查、桌面启动与 Worker 连接计时、进程清理、真实图片模型推理、重装/升级数据保留、卸载数据保留和便携包启动；所有结果写入机器可读报告。完整 Windows 验收脚本尚未在干净系统完整运行，当前实测范围请见比赛验收摘要。

`windows_tool/` 仍保留面向开发的独立图形化本地计算工具：它可检查本机 Node.js/Python、准备依赖与模型、下载失败时导入本地模型、启动网站与 Worker，并执行真实图片推理验收。详细说明见 [windows_tool/README.md](windows_tool/README.md)。

## 部署

仓库提供但**不会自动启用** systemd、环境变量和 Nginx HTTPS 示例：

- [deploy/tidetrace.service](deploy/tidetrace.service)
- [deploy/tidetrace.env.example](deploy/tidetrace.env.example)
- [deploy/nginx-tidetrace.conf](deploy/nginx-tidetrace.conf)
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

`/api/worker/events` 与 `/api/projects/:id/events` 使用 SSE 长连接。反向代理必须关闭代理缓冲并延长读超时，否则 Windows Worker 与网页会表现为“已连接但不更新/任务不派发”。生产环境必须使用 HTTPS；通过代理时需传递 `X-Forwarded-Proto`，服务端会据此为会话 Cookie 添加 `Secure`。

## 备份与恢复

```bash
node scripts/backup.mjs --data-dir ./data --output ./backups
node scripts/restore.mjs --backup ./backups/tidetrace-backup-YYYY... --target ./data-restored
```

备份会创建一致性 SQLite 快照、复制 `uploads/` 与 `queries/`，并生成逐文件大小与 SHA-256 的 `manifest.json`。恢复目标必须不存在或为空，恢复时会先验证全部文件。详见 [docs/BACKUP_RECOVERY.md](docs/BACKUP_RECOVERY.md)。

## 自动化测试与盲测计分

```bash
npm test
npm run test:browser -- --report outputs/browser-report.json --evidence-dir outputs/browser-evidence
node scripts/blind-test-score.mjs path/to/blind-result.json --output scored.json --strict
```

`npm test` 当前覆盖：邀请注册与角色权限、原图校验与重复上传幂等、同一九宫格原图建立九件独立档案、手工边界与格位坐标、Worker SSE 任务与结果幂等、真实模型推理证据门控、本地优雅关闭鉴权与独立进程退出、检索反馈与空题、历史重分类、撤回恢复、修订回退、CSV/PDF、备份校验与恢复、盲测计分门控及 Windows 构建源门控。`npm run test:browser` 需要本机已有 Chromium/Chrome；它不自动联网安装浏览器或 npm 包。当前实跑结果为 24 步通过、6 个移动路由无横向溢出、24 项等效桌面视口/DPR 检查通过，页面控制台异常、未处理异常和 API 5xx 均为 0，并在每次运行后更新证据目录的 SHA-256 清单；这里的 DPR 模拟不能替代 Windows 125%/150% 真机验收。

计分器的 `PASS` 只可能在 `sampleSource=real_physical_items`、90 件/10 批次、七类条件覆盖、至少一条有答案题和空题、空题完整人工复核、Top-20 总召回至少 80%、空题零误确认、效率提升至少 30%、错误数不增加、重复上传和人工补录检查均满足时出现。工程样例即使结构完整也会得到 `NOT ACCEPTED`。

## 文档导航

- [产品与技术架构](ARCHITECTURE.md) · [架构图](docs/architecture.svg)
- [调研与核心假设](docs/RESEARCH.md) · [竞品与组织流程分析](docs/COMPETITOR_ANALYSIS.md)
- [开源依赖与许可证](docs/OPEN_SOURCE_LICENSES.md)
- [需求访谈提纲](docs/REQUIREMENTS_INTERVIEW.md)
- [盲测协议](docs/BLIND_TEST_PROTOCOL.md)
- [90 秒路演稿](docs/PITCH_90S.md) · [3 分钟现场演示脚本](docs/DEMO_3MIN.md)
- [AI 使用与数据来源](docs/AI_USAGE_AND_DATA_SOURCES.md)
- [备份恢复](docs/BACKUP_RECOVERY.md) · [资源消耗报告](docs/RESOURCE_REPORT.md)
- [第二阶段验收清单](docs/STAGE2_ACCEPTANCE.md)
- [第三阶段验收矩阵](docs/STAGE3_ACCEPTANCE.md)
- [Windows 桌面构建、安装与回滚](docs/WINDOWS_DESKTOP.md)
- [第三阶段交付清单](docs/STAGE3_DELIVERY.md)
- [部署说明](docs/DEPLOYMENT.md)

## 已知限制

- 通用视觉嵌入不是零样本分类器。“新类别检索”是先用通用特征找回相似历史证据，再由人定义与确认类别。
- 冻结图像向量会混淆同形异色、同色异形、透明/反光、严重遮挡和同品牌微小差异；这些必须在真实盲测中按条件统计。
- 空题也会返回最近邻，因此系统不会自动宣称“无匹配”，必须由审核员查看候选后明确记录“均不匹配”。
- 清晰度、亮度、dHash 和遮挡提示都是启发式质量信号，不是识别结论。
- 调查面积、时长和采样方法不一致时，原始件数不能直接解释为污染升降或来源；数据不足时系统只提示，不补造结论。
- 规范 PDF 使用内置 Helvetica，为保证无外部字体依赖，中文类别名在 PDF 中以类别 ID 表示；CSV 与网页打印视图保留中文。

## 许可证

项目代码采用 [MIT License](LICENSE)。第三方模型、Python 包、可选工具和数据集的权利边界见 [docs/OPEN_SOURCE_LICENSES.md](docs/OPEN_SOURCE_LICENSES.md)。Git 仓库不提交模型权重、调查数据或真实原图；Windows 构建脚本会把固定来源、校验哈希和上游许可证文本收集到安装/便携产物中。
