# PDF 解析与分块验证

## 实现

入口位于 `src/lib/document/pdf-text-extract.ts`，使用固定版本 `pdfjs-dist` 从 PDF.js 页面对象逐页读取文本项及坐标。`src/lib/document/column-reorder.ts` 和 `src/lib/document/layout-aware-parser.ts` 负责按页面几何组织阅读顺序；`src/lib/document/academic-semantic-chunker.ts` 负责段落、章节与 chunk 元数据。

分块以段落为边界，目标上限 2400 字符；超长段落再作有界切分。页码只在文本能与页面项可靠对应时保留。解析失败、加密/损坏、超时、过大或无文本的输入产生明确警告/错误，不补造第 1 页。

## 真实样本

- 论文：[Attention Is All You Need](https://arxiv.org/pdf/1706.03762)，公开 PDF。
- 本次输入：2,215,244 bytes，15 个物理页；正文含公式、双栏内容、图表及参考文献。
- 运行输出：40,059 个提取字符，35 个非空 chunk；解析 464.92 ms；chunk 中位长度 878，P95 2393，最大 2394 字符，空 chunk 为 0。
- 页面来源范围：1–15。检索 `attention mechanism` 命中第 13 页，属于 `Figures`，摘录对应 Figure 3 标题/说明。
- 视觉复核：PDF 原第 13 页包含 Attention Visualizations 与 Figure 3；之前错误地将 References 后的图表附页归入 References 的问题已用回归测试覆盖。

该数据只证明这篇 PDF 在当前机器和模型下可解析、切块并保留一条可核对页码。没有用它推断所有扫描件、字体编码或复杂版面的解析率；扫描件仍需 OCR，嵌入字形无 Unicode 映射的文件仍可能缺字。

## 回归测试

`src/lib/__tests__/pdf-chunking-regression.test.ts` 使用仓库内确定性生成的 PDF fixture 检查多页拆分、超长 chunk 上限和页码映射；`academic-rag.test.ts` 检查真实章节判定逻辑。既有布局、Flate、字符串解码和页面 metadata 测试继续覆盖低层解析边界。

一次真实论文运行中，本地 PDF.js 提取优于上一轮手写解析器：旧版单一长 chunk/缺字问题未在该样本重现。这里只测试了一篇外部论文，没有声称跨语料性能无退化。

## 尚有限制

- 只对一篇双栏多页论文做完整人工核验；单栏、扫描件、乱码字体及旋转页面尚无真实语料矩阵。
- PDF 的可见页标签与物理页序可能不同；当前返回物理页号，界面应明确该语义。
- PDF.js 的版面几何不等于完整文档布局理解；跨栏公式、复杂表格和浮动图仍可能错序。
