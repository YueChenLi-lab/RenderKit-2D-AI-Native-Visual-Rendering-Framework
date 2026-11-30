# 内容哈希缓存与增量编译

```bash
npm run renderkit -- build examples/demo.json --out artifacts/cached --cache .cache/renderkit
npm run renderkit -- audit examples/demo.json --out artifacts/audit --cache .cache/renderkit
npm run renderkit -- cache clear --cache .cache/renderkit
npm run benchmark:cache
```

CLI `--cache` 由操作者指定目录。省略参数运行无缓存的全量路径。子目录 `renderkit-v1` 供 RenderKit 使用，`cache clear` 只清除此命名空间。多个项目可配置独立根，缓存可能含原始文档内容，应放在仅可信操作者可写的本地目录。

| 缓存中间层 | 依赖 |
| --- | --- |
| 页面布局 | Deck 与页稳定 ID、经 Zod 规范化的页 IR、主题 token、画幅及字号、页码和总页数、自动 ID、图片内容哈希 |
| 页面 HTML | 共享页布局、主题 token、画幅、图片内容哈希。外层标题、主题样式和文档包每次重组 |
| 静态页审计 | 共享页布局、主题、画幅、资源和审计选项。逐页结果按当前页顺序汇总 |
| PPTX 中间资源 | 独立公式的 LaTeX 与墨色、嵌入式图片字节内容。公式 SVG 与图片尺寸可跨页复用 |

键包含 Node 运行版本、平台、架构、锁文件与实际运行的引擎源文件指纹。布局从页面的已解析 IR 计算，故主题切换、分页变化和共享 ID 变化也会触发关联刷新。内容地址与校验摘要防止读取过期或损坏条目，原子重命名避免只有部分内容的写入暴露给读取方。读写失败直接重新计算。引擎指纹不可用时全量回退，Chromium 使用实时观测。PPTX 公式含依赖未知的 TeX 命令时对整个 deck 走完整公式转换。最终 PPTX 每次重建 XML、关系和 ZIP 包。

`build` 的 `manifest.json` 与 `audit` 的 `cache-report.json` 包含 `hit`、`miss`、`bypass`、耗时及失效原因。删除整份缓存或出现文件损坏后可直接再次执行原命令。

缓存 benchmark 用 10/30/50 页固定 deck 测全量、首次填充、复用、单页修改，以及独立的已修改全量对照。每份样本使用新 Node 进程，报告 wall P50/P95、CPU P50、峰值 RSS 与命中率。逐页断言热缓存全命中，单页编辑时其余页命中。HTML 逐字节比较、布局与静态审计按语义哈希比较。外层 PPTX 和嵌入式 XLSX 都解包比较，允许 ZIP 包装、核心属性时间戳及生成器的图表/工作簿部件编号和对应引用变化。性能结果取决于内容、磁盘与重打包成本。
