# TideTrace 技术架构

![TideTrace 技术架构图](docs/architecture.svg)

## 设计目标

1. 在 2 核 4 GB 云服务器上稳定保存元数据、原图和修订历史，不运行重型模型。
2. 原图是不可变证据；AI 结果只是候选，人工结论、模型版本和修订都可追溯。
3. 同一图片的特征只计算一次，检索可以按时间、地点、批次、类别和状态过滤。
4. 离线采集与弱网恢复必须幂等，不因重试产生重复证据。
5. 不为规模只有 90–数千件的小型调查引入 FAISS、向量服务、外部数据库或付费 API。

## 组件

| 组件 | 实现 | 职责 |
| --- | --- | --- |
| Windows 桌面宿主 | 自包含 .NET 10 WinForms + WebView2 | 单实例窗口、窗口状态、loopback 服务管理、Worker 生命周期、错误面板；复用全部 Web/Node/Python 资产 |
| PWA 前端 | 原生 HTML/CSS/ES Modules、Service Worker、IndexedDB | 双语界面、拍摄/批量上传、质量控制提示、四定位九宫格检测、透视/边界校正、离线队列、检索复核、分析与报告入口 |
| HTTP 服务 | Node.js 24、`node:http` | REST API、同源静态资源、认证 Cookie、角色校验、图片范围校验与流式下载 |
| 数据库 | Node 内置 `node:sqlite`、WAL | 用户、项目、角色、批次、类别、完整原图、九宫格物品、任务、向量、检索反馈和修订历史 |
| 实时任务 | Server-Sent Events | Worker 长连接任务派发、项目实时更新与 15 秒心跳；不使用高频轮询 |
| 视觉 Worker | Windows Python、ONNX Runtime CPU、DINOv2-small ONNX | 拉取任务图片、预处理、生成 L2 归一化 384 维 CLS 向量并幂等回传 |
| 检索 | Node `Float32Array` 精确余弦排序 | 带过滤条件的候选排名；90 件规模无需近似最近邻索引 |
| 报告 | 自包含 CSV 与最小 PDF 生成器 | 每个统计数附带物品 ID，可回到原图 |
| 备份 | SQLite `VACUUM INTO` + 文件复制 + SHA-256 manifest | 一致性快照、校验、恢复到空目录 |

## 数据流

1. 浏览器选择批次和照片，在本地计算 SHA-256、缩略图与启发式质量提示；完整原图先写入 IndexedDB outbox。
2. 逐件上传时，`(project_id, image_sha256)` 与 `(project_id, client_id)` 保持幂等，上传完成后创建一件物品。
3. 九宫格上传时，浏览器从采样底纸四个定位标记估计四边形，允许拖动四角及四条内部切割线，再生成透视均匀化和各格位坐标。服务端把完整原图写入 `source_images`，并在同一事务中为每个已占用格位创建独立 `items`、初始修订与 `embed_item` 任务。原图 SHA-256 重复会返回既有来源档案，不会删除同图下的不同格位物品。
4. 联网上传通过请求头传递 base64url 元数据、请求体传递原始字节。服务端验证图片魔数、SHA-256、项目批次、四角、切割线、格位坐标与 `clientId`，再原子写入内容寻址路径。
5. `embed_item` 任务携带完整原图 URL 与规范化格位区域（四角、校正尺寸和 `cellRect`）；Worker 只从该原图字节与坐标裁切后执行一次冻结 DINOv2-small ONNX 推理。服务端验证模型哈希、运行时、图片哈希、维度与数值后按 `(item_id, model)` 唯一保存，重传幂等。
6. 查询照片进入 `search_query` 任务；Worker 返回查询向量后，服务端对当前模型中未撤回且满足过滤条件的档案向量计算余弦相似度，取 Top-K 并标注“需要人工复核”。
7. 审核员确认、排除或标记不确定；确认可把历史物品重分类并新建类别。每次状态、类别、框选、撤回、恢复和校正都追加修订记录。
8. 分析页与报告从数据库实时聚合。主计数只采用 `human_confirmed`，相似度只用于排序。

Windows 安装版中，桌面宿主从随包 `runtime/` 启动 Node 服务与 Python Worker；服务只绑定 `127.0.0.1` 随机端口，用一次性 launch key 建立桌面会话。程序安装在用户程序目录，数据库、原图、模型运行状态与日志位于 `%LOCALAPPDATA%\TideTrace`，升级和卸载不默认删除调查数据。关闭窗口时先停止 Worker，再调用仅回环可用的鉴权关闭端点，让 Node 完成 SQLite 关闭后以退出码 0 结束；5 秒内未结束时才强制回收进程树。Worker 在把固定模型交给 ONNX Runtime 解析前先核对字节数与 SHA-256。构建时把固定版本 Node、Python、WebView2 离线安装器、CPU wheel 与 DINOv2-small ONNX 一起封装，许可证缺失时构建失败，并仅在完整产物和清单都生成后发布；当前 Linux 服务器只完成构建源和静态检查，未生成或运行 Windows EXE。

## 数据模型要点

- `source_images`：完整不可变原图、SHA-256、批次、采集时间、位置、质量与九宫格元数据。`(project_id, sha256)` 唯一，防止重复上传同一来源原图。
- `items`：物品编号、`source_image_id`、原图坐标、格位、`segmentation_json`、派生校正图、状态、类别与撤回时间。逐件物品用 `(project_id, client_id)` 保持幂等；九宫格子项用 `(source_image_id, grid_slot)` 唯一，因此同一原图下不同格位不会被原图哈希误去重。`segmentation_json` 保留原图内四角、格位多边形、边界框、校正区域内矩形及人工调整标记。
- `embeddings`：`(item_id, model)` 主键，保存模型名、维度、Float32 BLOB 与原始范数；更换模型可并存而不覆盖历史。
- `jobs`：任务租约 5 分钟、尝试次数、状态和结果；Worker 断线后过期任务回到队列。
- `search_feedback`：逐候选项的唯一人工反馈，以及 `excluded_all` 空题结论；所有操作记录操作者和时间。
- `revisions`：只追加的审计轨迹，保存操作前后快照；回退会生成新修订而不是删除旧历史。
- `batches`：区域名、面积、时长、经纬度与调查时间，为归一化和“数据不足”判断提供依据。

## 视觉与检索选择

采用 `onnx-community/dinov2-small-ONNX` 固定 revision `08c606e3123472a388efa59181b677d428f69bbd` 的 `onnx/model.onnx`：

- 88,513,997 字节，CPU 运行；
- SHA-256 `6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18`；
- 输入 RGB、短边缩放 256、中心裁切 224、ImageNet mean/std；
- 输出 `last_hidden_state` 的 CLS token，384 维并 L2 归一化。

选择精确余弦检索的原因是：目标档案规模预计为几十到数千件，精确扫描结果确定、实现透明、无额外索引服务；在 90 件规模引入 FAISS/HNSW 只增加部署成本和近似误差。未来若档案达到数万件，再以基准测试决定是否引入 HNSW。

## 明确不做的简化

- 不在服务端下载、加载或训练模型。
- 不将相似度解释为概率、准确率或自动分类结论。
- 不自动丢弃模糊/疑似重复图片；只提示，完整证据仍保留。
- 不用外部地图瓦片或付费地理服务；分析地图是基于批次经纬度的本地 SVG 坐标散点，离线可用。
- 不依赖外部字体、CDN 或第三方脚本，CSP 限制脚本为同源。
- 不在缺少采样面积、样本量或可比方法时自动给出污染来源结论。
- 不把 `activeModel=test-dinov2` 的工程浏览器测试写成视觉模型效果；真实 `dinov2-small-onnx` 任务必须带 ONNX Runtime 真实字节推理证据并通过模型/图片哈希门控，但当前开发服务器没有执行真实模型推理或 90 件实物盲测。

## 扩展点

- `TIDETRACE_MODEL` 指定活动模型名；新模型需要 Windows Worker 导出同名向量并重新建立该模型索引，旧模型向量可保留。
- 若未来扩展多机 Worker，SSE 任务租约与幂等结果接口可继续使用；高并发时应迁移至专用队列。
- 若档案规模增长，先在真实数据上比较精确检索与 HNSW 的召回/延迟，再替换 `src/search.mjs` 排名层。
