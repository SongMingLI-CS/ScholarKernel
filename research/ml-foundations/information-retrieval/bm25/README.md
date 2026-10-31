# BM25

BM25 用词项匹配给文档打分。常见形式 `IDF(qᵢ) × [tfᵢ(k₁+1)]/[tfᵢ+k₁(1−b+b·|D|/avgdl)]`，对 query token 求和。TF 是 term frequency；IDF 降低常见词权重；长度项缓和长文天然出现更多词的优势；`k1` 控制 TF 饱和，`b` 控制长度归一化。IDF 变体需记录实现口径。

手算：令 query 词 `retrieval` 在 `N=10, df=2` 篇出现，`IDF=ln(1+(10−2+.5)/(2+.5))=ln(4.4)≈1.4816`。取 `tf=2,k1=1.2,b=.75,|D|=avgdl`，TF 部分为 `2×2.2/(2+1.2)=1.375`，贡献约 `2.037`。实际总分还需遍历 query 中存在的词。NumPy 参考 `src/ml_foundations/bm25.py` 含英文词和中文相邻 bigram 的简单 tokenizer；它不是通用中文分词器。

运行验证：`python -m unittest research/ml-foundations/tests/test_retrieval.py -v`。scikit-learn TF-IDF 可做词袋对照，但不是 BM25 实现。局限：同义表达不一定命中；分词和 IDF 依赖语料；短 query 可能召回窄。

理解题：1. `k1` 趋大时 TF 饱和有什么变化？2. `b=0` 与 `b=1` 分别怎样？3. 为什么中文 tokenization 改变会改分数？亲手修改 tokenizer 处理标点，再用固定 corpus 比较 Top-k；记录改变的是候选覆盖还是顺序。
