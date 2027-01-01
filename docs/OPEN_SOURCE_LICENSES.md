# 开源依赖、模型与许可证清单

本清单记录直接运行依赖、Windows 可选依赖、被评估但未采用的工具与公开数据集。它不是法律意见；机构在商业部署或再分发前应保留上游许可证文本并按其合规流程复核。

## 1. 当前直接依赖

| 组件 | 使用位置 | 许可证 | 商业使用与主要义务 | 来源 |
| --- | --- | --- | --- | --- |
| Node.js | 服务端与脚本运行时 | MIT | 允许商业使用；保留版权与许可声明 | [node/LICENSE](https://github.com/nodejs/node/blob/main/LICENSE) |
| SQLite / `node:sqlite` | 数据库 | Public Domain | 可自由使用、修改与分发 | [sqlite.org/copyright.html](https://www.sqlite.org/copyright.html) |
| TideTrace 自有代码 | 全仓库 | MIT | 允许商业使用；保留版权与许可声明 | 本仓库 `LICENSE` |

服务端**没有第三方 npm 运行时依赖**，不需要执行 `npm install`，因此也减少了供应链与服务器磁盘风险。

## 2. Windows 桌面安装包与便携包

Git 仓库不提交第三方便携运行时，但 `packaging/windows/build.ps1` 生成的 Windows 产物会内嵌以下组件，并把上游许可文本收集到程序目录的 `runtime\licenses\`。

| 组件 | 固定版本/来源 | 许可证 | 再分发义务与边界 | 来源 |
| --- | --- | --- | --- | --- |
| Node.js | `versions.json` 固定 Windows x64 ZIP | MIT | 随包保留 LICENSE；用于本机服务 | [node/LICENSE](https://github.com/nodejs/node/blob/main/LICENSE) |
| 嵌入式 Python | `versions.json` 固定 3.12.10 amd64 | PSF License 2 | 随包保留许可证；包含嵌入版许可证文本 | [Python license](https://docs.python.org/3/license.html) |
| .NET 10 self-contained runtime | `win-x64` 发布运行时 | MIT，随附第三方声明 | 随包保留 Microsoft `LICENSE.txt` 与 `ThirdPartyNotices.txt` | [dotnet/runtime](https://github.com/dotnet/runtime/blob/main/LICENSE.TXT) |
| WebView2 SDK | `1.0.4443.33` NuGet 包 | Microsoft 许可条款 | 保留固定包内 LICENSE/NOTICE；按 Microsoft 分发条款使用 SDK | [WebView2 distribution](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution) |
| WebView2 Evergreen Runtime | 固定版本官方离线安装器 | Microsoft 条款 | 只调用 Microsoft 官方安装器，不修改 Runtime；安装器和应用均应由发行方按官方条款复核 | [WebView2 distribution](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution) |
| Microsoft Visual C++ 2015-2022 Redistributable x64 | `14.44.35211.0` 官方安装器，固定 SHA-256 | Microsoft Visual Studio 许可条款 | ONNX Runtime 原生扩展依赖其共享运行库；随包调用未修改的官方安装器，不把运行库声称为 TideTrace 自有代码 | [Microsoft 最新受支持下载](https://learn.microsoft.com/cpp/windows/latest-supported-vc-redist) |
| Inno Setup | 构建机工具 6.7.1；官方简体中文语言文件固定到 `issrc` 提交 `cfdf48923178df4b4f040e038b423aa555a61ffc` | Inno Setup License | 用于生成安装包，不把安装器运行库当成 TideTrace 自有代码；构建时按固定 SHA-256 获取语言文件与许可证，并把许可证保留到 `runtime\licenses\Inno-Setup-LICENSE.txt` | [Inno Setup license](https://github.com/jrsoftware/issrc/blob/cfdf48923178df4b4f040e038b423aa555a61ffc/license.txt) |

WebView2 与 Inno Setup 的权利由各自上游条款控制。它们可用于构建和分发 TideTrace，但这不等于 TideTrace 可以复制其品牌、专有素材或修改其运行时。最终 Windows 构建会把固定 NuGet 包能够取得的许可文本一并收集；构建者仍应在发布前复核官方当前条款。

运行时选择依据微软 [.NET 支持策略](https://dotnet.microsoft.com/en-us/platform/support/policy/dotnet-core)：截至 2026-12-08，.NET 8 已于 2026-11-10 停止支持，.NET 10 是 LTS 且 Active，支持至 2028-11-14。本项目固定以 .NET 10 自包含方式发布桌面宿主。

## 3. Windows 本地视觉计算端（开发工具）

这些包由 `windows_tool/start.ps1` 在 Windows 的隔离虚拟环境安装，不在云服务器安装。

| 组件 | 建议版本范围 | 许可证 | 商业使用与主要义务 | 来源 |
| --- | --- | --- | --- | --- |
| ONNX Runtime | `requirements.txt` 固定范围 | MIT | 允许商业使用；保留声明 | [microsoft/onnxruntime](https://github.com/microsoft/onnxruntime/blob/main/LICENSE) |
| NumPy | `requirements.txt` 固定范围 | BSD-3-Clause | 允许商业使用；保留版权、条件和免责声明，不得背书 | [numpy LICENSE](https://github.com/numpy/numpy/blob/main/LICENSE.txt) |
| Pillow | `requirements.txt` 固定范围 | HPND | 允许商业使用；保留版权与许可声明 | [python-pillow/Pillow LICENSE](https://github.com/python-pillow/Pillow/blob/main/LICENSE) |
| Requests | `requirements.txt` 固定范围 | Apache-2.0 | 允许商业使用与修改；保留声明并提供许可证文本，注意专利终止条款与商标限制 | [psf/requests LICENSE](https://github.com/psf/requests/blob/main/LICENSE) |

## 4. 视觉模型

### DINOv2-small ONNX（当前采用）

- 上游项目：[facebookresearch/dinov2](https://github.com/facebookresearch/dinov2)
- 模型卡：[MODEL_CARD.md](https://github.com/facebookresearch/dinov2/blob/main/MODEL_CARD.md)
- 上游代码与主模型权重采用 **Apache-2.0**。
- 当前使用的 ONNX 转换仓库：[onnx-community/dinov2-small-ONNX](https://huggingface.co/onnx-community/dinov2-small-ONNX)，固定 revision `08c606e3123472a388efa59181b677d428f69bbd`。
- Git 仓库**不提交模型文件**；`windows_tool` 在首次运行时下载并校验，第三阶段 Windows 构建脚本会把同一固定文件内置到 EXE/便携产物中：
  - 文件：`onnx/model.onnx`
  - 大小：88,513,997 字节
  - SHA-256：`6266c3cd72db6953cecdcbfeab9422a9f783d96f1a4e296ba70ffbac43b54a18`
- Apache-2.0 允许商业使用、修改与再分发，需保留适用版权/许可声明并遵守 NOTICE（如有）。Windows 构建脚本固定下载上游 Apache-2.0 LICENSE 并校验其 SHA-256；不能暗示上游为 TideTrace 背书。

## 5. 已评估但当前未采用

| 组件 | 许可证 | 当前不采用原因 | 商业使用提示 | 来源 |
| --- | --- | --- | --- | --- |
| FAISS | MIT | 90 件规模用精确余弦已足够，避免额外索引部署 | 保留许可声明 | [facebookresearch/faiss](https://github.com/facebookresearch/faiss/blob/main/LICENSE) |
| HNSWlib | Apache-2.0 | 近似索引在极小档案上没有收益 | 保留声明和许可证文本 | [nmslib/hnswlib](https://github.com/nmslib/hnswlib/blob/master/LICENSE) |
| OpenCV 4.5+ | Apache-2.0 | 当前 Canvas 已覆盖基础透视变换，服务端不增加图像原生依赖 | 保留声明并注意专利条款 | [opencv/opencv](https://github.com/opencv/opencv/blob/4.x/LICENSE) |
| MapLibre GL JS | BSD-3-Clause | 当前本地 SVG 坐标散点满足离线、零 CDN；无底图许可与网络依赖 | 保留版权、条件与免责声明 | [maplibre-gl-js](https://github.com/maplibre/maplibre-gl-js/blob/main/LICENSE.txt) |
| SigLIP 2 | 上游不同来源表述需复核 | 权重许可存在待澄清讨论，MVP 不需要跨模态文本检索 | 在确认前不纳入商业交付 | [big_vision#192](https://github.com/google-research/big_vision/issues/192)、[#196](https://github.com/google-research/big_vision/issues/196) |

## 6. 公开数据集（未打包）

| 数据集 | 许可与注意点 | 本项目是否分发 | 来源 |
| --- | --- | --- | --- |
| TrashNet | 仓库标注 MIT；领域是单物体六类生活垃圾分类，不等于现场多物体档案 | 否 | [garythung/trashnet](https://github.com/garythung/trashnet) |
| TACO | 标注采用 CC BY 4.0；图像来自不同上游，需逐图核对上游许可；部分资料可涉及 ODbL 数据库权利 | 否 | [tacodataset.org](https://tacodataset.org/) |

本项目不把公开数据集用于冒充真实场景验证，也不把数据集图片重新分发为项目素材。

## 7. 商业使用结论

按当前选型：

- 服务端核心可商业使用，且无需随服务端分发第三方 npm 运行时包；
- Windows 构建产物中的 Node.js、Python、.NET、ONNX Runtime、NumPy、Pillow、Requests 与 DINOv2 分别为 MIT/PSF/BSD/Apache/HPND 类许可，脚本负责收集相应许可文本；
- Microsoft Visual C++ Redistributable 由固定版本的官方安装器提供，并按 Microsoft 可再分发运行库条款随应用调用；
- WebView2 与 Inno Setup 遵循 Microsoft/Inno Setup 自身条款，不复用其品牌或专有素材；
- DINOv2 上游为 Apache-2.0；正式商业发行前仍需复核安装包中收集的完整上游 LICENSE/NOTICE 文本；
- Git 仓库和构建输入不包含有明确限制的第三方模型权重或数据集图片；固定 DINOv2 模型仅在构建阶段下载到 Windows 产物缓存；
- 若未来加入 MapLibre、OpenCV、FAISS/HNSW 或底图瓦片，应重新更新本清单并核对底图服务条款。
