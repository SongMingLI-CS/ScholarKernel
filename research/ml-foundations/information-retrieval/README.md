# Information Retrieval：从候选召回到排序

按顺序手算 BM25 与固定向量 Dense 分数，再实现 RRF 和检索指标，最后理解 Cross-Encoder。配置 `PYTHONPATH=research/ml-foundations/src` 后运行参考代码。本课程不下载真实 embedding/transformer 权重，也不执行生产检索服务。

- [BM25](bm25/README.md)：TF、IDF、长度归一化、中英文 tokenization。
- [Dense Retrieval](dense/README.md)：embedding、dot/cosine、Bi-Encoder。
- [RRF](rrf/README.md)：rank list 融合、缺失候选、重复项。
- [Metrics](metrics/README.md)：Precision/Recall/MRR/MAP/nDCG 和边界。
- [Cross-Encoder](cross-encoder/README.md)：联合编码成本及候选池上限。

代码在 `src/ml_foundations/{bm25,dense,rrf,metrics}.py`，测试在 `tests/test_retrieval.py`。分别报告候选 recall 和池内条件排序；课程分数不代表生产质量。
