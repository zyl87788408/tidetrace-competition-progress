# 资源消耗与验证边界报告

测量日期：2026-12-30  
测量环境：TideTrace 第三阶段 Linux 开发服务器，不是 Windows 交付机或公益组织生产主机。

## 1. 主机实测

| 项目 | 本次实测 |
| --- | --- |
| CPU | 2 vCPU，x86_64 Linux |
| 内存总量 | 4,106,072,064 字节（约 3,916 MiB） |
| 已用内存 / 可用内存 | 约 859 MiB / 3,057 MiB |
| Swap | 2 GiB，总已用约 89 MiB |
| 根文件系统 | 20,617,822,208 字节总量；剩余 2,698,997,760 字节（约 2.51 GiB，`df` 使用率 87%） |
| Node.js | v24.22.1 |
| Python | 3.12.3 |

本次没有再安装大型依赖、下载 DINOv2 模型或在服务器训练模型。根盘虽已有约 2.51 GiB 余量，仍不适合承担 Windows SDK/Inno Setup 或大型模型实验。

## 2. 源码、测试与页面实测

| 项目 | 本次实测 | 说明 |
| --- | --- | --- |
| Git 跟踪源码与文档 | 927,439 字节，73 个文件 | 仅统计受版本控制的文件，排除本报告、`.git/`、忽略的 `work/`、`outputs/`、`data/` 与构建缓存 |
| 第三阶段浏览器证据目录 | 约 3.55 MiB，20 个文件 | 页面截图、工程样图、视觉 JSON、报告和 SHA-256 清单 |
| 服务端启动到 `/api/health` | 298 ms | 临时空数据库，本机 loopback，无 Worker 连接 |
| Node 服务空闲 RSS | 67,520 KiB（约 65.9 MiB） | 同一临时实例，无真实模型推理 |
| 数据库 | 229,376 字节（约 224 KiB） | 优雅关闭后 WAL 已 checkpoint 为 0 字节，含 schema 页开销 |
| API/计分/Windows 供应链门控测试 | 15 pass / 0 fail / 0 skipped，9.36 s | 临时数据目录、工程图片、确定性工程向量与静态构建输入检查 |
| Chromium 点击验收 | 24 步通过，约 72.3 s | Linux Chromium 160，`activeModel=test-dinov2` |
| 移动端响应式 | 6 个路由通过 | 390×844 等效视口，无横向溢出 |
| 桌面等效视口/DPR | 24 项通过 | 3 个视口 × 8 页；Linux CDP 模拟，不是 Windows DPI 真机 |
| 页面网络/脚本异常 | 0 API 5xx / 0 控制台错误 / 0 未处理异常 | 来自三个浏览器测试页面上下文 |
| 服务端第三方 npm 运行时依赖 | 0 | 只使用 Node.js 24 内置模块 |

启动时间、RSS 与测试耗时是该共享服务器上的单次实测，会随 CPU、磁盘缓存和并行负载变化，不是 Windows 或生产 SLA。

## 3. 已实现的设计资源策略

### 3.1 服务端

- Node.js 负责 HTTP、SQLite/WAL、SSE、权限与 384 维精确余弦计算；
- 90 件物品的 Float32 向量原始数据约 138 KiB，当前不需要 FAISS、HNSW 或独立向量进程；
- systemd 示例的 `MemoryMax=900M` 是保守保护值，不是实测需求；
- 图片、查询图和备份是主要磁盘增长来源；按原图平均 2–5 MiB/件估算，每 1,000 件应准备约 3–8 GiB，并另留双份备份空间；
- 数据库、修订、任务与 WAL 会随采集和复核持续增长，必须配置机构自己的保留与备份策略。

### 3.2 Windows 桌面构建产物（设计值，未真机实测）

| 组件 | 已知或设计值 | 状态 |
| --- | --- | --- |
| DINOv2-small ONNX | 88,513,997 字节（约 84.4 MiB） | 固定哈希已核对；服务器未下载 |
| Node.js 24.24.0 | 固定官方 Windows x64 ZIP | 构建脚本校验；未生成产物 |
| Python 3.12.10 embeddable | 固定官方 amd64 ZIP | 构建脚本校验；未生成产物 |
| ONNX Runtime CPU | `requirements-win.lock` 固定 1.32.0 | 未在 Windows 安装/推理 |
| WebView2 Evergreen 离线安装器 | 固定版本，约 200 MiB | 构建输入已固定；未在 Windows 执行 |
| Microsoft VC++ 2015-2022 x64 Runtime 安装器 | 25,635,768 字节（约 24.4 MiB） | 官方固定版本与 SHA-256 已核对；未在 Windows 安装 |
| .NET 10 LTS 自包含桌面宿主 | `win-x64` | 源码和配置完成；未在当前机器编译 |
| 安装后峰值内存 | 未知 | 未实测 |
| 单图与九宫格推理耗时 | 未知 | 未实测 |
| 安装包/便携包实际体积 | 未知 | 未生成真实 Windows 产物 |

桌面版按需启动一个 Node 服务和一个 Python Worker；模型加载与 WebView 会显著高于 Node 空闲 RSS，不能把服务器实测的 63.9 MiB 当作桌面总内存。

### 3.3 手机与 iPad

- PWA 应用壳、缩略图、IndexedDB 队列与浏览器图片解码占用取决于原图分辨率和数量；
- 当前没有真实手机/iPad 的 CPU、内存、存储配额、相机、后台冻结或 PWA 安装实测；
- Linux Chromium 390 px 视口只证明布局，不证明移动设备体验。

## 4. 优化与取舍

| 决策 | 收益 | 代价 |
| --- | --- | --- |
| Node 零第三方 npm 依赖 | 安装小、供应链面小 | 数据库与 HTTP 能力自行维护 |
| DINOv2-small + ONNX CPU | 可离线、无需付费 API | 细粒度识别有限，Windows 需加载模型 |
| 精确余弦而非 FAISS/HNSW | 结果确定、无额外索引状态 | 档案达到数万级后应重新基准 |
| 图片派生裁切不覆盖原图 | 证据完整与可追溯 | 磁盘占用更高 |
| 本机 SVG 地图 | 无底图密钥、CDN 与请求 | 不含街道/卫星底图 |
| 本地 WebView2 桌面宿主 | 复用现有 Web/Node/Python 资产 | Windows 包包含多个运行时，体积大于纯网页 |
| 本地自包含 EXE | 用户无需安装 Node/Python | 构建机工具多、安装包较大且当前未签名 |

## 5. 尚未验证

1. Windows 10/11 全新安装、断网启动、启动耗时、峰值内存、磁盘占用和进程清理；
2. 真实 DINOv2-small ONNX 加载、单图推理、九宫格批量推理及数值证据；
3. 真实 Windows 125%/150% 系统缩放、中文用户名和含空格路径；
4. 真实手机/iPad 相机、PWA 离线、后台恢复、同步和存储回收；
5. 90 件实物、10 批次、第三人盲测、召回率、误确认率、人工效率与现场额外成本；
6. 公开域名、HTTPS、Nginx SSE、并发 Worker 和长期数据增长下的恢复演练。

任何未测项目都必须保持“未验证”，不得写成已经达到的性能、准确率或安装体积。

## 6. 复现命令

```bash
node --version
nproc
free -b
df -B1 /
npm test
npm run test:browser -- \
  --report outputs/stage3-browser-report.json \
  --evidence-dir outputs/stage3-browser-evidence
```

服务端 RSS/启动测量必须使用新建的临时 `TIDETRACE_DATA_DIR`，不得读取或输出真实调查数据目录中的 `bootstrap.json`、`worker-config.json`、会话 Cookie 或图片。
