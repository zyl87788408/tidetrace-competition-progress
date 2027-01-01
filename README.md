# TideTrace 拾证

**让过去的调查，回答未来的问题。**

拾证为海岸、河流和社区清理调查保存逐件视觉证据。志愿者记录原图、时间、地点和批次。以后出现新的调查问题，研究人员可用新照片检索历史证据，再人工复核和重新统计。

![拾证真实照片检索原型](submission/design/real-photo-search.png)

## 比赛材料

| 材料 | 内容 |
| --- | --- |
| [项目进度报告](submission/progress.md) | 产品问题、完成情况、已验证范围和后续里程碑 |
| [设计说明与界面稿](submission/design/README.md) | 采集、历史检索、证据档案、分析的流程和实测界面 |
| [演示样片](submission/demo/README.md) | 一分钟实际操作录屏、46 秒工程界面样片和现场演示脚本 |
| [测试与交付证据](submission/verification.md) | 自动化、Windows 实机和公开下载的验证范围 |
| [技术说明](README-TECHNICAL.md) | 本地运行、部署与构建 |
| [隐私、AI 与数据来源](docs/AI_USAGE_AND_DATA_SOURCES.md) | 工程样本、模型和数据发布口径 |

## 在线体验

[评委在线 Demo](https://zylnb666.xyz/tidetrace-demo/) · [一分钟真实操作录屏](https://zylnb666.xyz/tidetrace-demo/watch.html)

免登录，提供真实垃圾照片的历史候选对照、原始证据和批次分析。已用 DINOv2 对 10 张档案照片和 2 张查询照片运行推理。公开演示为只读。

[实拍小样测试报告](submission/real-photo-test.md) · [neXus 检查点 3 项目说明与周进度](submission/nexus-checkpoint-3.md)

## 体验软件

[打开 Windows 下载站](https://zylnb666.xyz/tidetrace-download/) · [下载 x64 安装器](https://zylnb666.xyz/tidetrace-download/TideTrace-Setup-x64.exe)

Windows 桌面宿主基于 .NET 10 和 WebView2。安装包内置 Node.js、Python、WebView2 安装组件及 DINOv2-small ONNX 模型。一分钟录屏展示 TACO 实拍照片的小样检索。实际外业表现将通过独立盲测记录。

## 源码

`public/` 是界面与离线队列，`src/` 是 Node.js 服务、SQLite 和检索，`windows_tool/` 是本地视觉计算端，`desktop/` 和 `packaging/` 是 Windows 桌面宿主与安装构建。使用 Node.js 22.5 及以上版本运行 `npm test` 或 `npm run launch`。

[MIT 许可证](LICENSE)
