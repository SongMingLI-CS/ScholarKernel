# R2 artifacts

| 文件 | 状态 | 说明 |
|---|---|---|
| `retrieval-db-dev.json` | 主产物 | 2026-10-31 PostgreSQL 隔离库运行；10 查询 × 5 重复 × 4 深度 = 200 条逐查询记录；合成数据、模拟 embedding/reranker |
| `retrieval-db-dev-metrics.json` | 主产物 | 由 `scripts/research/evaluate_depth_snapshot.py` 从主产物重算 |
| `retrieval-synthetic.json` | 被取代，保留审计 | 同轮较早的聚合输出，只有 `reports`，没有逐查询 `records` 与 `split` 字段；不应作为最终分析输入 |
| `answer-eval-requests-30.jsonl` | 请求投影 | 10 任务 × 3 条件的 30 行 pending 请求；不是答案，也不是实际拓扑执行证据 |
| `offline-run-summary.json` | 汇总 | Dry Run 与 30 组 Mock Run 的计数、费用、hash 摘要；不包含真实模型结果 |

所有模拟数据都显式标记 `simulated=true` 或 `data_kind=simulated-offline-run-summary`。不得把这些文件中的答案、usage 或指标当作真实 DeepSeek 结果。
