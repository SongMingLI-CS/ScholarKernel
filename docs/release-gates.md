# 发布验收与回滚

三次决策共用 `npm run release:check`，只读取当前 Git 版本和指定目录中的聚合 JSON，不调用服务、部署或推送。成功为 `eligible-for-review`（退出 0），只表示可交由发布负责人复核；缺件或不符合要求为 `blocked`（1），用法错误或无法生成当前计划为 2。证据来源、批准人身份和真实业务结果必须通过受信系统验明。**JSON 自身不是签名或授权。**

## 从干净检出开始

**先核对文件字节。** 发布标识和迁移账都使用实际文件字节。仓库在 `.gitattributes` 中给锁文件、数据库模型、迁移 SQL、角色授权、容器配置和演练脚本指定 LF。CI 另外启用 `core.autocrlf=true` 检出这些输入，逐个核对 Git 原始内容、模拟检出与本次构建目录。此项不执行迁移或启动容器。

旧 Windows 工作区可能仍保留 CRLF，即使 Git 报告干净也要复核。用 `git ls-files --eol -- package-lock.json prisma/schema.prisma "prisma/migrations/*/migration.sql" scripts/provision-roles.sql Dockerfile docker-compose.yml scripts/ops/rehearse.sh` 检查。正式构建请在独立新检出中确认这些文件为 `i/lf`、`w/lf`。保留旧环境与制品，切勿在待恢复环境中批量改写换行。若已有库的迁移摘要不一致，停止切换，先在隔离副本使用原始发布材料重演恢复，再由数据库负责人核对差异。不要更新已应用的 SQL 或迁移账来消除报错。

1. 使用 Node 22 和锁文件执行 `npm ci`。在仓库外新建私有证据目录，设置 `D` 为绝对路径。运行 `npm run --silent ops:release > "$D/plan.json"`，得到提交号、发布指纹、镜像输入和迁移清单。若手工改过跟踪文件应先中止。PR 的合并预览、合并后的提交和 `git am` 的结果可能是不同提交；**不要互相复用证据**。
2. 从当前提交通过的 GitHub Actions 提取 `release-candidate`，将内含的 `ci.json` 与 `rehearsal.json` 放在目录根层。核对仓库、工作流版本、run ID、触发来源、提交和结果。不要把未受审核的 PR 工作流、截图或本地结果作为放行依据。CI 逐文件核对普通和分权测试，拒绝漏跑、重复、跳过或待办，再检查离线质量、生产构建；后续作业执行独立 Docker 演练。配置检查不产生演练通过记录。详见[运维](operations.md)。
3. 依次执行下表命令。所有报告限定本次提交和指纹，CI 完成时间、演练完成时间和观测窗口均不得来自未来或超过 24 小时。镜像为实际验证的 Docker image ID，不能用 tag、仓库 digest 或新构建的相似镜像代替；如 CI 临时镜像未留存，需在受控环境对拟发布的镜像重新完成相同演练并保留有效报告。

| 指令（前缀均为 `npm run release:check --`） | 新增证据（前置各级也必须满足） | 放行前仍需人工确认 |
|---|---|---|
| `candidate "$D"` | `ci.json`、`rehearsal.json` | 依赖和来源、受限登录、备份还原、Web 切换、消费者恢复、待部署镜像均可追溯 |
| `canary "$D"` | `policy.json`、`staging.json`、`staging-replay.json` | 预发布实测、旧版本可恢复、获得小流量变更授权 |
| `promote "$D"` | `production.json`、`production-replay.json` | 生产小流量完成且晚于预发布，复核线上告警和回切方案后再决定是否全量 |

任务回执索引的迁移、按个人范围回填以及核对方式见[任务恢复](job-recovery.md)。

## 浏览器恢复检查

CI 在生产构建之前以独立的 Next 开发实例运行 `npm run test:e2e -- --config=playwright.recovery.config.ts`。仅在一次性检出中执行。不得含本地环境文件。使用完成迁移、只含合成数据的回环 PostgreSQL `testdb`，显式给出端口、`SCHOLAR_TEST_JOB_BROWSER=1` 和绝对路径 `RUNNER_TEMP`。该实例使用回环端口 55470 和 55471，不复用外部应用。模型由本地流式 HTTP 夹具提供，上传服务交互使用浏览器拦截，禁用外部检索。不得向此环境传入线上配置。

`scripts/acceptance/recovery.ts` 按三个文件和 16 个用例编号复核刷新停止、丢回执、文稿冲突、草稿隔离、下载、备份导入、项目切换和上传恢复。`UX-compact` 在 320、844、820 和 1024 像素宽度下验证输入、导航、文献面板、保存中旋转、单编辑器与文稿关闭。视口回归不代替真机。计费用例 `R5-consent` 要求拒绝确认不提交、报价过期保留输入，`R6-metrics` 要求待核不冒充最终金额且断线不保留旧余额。浏览器响应夹具不能代替受限角色的账本核对或渠道沙箱。每项只允许运行一次，漏项、重复、跳过、预期失败、重试、非 Chromium 和未捕获错误均中止。原始 `recovery.json` 仅存临时目录，`ci.json` 新增 `recovery` 通过数。当前版本的读取器拒绝缺少此项的旧结果。原来的三阶段和 `window/v1` 字段保持不变。回退代码时使用对应提交自己的证据和检查器。

这些回归不证明真实登录、对象存储、供应商、多人协作、生产 Worker 或真实网络已通过。它们各自还需要获授权环境的独立复核，在观测窗口填入对应记录编号。

同一作业先装好与锁文件一致的 Chromium、Firefox 和 WebKit。Chromium 恢复组结束且其开发进程退出后，运行 `npm run test:e2e -- --config=playwright.compat.config.ts`。两组共用回环端口，不并行执行。每组结束后，CI 把该组生成的 `.next/dev` 移至独立临时目录，避免另一组和生产构建读取半写入的路由声明。Firefox 与开启触控的 WebKit 各跑 `UX-compact`、`J1-refresh`、`J2-approval`、`C4-download`、`L2-switch`，分别涵盖工作区可达性、刷新与停止、换轮审批、独立下载和项目切换。CI 从独立的 `compat.json` 按文件、引擎和编号核对 10 次结果，额外记录 `compatibility`。把另一个引擎的同名测试重复两次、仅完成 Chromium 或复用旧摘要都会被拒绝。浏览器引擎与视口模拟不能覆盖实际 iOS 键盘、系统文件选择器和 Android 后台恢复。

## 三个浏览器接续同一份稿件

生产构建后，CI 将静态资源和 public 复制到 standalone 目录，运行 `npm run test:e2e -- --config=playwright.handoff.config.ts`。测试只使用回环 testdb 的 sk_web 和 Redis 14，端口 55475，需显式启用 `SCHOLAR_TEST_HOSTED=1` 与 `SCHOLAR_TEST_HANDOFF=1`，设置绝对路径 `RUNNER_TEMP`。禁止复用已有服务、管理员连接及真实环境文件。应用在启动前核验数据库角色，测试临时生成会话配置。

`C2-handoff` 用 Chromium、WebKit 和 Firefox 分别登录同一合成账户。手机视口断网编辑，桌面先提交，手机重连旧写被拒，用户对照后另存副本，平板重新打开两份稿件。门禁只接收一条独立的首次成功记录，CI 摘要要求 `handoff=1`。缺件、重试或换用其他用例都会阻止候选。原始报告只存临时目录。测试未覆盖真机进程回收、原生客户端及真实移动网络。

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
