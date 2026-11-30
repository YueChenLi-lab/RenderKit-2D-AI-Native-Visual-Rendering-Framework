# 固定视觉与布局评测

```bash
npm run benchmark
npm run benchmark -- --browser --out artifacts/benchmark/visual-browser
```

安装依赖后，静态命令可离线执行。Chromium 模式使用已有浏览器和离线上下文，支持 `RENDERKIT_CHROMIUM_PATH`。要求浏览器却无法启动时命令会失败。测试产物包括 `results.json`、`results.csv`、`REPORT.md`，以及代表性案例各版本的 `evidence/*/*/audit.json` 和 Chromium PNG。Studio 的只读 **Visual benchmark** 面板从本地选择 `results.json`。

`packages/benchmark/src/cases.ts` 固定 36 个案例，含正常文字与双栏、表格与可编辑图表、公式、图片比例、越界、重叠、溢出、低对比度、字体过小和非法 schema。每例标注 `case_id`、预期 `(elementId, category)`、保留字段、schema 预期和可修复性。评测真值随输入编写，基线与新版使用同一份输入、同一评测器。

| 组 | 行为 |
| --- | --- |
| `raw` | 原始校验通过的 IR 直接布局 |
| `baseline` | `45afe97` 的原有修复规则，关闭新表格容量估算与候选框 |
| `current` | 相同迭代预算，开启表格估算与保留内容的候选框修复 |

Schema 验收率以全部案例为分母。缺陷检出以固定标签为分母，误报率以标注为正常的页面案例为分母。原始组反映检出能力，修复后的相同标签计数用于观察剩余问题。修复成功需属于可修复组、保留全部字段、双端产物语义通过并且该模式无错误。剩余缺陷率以原先标注有缺陷的案例为分母，受检测能力限制。修复轮数以相同有缺陷组计算。静态估算和 Chromium 审计各自出表，审美启发式只在逐例数据保留。

逐例核对文本、数据和公式 IR，并打开实际 ZIP/XML 检查 PPTX。文本、表格、图表连同内嵌工作簿检查原生结构及值映射。评测发现 PptxGenJS 3.x 柱图和折线图的可编辑工作簿将零值写为空单元格，PPTX 适配器已保留显式数值零。公式检查 SVG 表达与原始 LaTeX 标识，图片检查嵌入。Web 读取实际 SSR 输出，Chromium 额外测 DOM 的布局、文本、数据和解码。P50/P95 测 Web SSR 和 PPTX 生成时间，PPTX 时间包含写盘，两项都排除后续检查和 Chromium 用时。PPTX 的 Office 视觉与数据事实正确性各需独立验证。

新版修复只调整布局和样式。完整块可移到续页，无法排下的长表或正文留存并报告 `manual-review`。图片的声明比例与实际字节不一致时，Chromium 报告错误，留给操作者确认输入元数据。
