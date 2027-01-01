# 验收与发布记录

| 验证 | 结果 | 范围 |
| --- | --- | --- |
| API 与工具测试 | 16 项通过 | 权限、离线幂等、工作端任务、检索、导出、备份及打包约束 |
| Chromium 点击验收 | 24 步通过 | 工具和合成样本驱动的界面、数据和交互验证 |
| Windows 11 x64 桌面实机 | 已观察应用启动、模型就绪和检索结果自动出现 | 合成瓶子图，当前页面出现 8 个候选 |
| 公网安装器 | 完整文件通过 SHA-256 检查，Windows 安装向导已打开 | 实测到启动安装向导，完整干净安装和卸载仍待验收 |

- [浏览器检查项目 JSON](browser-checks.json)
- [工程透视九宫格样例](demo/engineering-perspective-grid.png)和[工程检索样例](demo/engineering-query.png)为合成测试图片。
- [发布清单](https://zylnb666.xyz/tidetrace-download/windows-build-info.json)和[校验文件](https://zylnb666.xyz/tidetrace-download/SHA256SUMS.txt)记录 EXE 和便携包版本及完整性。
- EXE 使用 Linux NSIS `makensis` 构建。此构建未做 Authenticode 签名。
- 现场效果、真实手机离线同步与独立第三方盲测仍待完成。 [盲测记录模板](../docs/blind_test_template.json)

## 实拍照片核验

已用 DINOv2-small ONNX 对 10 张 TACO 实拍档案照片和 2 张独立查询图完成小样检索。瓶和罐查询各自的首位候选均与查询类别一致。 [结果和图片来源](real-photo-test.md)
