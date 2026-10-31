# Cross-Encoder Reranking

Transformer 将 query 与 document 联合输入；Self-Attention 可让两侧 token 直接交互，模型输出 relevance score。Bi-Encoder 分别编码两侧，可预先缓存文档向量；Cross-Encoder 每个 query-document pair 需要单独联合前向计算，所以通常只排序第一阶段取回的少量候选。

学习顺序：token embedding → positional information → query/document joint encoding → attention masks/truncation → pair score → listwise metrics。手算时只需比较一对候选 score；不要把未校准 logit 当概率。生产代码映射见 `../../reports/SCHOLARKERNEL_ALGORITHM_MAP.md`。

硬上限：正例不在候选池，reranker 无论如何打分都无法把它排进结果。因此分别报告 candidate Recall@K、候选内条件 nDCG 和 end-to-end nDCG。成本大致随 `query 数×候选数` 增长；token 长度和 batch 也影响延迟。

本课程不下载或调用真实模型。研究计划需固定 base revision、tokenizer、截断策略、pairs/negative 数、seed、dev selection 和独立 confirmation split，并审查 false negatives。理解题：1. Self-Attention 为什么需要 query/doc 同时输入？2. 为什么 Cross-Encoder 难以用于全库离线编码？3. 候选 Recall 为 0 的 query 重排后能否有正例？面试题：比较两种架构的吞吐、存储、交互能力和候选依赖。
