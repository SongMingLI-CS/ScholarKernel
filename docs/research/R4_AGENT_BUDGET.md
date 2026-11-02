# R4 Agent 任务预算

## 范围

R2 的请求级实验预算不覆盖生产 Agent 的 planner、研究节点、推理、同行评审、工具轮次和 Worker 恢复。本轮在 AI SDK V3 模型边界加入 `budgetLanguageModel`，令这些节点共享一个 Job 级记账状态。

## 配置与持久化

预算策略由服务端 `AGENT_TASK_BUDGET_POLICY` 环境配置提供，客户端不能提交价格表。策略设置 CNY 费率、允许的精确 provider/model、总费用、输入/输出 token 上限、最大模型调用数、工具轮数和外部工具权限。没有 operator 提供的云模型价格时会拒绝启动；不猜价格。无策略的 Ollama 路径采用零成本本地默认值：12 次调用、4 轮工具、64,000 输入、2,048 输出，禁用外部工具。

`AgentJob.runConfig.taskBudget` 在不改数据库 schema 的情况下持久化调用账本。Prisma transaction 对所属 `AgentJob` 行 `FOR UPDATE`，并核对用户、Job 状态、取消位、lease owner 与过期时间，避免并发节点各自通过余额检查。Worker 沿用同一 jobId 和 lease owner。

| 状态 | 含义 | 费用保守处理 |
|---|---|---|
| `reserved` | 已原子预留、尚未标记发送 | 占用最大请求预估费用 |
| `sent` | 即将/已经向 provider 发出 | 网络结果不明确时不自动重试 |
| `completed` | 收到 Usage 并持久结算 | 按实际 provider token usage 计费 |
| `uncertain` | 已可能收费但 usage/结果未知 | 继续持有预留并阻止下一次调用 |
| `not_sent` | 取消发生在 provider 发送前 | 释放预留，不计费用 |

模型输入在发送前按 UTF-8 字节上界估算并增加 framing 余量；输出使用 AI SDK 上限。SDK 自动重试关闭。Usage 缺失、stream 中断或取消发生在发送后时，账本不记为零元，而是将 Job 停在未决状态。Provider 返回的实际 Usage 超出预留或任务上限时，结算实际成本并阻止后续调用。

## 测试与限制

单元测试验证限额、费用预留/结算、重复工具事件、模型流错误和未知 Usage；隔离 PostgreSQL 测试验证并发 reservation 只能有一个成功、取消拒绝新调用、Worker lease 到期后的旧 owner 被 fencing、未决调用不能被新 Worker 重放。全链路 Agent Mock 验证持久任务账本包含两个已完成调用且费用为零。

账本避免本应用内部的并发超额和不安全重试，但不能对网络已发送后崩溃的第三方请求提供 Exactly-Once 保证。云模型生产配置必须由运营者给出完整价格与硬上限；本地默认策略禁用外部搜索，确需启用时也必须显式设置权限。R4 没有新增付费模型调用。
