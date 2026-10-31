# 检索评价指标

固定一个 query：qrels 为 `{A:3,B:1,C:0}`，排序为 `[B,X,A]`。不同指标侧重不同，所有 K 截断、相关阈值、gain 与聚合方式都必须记录。

- **Precision@K**：前 K 个中相关比例。按二值相关阈值 `rel>0`，P@2=`1/2`；K 超出返回文档数时分母仍是 K（本参考实现约定）。
- **Recall@K**：前 K 个找到的相关数 / qrels 中相关总数；前 2 找到 B，Recall@2=`1/2`。无相关 qrels 时返回 0 并计入 query 数，还是排除 query，必须声明。
- **MRR@K**：第一个相关结果倒数排名；本例首位 B 相关，MRR@3=1。只看第一个命中。
- **AP / MAP**：对每个相关命中位置的 Precision 求平均，再跨 query 平均。本例 relevant positives 为 A/B，命中位置 1 和 3，AP=`(1 + 2/3)/2=5/6`。
- **nDCG@K**：DCG 按增益折损并除以理想排序 DCG。TREC/BEIR `ndcg_cut` 直接用 qrels relevance grade 作线性 gain；有些文献写 `2^rel−1`，不可将该 DCG 与线性 gain 的 IDCG 混搭。qrel `{A:3,B:1}`、排序 `[B,A]` 的线性 DCG=`1+3/log₂3≈2.893`，IDCG=`3+1/log₂3≈3.631`，nDCG≈.797。

参考实现：`src/ml_foundations/metrics.py`；边界单测在 `tests/test_retrieval.py`。其中 Precision@K 固定分母 K，Recall 对无正例返回 0，指标拒绝负 K 或非正 K；空结果 MRR/AP/nDCG 为 0。自定义 gain 请另命名，不要写成与 TREC 一致。

理解题：1. MRR 与 Recall@K 的差别？2. 为什么 nDCG 需要 IDCG？3. 如果某 query 没有 qrels positive，micro/宏平均如何受影响？面试题：手算 AP 和两种 gain 可能产生的排序差异。
