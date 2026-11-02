# ScholarKernel R4 最终报告

**分支：** `research/r4-rag-quality-reliability`
**起点：** R3 提交 `7c0772fe87a0f0742711c9d1ac7834c858dba470`
**稳定产品线未修改：** `feature/phase7-engineering-research`
**边界：** 本轮没有新的付费模型调用、训练、部署、推送或合并。

## 结果状态

- **真实实现：** 为 Agent Job 增加持久任务预算；让检索原文 span、页码和文档身份可进入受预算约束的模型证据上下文；统一缺失页码为 `null`；修复四个历史 Vitest 基线问题，并将共享数据库的全量测试设为逐文件运行。
- **真实离线检索实验：** 对官方 BEIR SciFact 5,183 篇语料、300 个 query、339 个 qrel 判断执行固定 BM25 深度实验。实验只证明该数据与配置上的候选召回观察，不证明产品端到端延迟或重排质量。
- **Mock 验证：** 隔离 PostgreSQL、两页自制 PDF、离线 embedding/reranker stub 和两个 AI SDK Mock 调用覆盖了 Agent 引用回溯。输出明确标为 `simulated`、`Not Evaluated`。
- **待人工工作：** 三份真实 Pilot 答案仍为 `pending`，完成标注 `0/3`，所以 Citation Support Rate 未计算。
- **尚未恢复：** 历史独立 Reranker 仓库和 checkpoint 未找到，未下载权重、未训练。

## 交付索引

- [RAG 证据质量](R4_RAG_QUALITY.md)
- [Agent 任务预算](R4_AGENT_BUDGET.md)
- [检索、Pilot 与 Reranker 结果](R4_EVALUATION_RESULTS.md)
- [测试与环境限制](R4_TEST_RESULTS.md)
- 原始检索产物：`docs/research/artifacts/r4/`
- 可本机打开的匿名盲评页：`docs/research/artifacts/r4/reviewer/review.html`
- 产品仓库外源码复盘：工作区 `outputs/ScholarKernel_R4_Source_Review.md`

## 产品主线结论

Candidate Top-100 比 Top-8 多覆盖约 10.74 个百分点的相关文献，但当前关闭 Cross-Encoder 后，最终 Top-8 结果不变。下一步的真实改进依赖恢复可用的 Reranker 权重与独立验证集。

30 条 Academic RAG 请求已在 `docs/research/artifacts/r2/answer-eval-requests-30.jsonl`（30 行）；R4 没有调用模型生成新答案。历史三条件 Pilot 用量为 10 次 DeepSeek 调用，先前报告的保守估价为 CNY 0.025854，实际账单未核验；这不是本轮新增费用。

本轮提交均为本地提交。R1 学习材料和 R2/R3 原始研究产物保留在原有分支/目录，不合并入产品；本次未把算法课程、教学页面或合成分类器迁入 ScholarKernel。
