# NFCorpus 已保存 Reranker 排名复核

## 范围和复现

仅对 ScholarKernel Phase 6 已提交 NFCorpus JSONL 排名做事后复核，不下载数据、不调用模型、不训练或调参。脚本：`experiments/analyze_nfcorpus.py`；分析：`src/ml_foundations/nfcorpus_audit.py`；测试：`tests/test_nfcorpus_audit.py`；派生 JSON：`experiments/results/nfcorpus_reanalysis.json`，记录输入 SHA-256 和行数。原始 `docs/phase6/artifacts/nfcorpus/` 文件未改写。

## nDCG 口径错误

保存的 nDCG 与本仓库 `scripts/acceptance/recompute_scifact_evaluation.py:score_query` 完全一致（最大绝对差为 0）：DCG 用指数 gain `2^rel−1`，IDCG 却用二值 `rel>0` 的折损和。对 graded relevance，它可能大于 1；1292 个 reranker-query 值中 193 个大于 1，最大 3.0。这不是标准归一化 graded nDCG。

TREC/BEIR `ndcg_cut` 使用 qrels relevance grade 作为 gain 计算 DCG 和理想 DCG。实现依据：[BEIR evaluation.py](https://github.com/beir-cellar/beir/blob/main/beir/retrieval/evaluation.py)、[TREC trec_eval m_ndcg_cut.c](https://github.com/usnistgov/trec_eval/blob/main/m_ndcg_cut.c)。本复核按线性 grade gain 重算，并用 graded fixture 测试。不可沿用历史错误口径的均值和 CI 作为标准 nDCG 结论。

| 系统 | 原保存均值（混合公式） | 线性 gain nDCG@10 |
|---|---:|---:|
| pretrained | 0.550133 | 0.354809 |
| seed 20261030 | 0.557968 | 0.358888 |
| seed 20261031 | 0.556836 | 0.358211 |
| seed 20261032 | 0.561898 | 0.360271 |
| 三 seed 平均 | 0.558901 | 0.359123 |

纠正后微调 seed 平均比 pretrained 高 `+0.004315`，不是旧报告约 `+0.0088`。先将三个 seed 每条 query 的 nDCG 求平均，再和 pretrained 比较：91 条提升、58 条下降、174 条持平。它们是被反复查看的 NFCorpus 历史 test 上的描述性统计，不是确认性结果、因果分析或重新训练结论；不可继续拿该 test 做模型选择。

## 候选池上限

323 条 query 中候选池零正例覆盖 62 条，部分覆盖 242 条，完整覆盖 19 条；平均 candidate recall `0.254533`。pretrained 和三个 fine-tuned seed 的候选 doc IDs 在 323/323 query 完全相同，所以 seed 差异只来自池内排序。候选外正例不能由 reranking 找回。今后把 candidate recall、池内排序指标和端到端指标分开。

## 事后分组：只生成假设

- qrels 正例数为 1（23 query）：seed-average delta `0`；2–3 个（39）：`+0.000525`；4 个及以上（261）：`+0.005261`。
- whitespace query word count：≤1 词（103）：`−0.001586`；2–4 词（124）：`+0.006864`；≥5 词（96）：`+0.007353`。
- tokenizer 简单、分组为事后分析，样本不平衡且未作多重检验控制；不能推断词长或相关文献数导致收益。只用于产生独立开发集可验证的新假设。

## 复现命令

```powershell
$env:PYTHONPATH = "research/ml-foundations/src"
python research/ml-foundations/experiments/analyze_nfcorpus.py
```

脚本要求输入齐全、query/qrels 对齐，并拒绝将输出写到输入 JSONL；结果包含保存指标诊断、标准 nDCG、candidate coverage、探索分组、hash。它只重算已存排名，不重新运行排名模型，也不以 bootstrap CI 修补错误的历史公式。
