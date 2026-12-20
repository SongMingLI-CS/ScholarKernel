# ScholarKernel 值班手册：先区分提交、投递、执行与结算

HTTP 202 表示任务已经受理，不保证 Redis 已经收件，更不代表推理成功。Web 就绪、Worker 可用、队列等待、结算结果要分开看。监控故障不能作为手工重放任务或再次计费的依据。

## 1. 接入与边界

默认不发送遥测，不另开公开端口。Web 与 Worker 分别配置；下例假定**同一网络命名空间**的采集器支持 OTLP/HTTP JSON，容器中的回环地址不代表宿主机。跨主机必须用 HTTPS，采集端仅限运维访问。裸机脚本与容器都须将这些变量注入实际进程。

```sh
OTEL_SERVICE_NAME=scholarkernel
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces
OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics
OTEL_METRIC_EXPORT_INTERVAL=30000
```

- 通用 `OTEL_EXPORTER_OTLP_ENDPOINT` 只作为追踪根地址，自动追加 `/v1/traces`，专用追踪地址优先。**指标必须另设完整地址**，按累计值上报，间隔 5,000–60,000 毫秒；单次导出超时预算 4 秒。设置 `OTEL_SDK_DISABLED=true` 后重启可关闭两者。关闭前通知值班人员，避免将停报误判成业务故障。
- 服务名用固定、无敏感信息的部署名。授权头由密钥系统按信号注入，不要在 URL 中写用户名、密码、查询串或片段。各信号地址不同源时必须移除通用授权头，分别用 OTEL_EXPORTER_OTLP_TRACES_HEADERS 与 OTEL_EXPORTER_OTLP_METRICS_HEADERS。SDK 会合并通用头与专用头，因此共用通用头且地址不同源或无效时，预检报错，运行时停止两个信号的导出。禁用 SDK 自动资源发现和日志上报，不收集命令行、主机名、进程环境、任意框架跨度、异常消息、事件、用户/任务/文档 ID、动态模型名或正文。保留白名单操作、有限结果类别、少量数值与追踪关联 ID。不要开生产 SDK 调试日志。
- 配置预检：`node --import tsx scripts/check-integrations.ts --require=otlp,metrics`。只启用指标则用 `--require=metrics`。检查的是生产配置，不访问任何供应商，不证明数据已入库。
- 采集器将 OTLP 转为经典 Prometheus 直方图和带 `_total` 后缀的计数器。**每个环境独立指标租户**；保留 `service.instance.id` 为唯一 `instance`，不要用统一采集器的抓取地址覆盖它。实例 ID 是每次进程启动随机生成的 UUID，不是业务标识。多环境共用后端时须先给所有选择器加环境过滤，并按环境聚合和关联，防止健康集群掩盖故障集群。
- 时间源须同步。采集器若缓存已消失实例的最后值，应设置不超过 2 分钟的过期时间，并独立监控采集器、出口失败和黑盒探测。不要暴露抓取端到互联网。

## 2. 指标口径与建议目标

以下是初始 **30 天滚动目标**，不是历史达标声明。低流量无分母时显示“无样本”，不要显示为 100%。外部可用性另从可信网络每 30 秒探测一次带部署前缀的 `/api/health/ready`、`/api/health/worker`，计入超时与拒绝连接；服务完全不可达时应用不可能自行上报请求失败。

| 信号 | 口径及使用场景 |
| --- | --- |
| `sk_runtime_up{component}` | Web 或 Worker 进程曾启动采集。单独为 1 不证明依赖正常。 |
| `sk_operation_duration_seconds` | 以 `operation,result,provider` 区分，使用 `_count` 计数、`_bucket` 计算延迟。未知供应商归入 other，非供应商操作为 none。 |
| `web.agent.submit` | 受理可用率 ≥99.5%：ok ÷ (ok + error)。错误含 5xx 与抛错；4xx 为 rejected，429 为 throttled，显式取消为 cancelled，不计入该分母；需另看这些流量。受理成功中 ≥95% 在 1 秒内返回。 |
| `web.ready`、`web.worker` | 应用内探针耗时和结果。外部成功探测次数占计划次数目标各 ≥99.9%。`/live` 只表示 Web 存活，不应触发依赖故障重启风暴。 |
| `agent.dispatch`、`document.dispatch` | BullMQ 投递尝试；文档按批计。deferred 是交由持久化队列对账，可能已送达，不等于任务失败。 |
| `sk_queue_oldest_seconds{queue="agent"或"document"}`、`sk_worker_last_heartbeat_timestamp_seconds` | Worker 仅在成功发布心跳后上报。每个副本测量整个队列，取新鲜副本间的最大值，**不能相加**。统计可执行等待，不含审批、活跃租约和退避。目标：有新鲜样本的分钟中 ≥99% 不超过 300 秒；缺数单独告警。 |
| `sk_queue_oldest_seconds{queue="expired_settlement"}` | 从最早已过期且仍处于 pending、running 或 waiting_approval 的执行期限到数据库当前 UTC 时间的秒数，无此项为零。它衡量过期待结算延迟。采样发生在心跳发布前，不能作为消费者健康证明。 |
| `sk_recovery_abandoned_jobs` | 仍在执行期限内、租约已经到期的 running 作业个数。跨副本取最新样本的最大值。与过期待结算秒数分开观察。 |
| `agent.queue.process`、`document.ingest`、`agent.run` | 投递处理或执行尝试，可能重复、过期或进入重试，不作为终态成功率。追踪中的 document.outcome 标出 retry、stale、ready、failed。 |
| `sk_recovery_rows_total{kind,result}` | 每页实际访问的行数。`processed` 包含并发抢先处理后的无操作，`deferred` 表示本次没能确认处理。跨副本与前排抽样会重复，不能用作独立作业数。 |
| `sk_recovery_wraps_total{kind}`、`sk_recovery_scan_seconds` | 回到第一页次数和每页扫描时间。空页也会回绕。检查 `expired`、`abandoned`、`pending`、`document_expired`、`document_pending` 是否仍在前进。作业每类每页 100 条，文献 200 条，非首页另抽取最早 5 条，按 ID 去重。 |
| `sk_recovery_abandoned_jobs` | 未过执行截止时间但运行租约已失效的作业。与同一实例的最新成功心跳联看。 |
| `sk_agent_settlements_total{result}` | 持久化终态提交后记录。参考目标 completed ÷ (completed + failed + expired) ≥99%，用户取消另计。进程在提交与导出间崩溃可能漏点；对账以数据库和账本为准。 |
| `llm.request`、`retrieval.search` | 前者为已配置模型路由的一次候选调用，流式仅计建流前；后者是单个学术来源的逻辑查询，含缓存和内部重试。均非供应商原始 HTTP 次数；不要以此推算费用。 |
| `retrieval.hybrid`、`retrieval.embedding`、`retrieval.db`、`retrieval.rerank`、`llm.usage` | 检索分段与用量入账耗时。排查慢查询和降级时结合追踪，不把降级成功解释成远端完全可用。 |

示例：受理可用率（错误序列尚未出现时按零计，分母为零则无有效比率）。先在各副本上计算增量，再汇总，避免滚动发布导致计数器重置失真。

```promql
1 - (sum(increase(sk_operation_duration_seconds_count{operation="web.agent.submit",result="error"}[30d])) or vector(0))
  / sum(increase(sk_operation_duration_seconds_count{operation="web.agent.submit",result=~"ok|error"}[30d]))
```

## 3. 告警和处置次序

[规则文件](../scripts/ops/alerts/scholarkernel.rules.yml)按 30 秒评估。部署时把它加入 Prometheus 的 rule_files；检查名称、标签、1 秒桶以及终态计数器在**实际后端**完全匹配，再接到已获准的通知渠道。page 要求立即排查；warning 需要跟踪趋势。队列阈值与默认的 `SK_MAX_QUEUE_AGE_SECONDS=300` 一致，改动时同步修改规则和测试。

| 告警 | 先查什么，何时恢复 |
| --- | --- |
| ScholarTelemetryMissing / ScholarHeartbeatMissing | 先看同一环境的两个独立探针及采集器接收/拒绝量。检查 SDK 开关、HTTPS、凭据、时钟；用 `npm run ops:worker-health` 确认活跃副本、心跳秒数。若 Web 正常但 Worker 失联，核对 Worker 数据库角色、Redis 与消费者是否暂停。恢复以连续新鲜心跳和真实探针为准，不只看进程 PID。 |
| ScholarQueueOverdue / ScholarDispatchDeferred | 先区分 agent、document 和 expired_settlement。后者核对过期扫描、账本与未释放预留，不要重放模型。检查 Redis 连接、数据库可用性、租约回收和定时对账；仅上游有余量且数据库连接预算充足时逐步扩容。不要清空 Redis、重置租约或绕过幂等键。确认投递恢复、积压持续下降且没有重复结算。 |
| ScholarSubmitBurn / ScholarSubmitSlow | 5 分钟与 1 小时同时超过 14 倍错误预算且短窗样本 ≥50，或成功受理 1 秒达标率低。关联最近发布、鉴权/限流变化、连接池等待与 SQL 延迟。优先按既定流程停止扩大发布、回退兼容应用；不可擅自回滚数据库或重发用户请求。 |
| ScholarProviderDegraded | 按固定 provider 查看 error 与 throttled；核对限额、超时和熔断。只允许切换到组织已授权的候选，不重放已开始输出的流，不把私有文档发给未授权服务。恢复后检查失败率和付费账本。 |
| ScholarAbandonedLeases | 最近 90 秒有心跳的实例持续 3 分钟看到失租积压。检查 Worker 续租、数据库时钟、回收代次及重新投递。待新鲜实例都报告消退再解除。 |
| ScholarRecoveryDeferred | 同类 5 分钟内至少 3 条延后且持续 1 分钟。对照扫描耗时、回绕数和队列年龄，检查数据库及 Redis。不要跳过代次校验或手工重复结算。 |
| ScholarAgentSettlementFailures | 核对失败与超时是否同步升高，结合处理尝试、队列年龄和上游状态定位。用受控审计流程比较账本与数据库终态，区分用户取消与真正失败；未查清前不手工补扣。 |

## 4. 离线验收与上线证据

```sh
npm test -- src/lib/ops/__tests__/observability.test.ts
cd scripts/ops/alerts
promtool check rules scholarkernel.rules.yml
promtool test rules scholarkernel.test.yml
```

测试通过临时回环端口接收真实 SDK 的 JSON，验证仅指标与指标加追踪两种配置、关闭刷新、未知供应商合并及敏感字段过滤。规则测试使用合成时间序列，覆盖副本过期、故障恢复、低流量、限流与取消干扰。它们不证明外部采集器、Prometheus 标签转换或告警通知已经联通。

上线前在获准的隔离环境以无敏感内容的合成样本确认：两个组件均有独立实例、从受理到消费有可关联的追踪、停报能触发且恢复能解除告警。记录提交号、环境、UTC 时间、去标识化查询结果、告警触发和解除时间及复核人。生产故障演练、真实付费调用和对外通知须另行批准。
