# R2 DeepSeek 三条件答案评测计划

> 后续授权更新（2026-10-31）：本文原先记录离线预案。用户随后明确授权仅 1 个任务×3 条件、最多 10 次调用、0.50 元上限；该 Pilot 已完成并停止，剩余 27 组未执行。Usage 为 4,443 输入 + 2,121 输出 tokens；按高峰价保守估算 0.025854 元，账单未核对。人工效果指标仍 Not Evaluated。当前结果以 [R2 最终报告](R2_FINAL_REPORT.md) 和 [Pilot 证据](artifacts/r2/pilot-summary.json) 为准；原 5 元/Main 计划不代表消费授权。


日期：2026-10-31。离线初版 `66069e6` 完成时实际调用为 0；此后的单任务授权 Pilot 见顶部更新。Live Mode 默认禁用，且需要三重门控。

## 1. 官方核查

正式执行前必须再次读取以下官方页面；若模型、版本、价格、工具支持或参数语义变化，停止执行并要求重新确认。

- 模型与价格：<https://api-docs.deepseek.com/zh-cn/quick_start/pricing/>
- 思考模式：<https://api-docs.deepseek.com/zh-cn/guides/thinking_mode>
- Chat Completions API：<https://api-docs.deepseek.com/zh-cn/api/create-chat-completion>
- Token 用量与官方 tokenizer：<https://api-docs.deepseek.com/zh-cn/quick_start/token_usage>

2026-10-31 核查结果：

| 项 | 当前值 |
|---|---|
| Provider | `deepseek` |
| Base URL | `https://api.deepseek.com` |
| Model ID | `deepseek-flash` |
| 官方对应版本 | `DeepSeek-V4.1-Flash-1017` |
| 上下文长度 | 1M |
| 最大输出 | 384K |
| 高峰输入（缓存未命中） | 2 元 / 百万 token |
| 高峰输入（缓存命中） | 0.04 元 / 百万 token |
| 高峰输出 | 8 元 / 百万 token |
| 空闲价格 | 高峰的一半；周末/法定节假日全天按空闲价 |
| Search / Fetch | 独立计费；本轮禁用 |

预算一律按高峰、全部输入缓存未命中计算，不使用空闲折扣或缓存命中假设。

## 2. API 参数支持与真实含义

| 参数 | 本轮值 | 官方语义与本轮处理 |
|---|---|---|
| `thinking` | `{"type":"disabled"}` | 支持。默认其实是思考模式，因此必须显式关闭；对象设置优先于 `reasoning_effort` |
| `reasoning_effort` | `"none"` | 支持；`none` 表示关闭思考。与显式 `thinking.disabled` 同时发送，避免默认开启 |
| `temperature` | `0` | 非思考模式支持；思考模式下会被忽略。本轮非思考，记录为实际请求值 |
| `top_p` | `1` | 支持；`deepseek-flash` 非思考模式恒为 1.0，传入值被忽略。不宣称它产生了额外控制效果 |
| `max_tokens` | `1024` | Chat API 的字段名是 `max_tokens`，不是 `max_output_tokens` |
| `stream` | `false` | 非流式 |
| `tools` | 不发送 | 不暴露任何服务端工具 |
| `tool_choice` | `"none"` | 禁止工具调用；出现 `tool_calls` 会终止该组并保留预算占用 |
| `max_input_tokens_per_call` | 6000 | 由本地官方 tokenizer + 保守上界在请求前检查；超限拒绝，不静默截断证据 |

`thinking` 与 `reasoning_effort` 同时发送不是“假装字段生效”：前者显式关闭思考，后者是同一模式的兼容控制；官方说明两者同时提供时 `thinking` 优先。

## 3. 冻结配置

配置文件：`research/configs/deepseek-pilot.json`。不包含任何真实 API Key。使用 JSON 而不是 YAML，是为了让运行器在没有 PyYAML 依赖的情况下也能逐字节冻结和 hash；字段与任务书中的 YAML 预设一一对应。

```json
{
  "provider": "deepseek",
  "base_url": "https://api.deepseek.com",
  "model": "deepseek-flash",
  "expected_version": "DeepSeek-V4.1-Flash-1017",
  "reasoning_effort": "none",
  "thinking": {"type": "disabled"},
  "temperature": 0,
  "effective_top_p": 1,
  "max_input_tokens_per_call": 6000,
  "max_output_tokens_per_call": 1024,
  "stream": false,
  "external_web_search": false,
  "external_fetch": false,
  "parallel_experiment_requests": 1,
  "request_timeout_seconds": 120,
  "automatic_paid_retry": false,
  "live_enabled": false,
  "require_explicit_execution_authorization": true,
  "max_groups": 30,
  "call_limits": {
    "single-agent": 2,
    "multi-agent-no-collaboration": 4,
    "collaborative-multi-agent": 4
  }
}
```

`live_enabled=false` 是当前冻结状态。把它改成 `true` 本身就是一次需要人工确认的配置变更，不能由运行器自动完成。

## 4. 任务数据

| 项 | 值 |
|---|---|
| 固定任务集 | `docs/acceptance/fixtures/citation-support-v1.jsonl` |
| 任务数 | 10 个 SciFact dev claim/evidence |
| 任务 ID | `scifact-dev-3/5/42/48/49/50/51/53/54/56` |
| 条件数 | 3 |
| 新实验组数 | 10 × 3 = 30 |
| 历史请求文件 | `docs/phase6/artifacts/answer-eval-requests.jsonl`，20 行（10 × 2） |
| 新请求文件 | `docs/research/artifacts/r2/answer-eval-requests-30.jsonl`，30 行 |
| 任务集 canonical LF SHA-256 | `76948ca51d1b024dd6fe08d503b93c64de3bb69bef0e4f6d647352ca7073d338` |
| 新请求文件 SHA-256（LF） | `d18df8593bc19a696a4bedf6fc97ad0f915f40af7f65b07183e6ffa00a345c17` |

历史 20 行没有被修改或覆盖。新 30 行是**新生成的 pending 请求**，不是“找回的历史 30 行”，也不包含任何答案。请求文件只是题面/source 投影；真实拓扑由 Experiment Runner 的节点图执行，不能靠改 prompt 里的角色名冒充。

## 5. 三个条件

| 条件 | 实际节点图 | 每任务模型调用上限 |
|---|---|---:|
| A：Single-Agent | `analyst → answer` | 2 |
| B：Multi-Agent Without Collaboration | `analyst`、`checker`、`reviewer` 三者互不共享中间消息 → `answer` 接收三者输出 | 4 |
| C：Collaborative Multi-Agent | `analyst → checker(共享 analyst) → reviewer(共享 analyst+checker) → answer(共享三者)` | 4 |

每个节点的 `messages`、共享父节点、prompt hash、request hash、响应、token usage、估算费用和延迟都会写入结果。B 与 C 的差异不是角色名，而是真实的中间消息可见性：B 的分析节点收到的 `shared_agent_messages` 为空；C 的后继节点会收到前序节点的实际输出。

调用次数不同，因此不能声称三个条件的计算预算完全相等。若要比较“相同 token 预算下的 Agent 收益”，需要另建严格等预算对照，本轮不做。

## 6. 公平性约束

三种条件固定：

- 同一 provider、模型 ID 与官方版本。
- 同一 10 个任务、同一 claim、同一检索快照。
- 同一可用黄金证据与同一 source 列表。
- 同一总体上下文信息（证据正文、题面、引用格式）。
- 同一评分协议与人工标注字段。
- 同一 temperature/top_p/max_tokens/非思考模式。

报告必须同时给出每条件实际调用次数、token 用量、估算费用和时延；不得把 Mock 的 simulated usage 当作真实模型用量。

## 7. 运行器

`scripts/research/run_answer_experiment.py` 支持三种模式：

| 模式 | 行为 | 本轮状态 |
|---|---|---|
| Dry Run | 读取 fixture、检查 token 上界、生成 30 组共 100 条请求计划；不创建 provider | 已执行 |
| Mock Mode | 使用 `MockProvider`，执行真实节点图与预算账本；所有输出标记 `simulated=true` | 已执行 30 组 / 100 调用 |
| Live Mode | 使用官方 `/chat/completions`；需要 `live_enabled=true`、`--live-authorized`、`DEEPSEEK_API_KEY` 三者同时满足 | **未执行**，配置仍为 false |

Live transport 不自动重试。超时、网络中断、无法解析响应、缺失 usage、模型变化、意外工具调用、token 超限都会终止该组并保留预算占用，后续不会自动重发。

运行器在任何 provider 调用之前做整轮 preflight：按 `tasks × 拓扑节点数` 计算每条件与总计最坏费用，若超过所选 phase 上限或 4.00 元计划上限，直接拒绝。10 个任务放入 0.50 元 Pilot 会在第一次请求前失败，不会先花掉前几组再停。

## 8. 产物

每个运行目录包含：

- `manifest.json`：配置、taskset hash、检索快照 hash、prompt hash、topology hash、tokenizer hash、mode、transport、manifest hash。
- `budget.sqlite`：组级预留、调用级 in-flight/completed/uncertain 状态、请求与响应。
- `results.jsonl`：每组答案、节点 trace、来源、usage、估算费用、时延、失败状态。
- `annotations.jsonl`：盲化标注表，`claims=[]`、`annotation_status=pending`。
- `annotation-key.json`：盲 ID 到 task/condition 的映射，评分者默认不看的键。
- `budget-summary.json`：held/spent/actual paid/billing status。
- `dry-run.json`（仅 Dry Run）：100 条请求计划。

模拟运行的 `actual_paid_cost_cny` 为 0；Live 运行的 `actual_paid_cost_cny` 为 `null`，只记录估算费用，直到供应商账单可核对。任何 simulated 行都不能进入真实指标。

## 9. Citation Support 人工评测

每条最终答案拆成原子事实论断，逐条标注：

- `supported`
- `partially_supported`
- `contradicted`
- `insufficient_evidence`

并记录引用 token、source ID、原始证据文本、可解析引用率、完全支持比例、部分支持比例、矛盾比例、证据不足比例、无引用论断数、无法解析来源数。评分者尽量看不到 condition；保存原始评分与分歧。

只有真实答案和人工标注都存在时，才计算真实效果指标。没有它们时，所有效果指标为 **Not Evaluated**。不得用黄金证据直接填写模型答案得分。

样本只有 10 个任务，应使用配对逐任务分析，报告每任务 delta 与描述性汇总；不夸大统计代表性。该批任务是 Answer Grounding Pilot，不等于完整 Academic RAG（文档入库 → 检索 → 重排 → 引用生成）的端到端能力证明。

## 10. 真实执行前的检查清单

- [ ] 再次读取官方模型、价格、参数文档，确认仍是 `deepseek-flash` / `DeepSeek-V4.1-Flash-1017` 与 2/8 元高峰价。
- [ ] 确认没有新增计费项（Search/Fetch/其他工具）。
- [ ] 确认 tokenizer 与 V4.1 chat framing 对齐；当前 tokenizer 是官方 V4 demo，尚未证明与 V4.1 服务端 framing 完全一致。
- [ ] 在供应商账户设置独立硬限额；本地预算守卫不能替代账户级限额。
- [ ] 人工确认 5 元总预算和 4 元计划消费；本轮没有授权。
- [ ] 把 `live_enabled` 显式改为 true，并记录配置 hash。
- [ ] 使用单独的 `--live-authorized` 和会话级 `DEEPSEEK_API_KEY`，密钥不写入仓库、不进入命令参数或日志。
- [ ] 先跑 pilot，核对真实 usage/model/system_fingerprint/账单，再决定是否跑 main。
- [ ] 任何模型版本、价格、usage 或工具行为异常立即停止，不扩充预算、不自动重试。

在这些条件满足前，当前状态是“离线已准备好，真实实验未执行”。

## 已执行授权的附加约束

通用离线配置保持禁用 Live。此次授权另设独立的 0.50 元、3 组上限配置，运行时强制 `task_limit=1`、`phase=pilot` 和固定 `work/r2-authorized-one-task-pilot` 检查点目录；不能通过换输出目录绕过同一账本。非该范围的 Main 或第二个任务在发送请求前拒绝。

`--key-stdin` 通过不回显输入临时读取凭据；重定向被拒绝，HTTP 错误正文不进入日志，未设置自动重试。十次调用已经完成，当前授权不再允许新的一轮付费执行。所有三组结果都等待人工标注；引用支持率没有自动填分。

## Pilot 人工标注与评分入口

先仅向标注者提供 `artifacts/r2/pilot-annotations.jsonl`，不提供条件映射或 Agent trace。逐条填写 `annotator_id`、原子事实 `claims`、每个 claim 的 `support_label`、引用标注对象 `citations[{token,source_id,evidence_relation,evidence_span}]`，核查分歧后将状态改为 complete 或 adjudicated。不要修改 answer 或原始 sources。

完成之后运行 `python scripts/research/score_blind_pilot.py --results <pilot-results.jsonl> --annotations <completed-human-annotations.jsonl> --key <pilot-annotation-key.json> --output <new-human-scores.json>`。当前真实标注仍 pending，评分器会拒绝它；没有自动生成真人标签，也没有真实效果分数。
