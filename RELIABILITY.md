# Agent Worker 接管与协作副本

## 从已有租约版本切换到新写入协议

1. 暂停新任务、续跑、文献导入、充值和协作写入。先保留旧执行器排空，核查等待审批和暂存结果。已发出的供应商请求需要独立确认。可在获准的维护视图按下表计数。若身份只能看到部分租户，零行不能证明全局排空。

   ```sql
   SELECT status, count(*) AS jobs,
          count(*) FILTER (WHERE "pendingResult" IS NOT NULL) AS staged
   FROM "AgentJob" WHERE status IN ('pending','running','waiting_approval')
   GROUP BY status;
   SELECT status, count(*) FROM "LibraryDocument"
   WHERE status IN ('queued','processing') GROUP BY status;
   ```

2. 等旧版结算完暂存稿。无法排空时先停止切换，核对任务、已发生用量、对象与回调并备份，禁止改写暂存 JSON 以绕过校验。停旧 Web、Worker、协作及维护写入，备份数据库、对象和对应密钥版本，在独立库验证可恢复。
3. 由迁移身份执行 `npm run db:migrate`。按次序核对 `20261220060000_canvas_receipts`、`20261220061000_page_basis`、`20261220100000_metering` 和 `20261220110000_call_output_limits`。在匹配的检出中生成 Prisma 客户端，执行[分权授权](scripts/provision-roles.sql)，核对向量索引与运行身份。普通角色不得代行迁移。
4. 启动同版 Worker、Web、协作，保证计费模式、定价版本和向量空间一致。用合成身份验证丢回包恢复、跨版本冲突、撤权、引用、一次关账及对象清理。默认保持收费和收款关闭。浏览器旧标签页先保护草稿，再刷新，缺版本写入 428 时不得用最新版本强行重写。
5. 回退先停新写入并保留已发生用量的结算、入账回调和必要的只读操作。排空所有新协议作业后，仅切到已验证兼容的版本。老执行器不理解调用回执、普通写冲突和项目证据清单时必须维持停写，先在独立库恢复演练并核对增量。不要倒删审计、删除新表、清空队列或把旧程序直接连到现有写库。

## 接管和手动续跑

- 接管在同一 `executionAttempt` 增加 `workerGeneration`，手动续跑另开轮次，重新生成另建任务。用户断网时优先查询原任务和 SSE 序号。明确拒绝无需盲目重试。同一提交最多发三次，只有幂等键和原始请求体相同才可重发。遵守 `Retry-After`，过长等待进入暂停。
- 无法确认的旧直答、评审或重新绑定的证据返回 `EvidenceChanged`。有项目依赖时，`project_evidence:v1` 按初始顺序保存文档、片段、向量版本及内容摘要，恢复、续跑和最终提交前检查资料和权限。空清单同样有含义。核对当前资料后另建任务，不能自动替换引用。`UnverifiedCompletion` 表示缺少受支持的暂存完成凭据或输出无效。此时原轮次按已记录用量关账，不把未验证的回答公开为正式稿，也不自动重做。已提交历史结果保持原状。
- 有效暂存的 `completionVersion=1` 由正常完成的执行器写入，仅用于内部交接。纯结算路径在暂停新收费时仍能继续，无需再次调用模型。另见[计量及付款手册](docs/billing-recovery.md)。
- 每类作业按到期时间及 ID 排序，每轮最多读取 100 条主分页，已有游标时加读最早 5 条并去重。成功换代后立刻尝试通知新代次。首批连续投递失败不阻塞后页。游标属于进程，重启从头开始，数据库条件和租约继续决定能否执行。文献处理采用独立游标。告警处置见[值班手册](docs/observability.md)。

## 升级顺序

首次从没有租约的版本升级时，安排维护窗口。暂停新提交和续跑，停止旧 Worker 接单并等待在途任务退出；同时停止可能执行内联任务的旧 Web 和旧协作进程。完成数据库备份后执行 `npm run db:migrate`，再按部署说明配置新版本的角色授权。不要同时运行新旧执行器：旧进程写入时不会校验租约，数据库无法保证它不再调用外部服务。

启动新版前，由有权跨租户审计的运维角色检查旧任务数量，无需读取提示词：

```sql
SELECT count(*) AS unleased_running
FROM "AgentJob"
WHERE status = 'running' AND "workerLeaseUntil" IS NULL
  AND "executionDeadline" > (clock_timestamp() AT TIME ZONE 'UTC');
```

正常排空后应为零。若仍有记录，**仅在确认所有旧执行器已停止、排查过未完成步骤的外部副作用并允许重试后**，可以把确认可重试的旧流式任务标记为租约已过期，再启动新版本。以下示例只处理指定任务，替换单个 ID 后执行：

```sql
UPDATE "AgentJob"
SET "workerLeaseUntil" = clock_timestamp() AT TIME ZONE 'UTC'
WHERE id = '<确认可重试的任务 ID>' AND status = 'running'
  AND "workerLeaseUntil" IS NULL AND "executionDeadline" > (clock_timestamp() AT TIME ZONE 'UTC')
  AND "runConfig" IS NOT NULL AND provider IS NOT NULL;
```

不确定时不执行该更新。未获租约的旧任务默认等执行窗口过期后按超时结算。等待人工批准的任务不属于无人续租的运行任务。新版 Worker、Web 和协作服务都升级完毕后再恢复入口。

## 运行语义

- Agent Worker 使用 PostgreSQL 时间发放 30 秒租约，运行时约每 8 秒续租，且不能越过执行截止时间。每个 Worker 启动时及每 10 秒扫描一次，超时、失联和待投递任务各处理最多 100 个。服务健康且没有积压时，失联任务通常在最后一次续租后约 30–40 秒重新入队；这不是完成时间或延迟保证。
- 接管只递增 `workerGeneration`，保留计费尝试 `executionAttempt`、额度预留、事件序号、已完成检查点和原截止时间。新队列 ID 不受旧 BullMQ 锁影响。旧进程不能再发布事件、修改步骤、挂起审批或提交最终结果。截止时间已过的任务走超时结算，不自动延长。
- 通过完成与证据校验的检查点可复用；已发出、但结果尚未写入检查点的外部请求仍可能重试并产生真实用量。此机制不保证第三方服务恰好调用一次。接入有外部写入的工具时，需由工具提供稳定的业务幂等键和结果查询能力。
- 协作进程共享 PostgreSQL 与票据密钥。首次加载只生成一份 Yjs 初始状态。每次保存先锁定文档行，再把本地更新与最新快照合并，原子写入 Markdown 和历史版本。跨副本同步通过已提交快照完成；保存防抖默认 1.2 秒、持续编辑最长约 6 秒，数据库通知触发按需同步，每个活跃房间每秒复核一次。光标和在线状态只在当前副本内传播。
- 连接建立、消息批次、保存和轮询均检查权限。每个批次用一次查询复核全室收发双方，不缓存已完成的允许结果。撤权通过提交后通知触发；丢失通知时，即使客户端空闲，也会在下一轮权限检查时移出房间。检查异常时关闭相关连接，不继续广播；重新连接后从已提交版本恢复。已发送到客户端的内容无法收回。数据库延迟和连接池拥塞会影响撤权与同步时间，应按实际在线房间数监控和压测。详见[协作鉴权和降级验证](docs/collaboration-authorization.md)。

## 模型完成后，结算或写回失败怎么办

升级到 `20261213110000_agent_finalization` 时，先暂停旧版 Web 写入、排空全部旧 Worker，再执行迁移、更新 Prisma 客户端并切换到新版。旧消费者不识别待结算结果，不能混跑。回退前同样要先排空待结算任务，不要强制清除暂存结果或手工释放余额预留。

1. 模型正常返回后，先将完成标记、脱敏后的回答、节点、来源及引用检查摘要保存到租户内的 `AgentJob.pendingResult`。它不通过任务详情、事件流或队列元数据公开。此时公开的 `result` 仍为空，余额预留仍在。相同代次重复提交以第一次暂存的值为准，迟到的步骤、审批、进度和失败写入均被拒绝。
2. 结算事务按原计费尝试核对用量，一次提交账本、消息、Canvas、公开结果、唯一终态事件及暂存清理。事务中任何一步失败都会回滚整次写回。对暂存及结算这两个幂等数据库操作各最多尝试三次，间隔 50 和 100 毫秒；不在该重试中调用模型。结算指标仅在事务提交后记录，指标或 Redis 快速通知丢失时以 PostgreSQL 的账本与事件为准。
3. 快速重试耗尽后停止续租。若暂存已提交，接管者只做结算与写回，不再请求模型。若用户取消或原截止时间先到，丢弃未发布的回答，按已记录用量结算。某个任务的过期结算或租约回收出错，不会中止同轮其他任务的投递；失败的行留待下轮复核。
4. 这不是外部调用的恰好一次保证。模型返回到**第一次成功暂存**之间仍有故障窗口，未写入数据库的响应可能需要重新请求。若数据库持续故障，任务需等数据库恢复后才能继续结算或超时处理。

用迁移角色只读检查待处理数量和最早截止时间，无需读取回答内容：

```sql
SELECT status, count(*) AS awaiting_settlement, min("executionDeadline") AS earliest_deadline
FROM "AgentJob" WHERE "pendingResult" IS NOT NULL GROUP BY status;
```

## 隔离验证

使用专用测试库和空闲 Redis 测试库，设置 `DATABASE_URL`、`DIRECT_URL`、`ENCRYPTION_SECRET`、`SCHOLAR_TEST_JOB_DB=1`、`SCHOLAR_TEST_AGENT_REDIS_URL` 后执行：

```sh
npm run db:migrate
npm test -- --maxWorkers=1 --minWorkers=1 \
  src/lib/__tests__/agent-worker-postgres.test.ts \
  src/lib/__tests__/agent-job-resume-postgres.test.ts \
  src/lib/__tests__/agent-job-postgres.test.ts \
  src/lib/__tests__/collaboration-replicas-postgres.test.ts \
  src/lib/billing/__tests__/ledger-postgres.test.ts
```

测试对子进程持有的真实数据库租约发送 SIGKILL，手动提前租约到期时间以缩短等待，使用真实 BullMQ 消费接管任务和模拟模型输出；另测同一预留只结算一次。协作测试在同一 Node 进程内启动两个独立 WebSocket 服务端和两个真实客户端，检查并发编辑、版本合并及空闲撤权。未模拟跨机房延迟或付费调用。


`agent-worker-postgres.test.ts` 还会在真实余额和账本更新后注入三次事务失败，验证回滚后无已发布内容，两个并发扫描器接管后只出现一次扣款、一份 Canvas 和一个完成事件；另测取消、超时清理及某条过期记录失败时其他任务仍可投递。受限运行角色的待结算隔离验证见 [租户隔离说明](docs/tenant-isolation.md)。
