# 发布验收与回滚

三次决策共用 `npm run release:check`，只读取当前 Git 版本和指定目录中的聚合 JSON，不调用服务、部署或推送。成功为 `eligible-for-review`（退出 0），只表示可交由发布负责人复核；缺件或不符合要求为 `blocked`（1），用法错误或无法生成当前计划为 2。证据来源、批准人身份和真实业务结果必须通过受信系统验明。**JSON 自身不是签名或授权。**

## 从干净检出开始

1. 使用 Node 22 和锁文件执行 `npm ci`。在仓库外新建私有证据目录，设置 `D` 为绝对路径。运行 `npm run --silent ops:release > "$D/plan.json"`，得到提交号、发布指纹、镜像输入和迁移清单。若手工改过跟踪文件应先中止。PR 的合并预览、合并后的提交和 `git am` 的结果可能是不同提交；**不要互相复用证据**。
2. 从当前提交通过的 GitHub Actions 提取 `release-candidate`，将内含的 `ci.json` 与 `rehearsal.json` 放在目录根层。核对仓库、工作流版本、run ID、触发来源、提交和结果。不要把未受审核的 PR 工作流、截图或本地结果作为放行依据。CI 逐文件核对普通和分权测试，拒绝漏跑、重复、跳过或待办，再检查离线质量、生产构建；后续作业执行独立 Docker 演练。配置检查不产生演练通过记录。详见[运维](operations.md)。
3. 依次执行下表命令。所有报告限定本次提交和指纹，CI 完成时间、演练完成时间和观测窗口均不得来自未来或超过 24 小时。镜像为实际验证的 Docker image ID，不能用 tag、仓库 digest 或新构建的相似镜像代替；如 CI 临时镜像未留存，需在受控环境对拟发布的镜像重新完成相同演练并保留有效报告。

| 指令（前缀均为 `npm run release:check --`） | 新增证据（前置各级也必须满足） | 放行前仍需人工确认 |
|---|---|---|
| `candidate "$D"` | `ci.json`、`rehearsal.json` | 依赖和来源、受限登录、备份还原、Web 切换、消费者恢复、待部署镜像均可追溯 |
| `canary "$D"` | `policy.json`、`staging.json`、`staging-replay.json` | 预发布实测、旧版本可恢复、获得小流量变更授权 |
| `promote "$D"` | `production.json`、`production-replay.json` | 生产小流量完成且晚于预发布，复核线上告警和回切方案后再决定是否全量 |

## 预先确定判据

`policy.json` 为审批后锁定的下列对象，**不要照抄数值**。数字由负责人按该服务和目标环境在采样前批准，时间均用 UTC ISO 8601（Z）。`revision` 是本次提交，`releaseId` 见计划；`rollbackRevision` 是另一个经过验证的 40 位提交。文档中的占位字符串故意不符合校验要求，缺值就停止。

```json
{
  "schema":"scholarkernel.policy/v1",
  "revision":"<本次提交>", "releaseId":"<sha256:...>",
  "approval":"<审批记录编号>", "approvedAt":"<采样前 UTC 时间>",
  "rollbackRevision":"<回滚提交>",
  "minRequests":2000, "minDurationMs":1800000,
  "maxErrorRate":0.002, "maxAgentP95Ms":30000,
  "maxRpoMs":60000, "maxRtoMs":900000
}
```

对原始策略文件执行 `shasum -a 256 "$D/policy.json"`，结果加 `sha256:` 前缀作为 `policySha256`。审批记录与文件摘要应独立留档。规定负载、并发、语料、计数器和时间边界。窗口请求总数包括失败和超时，不要按结果抽样。RPO 是实测可恢复点与切换时刻的时间差，RTO 是从宣布恢复到业务验证通过的时长，均以毫秒计。

## 观测与复核

每个环境写一份同结构的 `staging.json` 或 `production.json`。取与演练相同的三个镜像 ID、预先批准的回滚版本、每个观测窗口的实测数量和恢复数据。不要为生成证据擅自对生产做破坏演练；在隔离副本上用当前备份与版本验证切回，保留受审计记录。所有 `verified` 键都要提供实际复核通过的记录编号，限 3–128 位字母、数字、点、冒号、下划线、连字符，以字母或数字开头。不填原始日志、密钥、网址或个人身份。

```json
{
  "schema":"scholarkernel.window/v1", "environment":"staging",
  "revision":"<本次提交>", "releaseId":"<sha256:...>",
  "policySha256":"<sha256:...>",
  "images":{"web":"<sha256:...>","worker":"<sha256:...>","migrate":"<sha256:...>"},
  "start":"<窗口开始 UTC>", "end":"<窗口结束 UTC>",
  "requests":0, "errors":0, "rollbackRevision":"<回滚提交>", "rpoMs":0, "rtoMs":0,
  "verified":{"browser":"","providers":"","iam":"","retention":"","telemetry":"",
    "queue":"","backup":"","restore":"","rollback":"","review":""}
}
```

复核顺序：浏览器关键路径、启用供应商逐项实测、身份与最小权限、保留和对象删除、OTLP 采集与告警、队列接管，再核验备份、隔离恢复和切回记录，最后记录复核结论。未启用的外部能力也要在同一记录中说明配置范围，并确认不存在意外外发。见[外部联调](external-integrations.md)、[可观测性](observability.md)、[数据生命周期](data-lifecycle.md)。

以获授权且完成独立人审的中英文采样，按[回放规范](../evals/README.md)将每行 `release` 设置为 Git 提交，`environment` 设置为对应环境。只把聚合报告放进证据目录，不提交原始输入。例如：

```bash
node --import tsx evals/replay.ts /private/staging.jsonl > "$D/staging-replay.json"
npm run release:check -- canary "$D"
# 仅在另行获准并完成小流量观察后
node --import tsx evals/replay.ts /private/production.jsonl > "$D/production-replay.json"
npm run release:check -- promote "$D"
```

报告必须覆盖窗口内两种语言和三种任务的 6 个独立分组。每组至少 100 条、两篇论文，引用整答及引用键支持率均 ≥98%，原始规划合法率 ≥99%，审稿结构完整率 ≥98%；六组服务端执行 P95 分别满足批准的时限。用逐项回放结果，不能用固定样例、检索合成基准或服务健康响应替代。代码复算汇总比例与时序，不证明采样代表性或人审质量。

## 停止与回滚

- 任何门槛未满足，先停止扩大流量。若发现权限错配、重复扣费、泄露或删除风险，立即暂停相关入口与任务分发，按获批应急程序隔离影响范围。保留请求计数、账本和备份证据，勿删除源库或盲目重放。
- 本轮有迁移及新增授权。先备份并排空旧消费者，新旧 Worker 不混跑。重新授权并确认 `ops:recovery` 通过，再启用消费者。首次没有历史 release plan 时按不兼容升级处理。**不要仅切回旧镜像就宣称完成回滚**。
- 按独立恢复库核对迁移校验和、角色、向量索引、回滚版本、未结算任务、对象引用及变更窗口内新增数据；涉及增量写入须先核对回放和账本去重。恢复点或时限超标则继续阻断，提交人工处置。最终切换、恢复写入和结束事件都需独立审批。
