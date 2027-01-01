# 公开真实垃圾照片检索小样

使用 TACO 公开实拍图像。照片依据公开标注框裁切和缩放，送入 Windows 11 上的 TideTrace DINOv2-small ONNX（ONNX Runtime CPU），产生 384 维向量。TideTrace 的正式检索函数使用余弦相似度在 10 张入档照片中排序。透明塑料瓶和饮料罐分别使用一张不同照片查询，查询图不进入档案。匹配以 TACO 人工标注类别为准。

| 查询类别 | 首位类别 | 同类候选名次 | 首位余弦相似度 | 单图推理实测 |
| --- | --- | --- | --- | --- |
| 透明塑料瓶 | 透明塑料瓶 | 1、3、4 | 0.418277 | 79 ms |
| 饮料罐 | 饮料罐 | 1、4、6 | 0.499841 | 85 ms |

两道查询的首位同类。这里只验证小样检索与证据回溯。批次 A/B 和日期为演示分组，公开样本结果不能代表真实现场的准确率，也未替代 90 件独立第三方盲测。推理时间为单次测量，包含该调用中的图像预处理。

## 原型与演示

![真实照片检索原型](design/real-photo-search.png)

- [评委免登录体验](https://zylnb666.xyz/tidetrace-demo/)
- [真实照片版 60 秒操作录屏](https://zylnb666.xyz/tidetrace-demo/watch.html)
- [机器可读小样结果](real-photo-results.json)
- [正式盲测方案](../docs/BLIND_TEST_PROTOCOL.md)

## 图片出处与处理

数据来自 Pedro F. Proença、Pedro Simões 发布的 *TACO: Trash Annotations in Context Dataset*，作品中使用 TACO 托管且在数据索引标记为 CC 的照片，按标注框裁切、缩放和重新编码。数据集归档标注 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)。照片来源见下表。 [数据集归档](https://zenodo.org/records/3587843) · [标注与来源索引](https://github.com/pedropro/TACO/blob/master/data/annotations.json)

| TACO 图片 ID | 公开类别 | 用途 | 原始来源 |
| --- | --- | --- | --- |
| 1307 | 透明塑料瓶 | 档案 A | [原照片](https://img.tacodataset.org/img/31761220157.jpg) |
| 1467 | 透明塑料瓶 | 档案 B | [原照片](https://img.tacodataset.org/img/48701177861.jpg) |
| 1490 | 透明塑料瓶 | 档案 A | [原照片](https://img.tacodataset.org/img/48701150606.jpg) |
| 1408 | 透明塑料瓶 | 单独查询 | [原照片](https://img.tacodataset.org/img/48631087802.jpg) |
| 1483 | 饮料罐 | 档案 A | [原照片](https://img.tacodataset.org/img/48700817128.jpg) |
| 1308 | 饮料罐 | 档案 B | [原照片](https://img.tacodataset.org/img/48323686032.jpg) |
| 1395 | 饮料罐 | 档案 A | [原照片](https://img.tacodataset.org/img/48421576012.jpg) |
| 1401 | 饮料罐 | 单独查询 | [原照片](https://img.tacodataset.org/img/48631087367.jpg) |
| 1498 | 塑料瓶盖 | 档案 A | [原照片](https://img.tacodataset.org/img/48693804538.jpg) |
| 140 | 塑料瓶盖 | 档案 B | [原照片](https://img.tacodataset.org/img/48693800678.jpg) |
| 1306 | 纸杯 | 档案 A | [原照片](https://img.tacodataset.org/img/33134854578.jpg) |
| 1373 | 纸杯 | 档案 B | [原照片](https://img.tacodataset.org/img/48468030046.jpg) |
