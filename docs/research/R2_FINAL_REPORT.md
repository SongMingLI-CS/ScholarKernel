# R2 最终报告

日期：2026-10-31。分支：`research/r2-retrieval-deepseek-offline`。基线：`76b63b6`，其父提交为 Phase 7 稳定基线 `ce49acc`。本轮没有推送、合并、部署，也没有执行任何付费模型调用。

## 1. 最终状态

| 项 | 状态 |
|---|---|
| DeepSeek 真实调用 | **0 次** |
| 真实模型费用 | **0 元** |
| 5 元预算 | 未消费，未授权 |
| Live Mode | 默认禁用；代码已具备三重门控，未启用 |
| 检索候选深度修正 | 已实现并测试 |
| 真实数据库离线检索运行 | 已完成（合成数据 + 模拟模型） |
| 30 组 Dry Run | 已完成 |
| 30 组 Mock Run | 已完成（100 次模拟调用） |
| Reranker 历史环境 | **未恢复**；无 checkpoint、无训练数据、无原始训练脚本 |
| Reranker 训练 | 未执行 |
| 真实答案生成与人工标注 | 未执行，效果指标 Not Evaluated |

## 2. 已实现的能力

### 2.1 检索候选深度

- 新增 `retrievalCandidateK` / `rerankCandidateK` / `finalTopK` 三参数，默认 28/28/8。
- 修正本地文档检索在 Cross-Encoder 前的过早截断：原默认只把 8 条送入 reranker，现在默认 28 条。
- 最终本地文档展示仍固定 Top-8。
- 保持旧数字型 `topK` API 兼容；对象型参数做边界和顺序校验。
- 记录 BM25/Dense/RRF/reranker/final 五级候选轨迹。
- Reranker 不可用或抛错时降级为 RRF 前 8 条。
- 文档 ID、chunk ID、URL、页码、来源映射保持稳定。
- 修复上一轮工作树中的 `·` → `路` 编码损坏。

### 2.2 可审计 Experiment Runner

- Dry Run：30 组、100 条请求计划、无 provider。
- Mock Mode：真实节点图、SQLite 预算账本、模拟 provider。
- Live Mode：官方 DeepSeek `/chat/completions` transport，无自动重试，无服务端工具。
- 三重门控：`live_enabled=true` + `--live-authorized` + `DEEPSEEK_API_KEY`；缺一不可。
- 冻结 manifest：配置、taskset、检索快照、prompt、topology、tokenizer、transport、实现 hash。
- 稳定 Task ID；所有输出显式标记 simulated 或 live。
- 超时/缺失 usage/模型变化/工具调用/token 超限会停止该组并保留预算占用。
- 可恢复检查点：已完成组跳过，已预留/不确定组拒绝重放。

### 2.3 预算守卫

- 整数微元账本，整组预预留。
- 整轮 preflight：在第一次请求前检查每条件与总计最坏费用，超过 phase 上限即拒绝。
- 单次调用按 6000 输入 + 1024 输出最坏情况预留 20,192 微元。
- 30 组 100 次调用最坏 2,019,200 微元 = 2.0192 元。
- 并发预留、调用次数、phase 上限、token 上限、异常不重试均有测试。
- 本地账本不能替代供应商账户硬限额。

### 2.4 Citation Support 数据结构

- 30 行新请求（10 任务 × 3 条件），不含答案。
- 原子事实论断字段：`supported` / `partially_supported` / `contradicted` / `insufficient_evidence`。
- 盲化标注表与 annotation key。
- `score_answer` 拒绝 simulated 行进入真实统计。
- 可计算引用解析率、来源解析率、支持率、部分支持/矛盾/证据不足计数、无引用论断数。

## 3. 哪些结果是真实离线评测

`retrieval-db-dev.json` 来自**真实执行**本地生产检索函数 `searchConversationDocumentChunks`，使用隔离 PostgreSQL 18 数据库。四档深度都实际经过 BM25、Dense、RRF 与 reranker 调用路径。

但数据和模型是明确标记的合成/模拟：

- 100 个合成 chunk，10 个双语查询，金标固定在 chunk 49。
- Embedding 与 Cross-Encoder 是 `r2-synthetic-*` 端点，不是真实模型。
- `fetch` 桩拒绝任何外部网络请求。
- 480 次模拟模型调用，0 次真实外部请求。

因此它是“真实执行了检索代码的离线工程验证”，不是“真实检索质量提升”的证据。50/100 满分是夹具设计使然。

## 4. 哪些数据来自 Mock

- 30 组答案生成：全部来自 `MockProvider`，每行 `simulated=true`。
- 100 次调用：全部模拟，真实付费 0。
- 模拟 usage 估算 310,480 微元 = 0.31048 元；不是供应商账单。
- Mock 答案没有进入 Citation Support 真实指标；`effect_metrics` 全部为 `Not Evaluated`。
- 30 行 `answer-eval-requests-30.jsonl` 是 pending 请求投影，不是模型答案，也不是执行拓扑证据。

## 5. 哪些实验尚未执行

- DeepSeek 真实调用、真实 Pilot、真实 Main。
- 真实模型答案生成。
- 人工原子事实标注与 Citation Support 评分。
- 真实用户文档的入库 → 检索 → 重排 → 引用生成全链路评测。
- 真实 embedding/reranker 服务与生产延迟。
- Reranker 历史 checkpoint 恢复。
- Reranker 4 策略 × 5 seed 训练。
- 任何真实费用账单核对。

## 6. 模型版本与价格核查

2026-10-31 读取官方文档：

- 模型：`deepseek-flash`
- 官方版本：`DeepSeek-V4.1-Flash-1017`
- Base URL：`https://api.deepseek.com`
- 高峰缓存未命中输入：2 元 / 百万 token
- 高峰输出：8 元 / 百万 token
- 缓存命中输入：0.04 元 / 百万 token
- Search / Fetch：独立计费，本轮禁用

官方当前支持 `thinking`、`reasoning_effort`、`temperature`、`top_p`、`max_tokens`、`stream`、`tool_choice`。`deepseek-flash` 在非思考模式下 `top_p` 恒为 1.0，传入值会被忽略；本轮发送 `top_p=1` 仅作为审计字段，不宣称其产生额外控制效果。`temperature=0` 不保证跨后端完全确定。

## 7. 预算控制是否通过

通过离线测试：

- 整组预预留正确：A 组 40,384 微元，B/C 组 80,768 微元。
- 30 组 100 次调用上界 2.0192 元。
- Pilot 0.50 元上限、Main 3.50 元上限、总计划 4.00 元、硬目标 5.00 元均在账本中检查。
- 并发预留只有 1 个成功。
- 超时后预留保持，不自动重发。
- 缺失 usage、模型变化、工具调用、输出超限均停止。
- Mock 运行 30 组 / 100 调用，held=0，实际付费=0。

局限：本地守卫不能保证供应商最终账单不超过 5 元；执行前仍需账户级硬限额和人工核对。

## 8. 当前是否具备真实实验执行条件

**离线准备已完成；真实执行尚未获得授权。**

代码层面已具备：

- 三条件真实节点图与调用次数上限。
- 官方 DeepSeek transport。
- 三重启用门控。
- 预算预预留与异常不重试。
- tokenizer 上界检查与拒绝截断。
- 结果、trace、usage、费用、错误记录。

仍不具备/未确认：

- `live_enabled` 仍为 false。
- 未做官方 tokenizer 与 V4.1 chat framing 的最终对齐确认。
- 未在供应商账户设置硬限额。
- 未人工确认 5 元预算消费。
- 未做真实 Pilot 与账单核对。

## 9. 还需要哪些明确授权

1. 授权把 `research/configs/deepseek-pilot.json` 的 `live_enabled` 改为 true，并记录新配置 hash。
2. 授权使用会话级 `DEEPSEEK_API_KEY` 发起真实请求；密钥不得进入仓库、命令参数或日志。
3. 授权 5 元总预算中的 0.50 元 Pilot 消费；Pilot 核对后再单独授权 Main。
4. 确认官方模型/价格仍为本次核查值，且没有新增计费项。
5. 确认 tokenizer 与 V4.1 服务端 framing 对齐。
6. 在供应商侧设置独立硬限额。
7. 指定人工标注者与盲评流程。

没有上述授权，不自动创建 Key、不充值、不发起 Pilot。

## 10. 测试与检查

| 检查 | 结果 |
|---|---|
| `npx tsc --noEmit --incremental false` | 通过 |
| `npm run lint` | 通过 |
| `npm run test:quality` | 142/142 通过 |
| 检索深度单元测试 | 9/9 通过 |
| PostgreSQL 检索集成测试 | 1/1 通过 |
| Python research tests | 15/15 通过 |
| Python acceptance tests | 23/23 通过 |
| 完整 `npm test` | 317 passed / 4 failed / 20 skipped |
| Dry Run | 30 组、100 请求计划、0 真实调用 |
| Mock Run | 30 组、100 模拟调用、0 真实费用 |
| 历史 artifacts | 未被覆盖；`docs/phase6/artifacts` 未修改 |

完整 `npm test` 的 4 个失败与 R2 无关：`proxy-gateway` 的 Next ESM 解析、`/api/settings` GET/PATCH、`/api/agent/run` 的 `prisma.userBilling.createMany` mock 缺失。没有删除或弱化任何既有质量检查。

## 11. 交付索引

- `docs/research/R2_RETRIEVAL_RESULTS.md`
- `docs/research/R2_RERANKER_RECOVERY.md`
- `docs/research/R2_DEEPSEEK_EXPERIMENT_PLAN.md`
- `docs/research/R2_BUDGET_CONTROL.md`
- `docs/research/R2_FINAL_REPORT.md`
- `docs/research/artifacts/r2/retrieval-db-dev.json`
- `docs/research/artifacts/r2/retrieval-db-dev-metrics.json`
- `docs/research/artifacts/r2/answer-eval-requests-30.jsonl`
- `docs/research/artifacts/r2/offline-run-summary.json`
- `scripts/research/run_answer_experiment.py`
- `scripts/research/experiment_budget.py`
- `scripts/research/prepare_reranker.py`
- `research/configs/deepseek-pilot.json`
- `research/configs/reranker-reconstruction.json`
- `research/requirements-reranker.txt`
- `research/schemas/answer-annotation.schema.json`

## 12. 结论

R2 的离线工程工作已完成到可审计、可复现、可恢复检查点的程度。检索截断问题已修复并用真实数据库执行验证；三条件运行器、Mock Provider、预算守卫、30 组请求与标注结构已就位。真实模型调用、真实答案、人工评分和 reranker 训练均未执行，不能用 Mock 或合成结果替代。

当前停在“真实实验已准备好，但尚未执行”的状态。DeepSeek 调用次数为 0，真实费用为 0 元。
