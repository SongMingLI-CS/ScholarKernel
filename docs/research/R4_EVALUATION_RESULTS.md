# R4 检索与答案评测结果

## 真实离线检索实验

**Experiment ID：** `r4-scifact-production-bm25-20261101-v1`
**数据：** 官方 BEIR SciFact archive，test split，5,183 篇文档、300 个带正相关 qrels 的 query、339 个判断。原始 archive 保存在仓库外 `work/r4-data/scifact`，没有提交大数据集。历史 SciFact 排名与一题 Pilot 已被查看，因此把该 split 明确降级为探索性开发数据，不能当独立确认集。

使用 ScholarKernel 生产 lexical BM25（k1=1.2、b=0.75）、生产分数/RRF 路径，候选深度 8/20/50/100，最终来源固定 Top-8。无 dense 结果，无真实 Cross-Encoder 权重；重排器刻意禁用，300 个 query 全部标记 lexical fallback。按 `trec-linear-gain-v2`：DCG 与 IDCG 均使用线性 qrel gain；nDCG/Recall/MRR query 宏平均，Recall 分母使用完整正 qrel，no-hit query 保留，MRR 正例为 qrel>0，unjudged gain 记 0。

| 候选 K | Candidate Recall | zero-retrieved-positive queries | Final Recall@8 | MRR@8 | nDCG@8 | p50 / p95 ms |
|---:|---:|---:|---:|---:|---:|---:|
| 8 | 0.7651 | 64 | 0.7651 | 0.6233 | 0.6538 | 488.0 / 565.3 |
| 20 | 0.8199 | 49 | 0.7651 | 0.6233 | 0.6538 | 482.5 / 546.3 |
| 50 | 0.8637 | 38 | 0.7651 | 0.6233 | 0.6538 | 481.6 / 556.7 |
| 100 | 0.8726 | 36 | 0.7651 | 0.6233 | 0.6538 | 483.3 / 575.3 |

每一深度 300/300 fallback，reranker input=0，failures=0，付费模型费用=0；本地 CPU 计算成本未估算。Candidate Recall@100 较 @8 高 0.1074，但最终 Top-8 的 Recall/MRR/nDCG 完全相同，符合禁用 reranker 的设置。延迟是每 query/depth 一次本地 lexical scoring、排序与 RRF，不是数据库 I/O、完整服务或答案延迟；分布有单次计时和机器负载局限。

冻结证据：`artifacts/r4/retrieval-scifact-bm25-v1-freeze.json`、`-trace.jsonl`（1,200 query-depth 行）、`-summary.json`。manifest SHA256：`c3617397b07d388ec865736491d41600b65cb253ad3059adcdaaa01d649503e9`；trace SHA256：`448c0c9c5f8535dc20d30efc57c349eea8046ed8e03d0731c26e384a9cb02c54`。冻结配置还记录 archive MD5、corpus/qrels/query/config/script hashes、排序 tie 规则及指标协议。

## Academic RAG 答案质量

R2 已有 30 条请求位于 `artifacts/r2/answer-eval-requests-30.jsonl`。R2 授权 Pilot 另有三份真实答案与三行 `pending` 人工标注，保留在 `artifacts/r2/pilot-results.jsonl` 与 `pilot-annotations.jsonl`；R3 匿名 reviewer packet 有 3 个 Blind ID。R4 页面直接复制 R3 packet 字节，不暴露条件映射，默认 `0/3`，没有自动标签。三条仍未人工确认，**Citation Support Rate 未计算**。30 条请求没有在 R4 中运行。

## Reranker 恢复

`artifacts/r4/retrieval-reranker-recovery.json` 状态为 `HistoricalExperimentMissing`：独立仓库、历史 checkpoint 与 SciFact 原始排名均未恢复。Phase 6 既有 16 个 NFCorpus 排名文件哈希已记录并保留。`research/configs/reranker-reconstruction.json` 是“重建方案/未训练”配置，不是旧实验恢复证明；其 SciFact 训练原文件及许可 manifest 仍缺失。没有下载权重或启动训练。

## 结论边界

已验证的事实是候选集合随深度扩大及上述指标计算。是否值得接入真实 Cross-Encoder、不同负样本或跨域收益仍是研究假设；需要恢复旧仓库/权重或冻结新的训练数据、负采样、seed、独立验证集和预算后再检验。不得由这些探索数据宣称稳定泛化。
