# Dense Retrieval 与 Bi-Encoder

Embedding model 将 query 与 document 分别编码为向量 `q,d∈Rᵈ`。用 dot product `q·d` 或 cosine `q·d/(||q||||d||)` 排序。Bi-Encoder 允许文档向量离线缓存，新增 query 时只编码 query，再做向量近邻搜索；这使大 corpus 检索可扩展。

手算 `q=(1,2), d₁=(2,1), d₂=(0,2)`：dot 分数分别 4 和 4，出现平局；cosine 分数分别 .8 与 `2/√5≈.894`，方向更接近 d₂。若向量 L2-normalized，dot 与 cosine 排名相同。NumPy 参考 `src/ml_foundations/dense.py` 接受固定向量，显式处理维度不一致与零向量；本课程不对真实文本生成 embedding。

scikit-learn `NearestNeighbors(metric="cosine")` 可演示邻居索引，但它不提供语义 embedding；不要用随机向量结果冒充语义检索。真实 encoder 需要记录模型与 tokenizer 的精确 revision、向量归一化、最大长度、数据许可及推理资源。

局限：独立编码时不能在表示中直接交互 token；训练数据和领域漂移会影响相似性；向量检索即使语义相似也不代表 qrel 相关。理解题：1. dot 和 cosine 何时排名一致？2. 为什么向量能预计算？3. Dense 分数与相关概率有何区别？面试题：比较 Bi-Encoder 与 Cross-Encoder 的时间/存储成本。
