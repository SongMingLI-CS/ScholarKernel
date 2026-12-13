# ScholarKernel 发布、恢复与维护

## 固定候选版本

下面的命令只检查本地版本、备份或隔离演练，不推送镜像、不切换生产流量。版本计划、真实 CI、Docker 演练和目标环境验收是四类不同证据。候选、灰度和全量的放行规则见[发布验收](release-gates.md)。

用干净 Git 检出和 Node 22，先运行 `npm ci`，再在仓库外新建受限目录：

```sh
umask 077
D=$(mktemp -d)
npm run --silent ops:release > "$D/plan.json"
# 如果已有上一版同格式、来源可信的计划，比较迁移与授权变化：
npm run --silent ops:release -- --previous "$PREVIOUS_PLAN" > "$D/transition.json"
```

- 计划记录完整 Git 提交、发布指纹、Node/pgvector/Redis 镜像清单摘要、npm 锁文件摘要、迁移逐项 SHA-256、Prisma 模型及角色授权摘要。提交有未提交修改、构建输入有额外文件、基础镜像未锁定或 npm 包缺少官方仓库地址及 SHA-512 时中止。不要把输出重定向到源目录。计划的 `planned` 状态不是发布许可。
- 容器以白名单限制上下文，禁用安装脚本。迁移镜像包含 Prisma CLI 与迁移；Worker 使用生产依赖，Web 使用 standalone，运行进程为非 root 且根文件系统只读。运行目录只开放必要的临时写入点，不把应用日志目录当持久审计存储。基础镜像摘要取自 Docker Hub 的 [Node](https://hub.docker.com/_/node)、[Redis](https://hub.docker.com/_/redis) 与 [pgvector](https://hub.docker.com/r/pgvector/pgvector) 清单；更新时核对上游和目标架构后提交新摘要，重新演练。不要在构建参数传密钥。Node 基础镜像及包锁定并不等于 apt 仓库快照锁定或最终镜像逐位可重现，放行依据是实际检验过的镜像 ID。
- 旧迁移消失、改写或插入旧历史会拒绝比较，不能靠覆盖校验和处理。新增迁移、模型或角色变化时，`drain-before-migration` 表示先停写、排空 Worker、暂停维护和旧协作实例，再按下节备份、迁移、重授与验证。无这类变化时，`rolling-after-compatibility-review` 仍要求人工确认队列协议、加密信封、客户端和配置兼容。无可信上一版证据，按不兼容处理。不要让新旧 Worker 同时处理不兼容的消息。

## 先做隔离演练

在 Linux 的**干净检出**中使用 Node 22、Bash、OpenSSL、Docker Compose v2.26+。完整演练需要本机 Docker Engine（`/var/run/docker.sock`）、BuildKit、镜像和 npm 仓库访问权限。不要在生产宿主机上运行。构建上下文只放可入镜像的文件，不要混入备份、凭据、日志或私有样本。

```sh
npm run ops:rehearse -- --config-only
SK_REHEARSAL_REPORT="$D/rehearsal.json" npm run ops:rehearse
npm run --silent ops:release -- --verify-report "$D/rehearsal.json"
```

第一条演练命令只让 Compose 解析随机生成的配置，检查三种数据库身份、权限凭据隔离、仅回环端口及 Web 动态端口；不需要 Docker 守护进程。不要把 `docker compose config` 原始输出贴到日志或工单。

完整演练使用独立随机项目名、空卷、临时口令，不读取部署用的 .env。流程：构建 → PostgreSQL/pgvector 与 Redis 健康 → 迁移和角色授权 → 清理任务 → 双 Web、双 Worker → 备份到新库并核验标记与 HNSW → 停一台 Web 检查存活副本 → 重启并重新探测。随后停掉两个 Worker，最多等待 45 秒，要求两个 Web 的 `/api/health/worker` 都明确返回 503 unavailable，而 `/api/health/ready` 保持 200；重启两个 Worker 后检查恢复。网络连接失败不能当作预期的 503。退出时清理**该临时项目**的容器、卷和临时文件；本机镜像/构建缓存保留。如宿主机异常中断，先核对项目及卷归属，切勿清理其他环境。

构建后读取三份镜像元数据，核对执行用户、启动命令、Git 标签、发布指纹和镜像 ID，启动后及故障恢复后再次比对实际运行副本。只有全流程及清理完成后才写 `scholarkernel.rehearsal/v1` 报告；输出必须是未占用的绝对路径。配置检查、缺少 Docker、运行失败都不生成通过报告。核验拒绝错版、缺项、重复镜像及未来或超过 24 小时的记录。报告不是数字签名，须另核实 CI 来源。若发布需要不同的构建时前缀、协作地址或平台，必须对拟发布的实际镜像重新演练，不能复用默认镜像的成绩。

每个 Web 探测阶段预热一次，再以 4 并发请求 40 次只读 `/api/health/ready`，任意失败即中止，输出样本数与 p95（毫秒）。也可单独执行 `NEXT_PUBLIC_BASE_PATH=/scholar node scripts/ops/probe-replicas.mjs 3001 3002`。该工具只访问回环端口，不跟随跳转。探测只覆盖 Web、Postgres、Redis，不代表模型响应、业务吞吐、负载均衡切流或 Worker 任务成功。在目标预发布环境另用合成租户核验真实排队、故障恢复、计费幂等、代理分流、导出与对象访问，记录镜像摘要、吞吐/p95、错误率、队列深度及恢复时间；未经验证不得视为线上验收。

## 上线前和发布顺序

1. 复制 `.env.example` 到受限配置位置（权限 0600，不入版本库）。在部署者环境执行 `npm run ops:check`，只读配置，不连接外部服务。错误仅显示变量/检查名。三条连接必须指向同一个**实际**数据库，账号各异；离线检查只能比较 URL 用户和库名，不验证主机映射、授权和密码。第三方配置另见 [外部服务](external-integrations.md)。
2. Compose 内网默认 PostgreSQL 地址为 `scholarkernel-db:5432/scholarkernel`，初始管理员为 `scholarkernel`，密码由 `POSTGRES_PASSWORD` 提供。生产使用专用表所有者的直连 `MIGRATION_DATABASE_URL`（仅迁移进程）；`DATABASE_URL` 供 Web 和协作，`WORKER_DATABASE_URL` 供 Worker 与维护。不同角色即使使用同一连接池也必须保留登录身份。Compose 解析时即要求三个地址，不再回退。仅在隔离开发库中使用 `npm run dev` 和 `npm run worker`，可保留单登录开发配置。不要将完整管理配置注入非 Compose 的运行进程，应只发放其角色的 `DATABASE_URL` 及必要凭据。Redis 内网为 `REDIS_URL=redis://redis:6379`；跨主机时使用受控网络、TLS 和凭据。
3. 显式启用认证（多用户设 `AUTH_SINGLE_USER=0`），`AUTH_SECRET` 和 `ENCRYPTION_SECRET` 使用不同的高熵随机值，至少 32 字符，单用户另设 `AUTH_SESSION_SECRET`。按实际拓扑设置 `TRUSTED_PROXY_HOPS`：无代理设 0（IP 回退为 unknown，共用 IP 桶）；正数仅在验证入口覆盖伪造转发头、禁止绕过代理直连后使用，同时设 `SK_PROXY_REWRITES_FORWARDED=1` 确认。该变量本身不会配置代理。构建与运行的 `NEXT_PUBLIC_BASE_PATH` 必须相同。
4. 按数据库预算约束 `所有实例数 × 每进程 DATABASE_POOL_MAX + 迁移/维护/管理预留 < max_connections`，分别计入 Web、Worker 和协作进程，另为每个协作实例的 LISTEN 通知预留独立直连会话。按成本和延迟定 `AGENT_WORKER_CONCURRENCY`（1–128）与每分钟各类上限（1–10000）。不要在多副本环境开启 `AGENT_INLINE_EXECUTION=1`。验证边缘超时、SSE 和 WebSocket 转发，监控拒绝请求、队列积压和连接池等待。
5. 先备份，再在迁移进程执行 `npm run db:migrate`。它在 deploy 前拦截常见自动生成的 HNSW 删除语句，之后通过 pg_catalog 确认 `DocumentChunk.embedding` 的单列、非部分、可用 HNSW 余弦索引。静态检查不是完整 SQL 解析器；仍须人工审查迁移，不要用 db push 替代迁移。异常时停止发布，核查 pgvector 扩展、原始迁移和索引定义，修复后执行 `npm run db:verify-vector`。
6. DBA 预先建立两个独立、无继承特权的 LOGIN，按 [租户边界](tenant-isolation.md) 授权。每次升级后重新执行授权脚本并复核新表、视图及授权。此版本新增 Worker 专属 DocumentIngestCheckpoint 读写权限、Web 专属 sk_document_editors 函数权限，缺少任一项会阻止对应进程启动。使用 Compose 管理的空库时，可先执行下面命令，**在 migrate 后、授权前**由 DBA 以安全方式创建登录角色。使用独立托管库时改用相应的安全管理通道。未通过授权检查不得启动运行进程。

```sh
docker compose --profile maintenance build migrate worker maintenance scholarkernel-web
docker compose up -d --wait scholarkernel-db redis
docker compose run --rm --no-deps migrate
# DBA 创建 sk_web 和 sk_worker 后再继续，不把口令拼入命令或日志。
docker compose exec -T scholarkernel-db psql -X -U scholarkernel -d scholarkernel \
  -v ON_ERROR_STOP=1 -v app_role=sk_web -v worker_role=sk_worker < scripts/provision-roles.sql
docker compose up -d --no-deps --wait worker scholarkernel-web
```

Web 默认绑定 127.0.0.1:3001。多副本需 `SK_WEB_PORT=` 为空以分配动态端口，结合服务发现和反向代理，不可重复占用固定端口。滚动发布先等新实例 ready 再引流，旧实例摘流、排空任务并优雅关闭；Compose 自身不提供跨主机高可用。

## 恢复验收与切换顺序

1. 首次部署或不兼容升级在封闭网络完成。按计划保存上一版提交、镜像 ID、角色配置、下游凭据版本与数据库、对象存储、密钥一致的恢复点。还原到独立库，不覆盖原库。在目标隔离环境预建与备份一致的角色、扩展支持和权限。旧备份应用旧版本的恢复校验，验证之后才在副本上试跑新迁移。
2. 运行 `npm run ops:recovery` 前，通过受控环境注入三条**直连恢复库**的连接串，登录身份互异、同一主机及端口，仅允许 sslmode 查询参数。显式设 `SK_RESTORE_DATABASE=sk_restore` 或 `sk_restore_<小写字母、数字、下划线>`，`SK_RESTORE_MARKER` 为备份前记录的随机标记（16–100 位字母、数字、下划线或连字符）。仅用于预先设置了 `public.sk_restore_marker(id text primary key)` 单条标记的演练备份，未设置时不能事后补造标记。真实备份若没有标记，需由 DBA 在独立恢复副本上按受控业务记录另行验证，不据此写入生产库。
3. 恢复命令只开只读事务，检查实际库名和三种登录、标记、每条有效迁移的完成状态和 SHA-256、向量索引、角色授权，以及无租户上下文时对话和设置不可见。任何失败禁止切换。该检查不能代替实际解密、对象版本、账本、业务样本和恢复时间验证。另检查 [OTLP 采集与告警](observability.md)，核实预先批准的 RTO/RPO。
4. 兼容升级先启新 Worker 和协作实例，确认消费者心跳及实际任务，再加入小流量 Web，确认登录、写入、任务、文献导入和账本对账；逐批摘除旧实例。若协议不兼容，须先完成停写与排空。Web 就绪不能代替消费者或端到端成功。故障时停止扩大流量；只有确认双向兼容才回退镜像，否则隔离新写入、恢复独立副本，核对账本和待处理任务，获批准后再切换。不自动执行降级 SQL。

## 生产运行时保护

- 裸机必须显式设 `NODE_ENV=production`，Compose 已固定设置。部署配置文件与运行配置分开，尤其不要让自动加载的 .env 带入 `DIRECT_URL`、`MIGRATION_DATABASE_URL`、`WORKER_DATABASE_URL` 或 `POSTGRES_PASSWORD`。可在无 .env 的单独运行目录启动；命令行脚本也可设置 `DOTENV_CONFIG_PATH=/dev/null` 并由进程管理器注入必需项。生产 Web 另需 `REDIS_URL`，不能内联执行任务。
- Web、协作、Worker 和维护脚本启动时按实际数据库连接检查 current_user、session_user、RLS、生效权限及角色归属。超级用户、BYPASSRLS、表所有者、具有创建权限、成员继承、错误角色或混用登录均拒绝；Web 就绪探针再次校验。注意：数据库故障也会阻止启动，应先恢复依赖，不要临时放宽权限。预发布可设 `SK_REQUIRE_SPLIT_ROLES=1` 提前演练，生产不能关闭。
- 限流在生产强制使用 Redis 的共享窗口。连接失败、超时或熔断期间，受限请求返回 503 和 Retry-After: 5；只有确认超额才返回 429。避免故障时靠扩容重置额度。开发默认保留进程内窗口，预发布可设 `RATE_LIMIT_REQUIRE_REDIS=1` 模拟生产。应对 Redis 故障和 503 警报，修复后核验全局上限。

## 区分 Web 和 Worker 健康

- `/api/health/live` 只反映 Web 存活。生产 `/api/health/ready` 检查 Web 的实际 PostgreSQL 权限与 Redis；所有 Worker 停止时仍可保持 200。单独监控 `/api/health/worker`，只返回 `{"status":"ready"}`（200）或 `{"status":"unavailable"}`（503）。配置了 base path 时在路径前加同一前缀。不要将 Worker 故障作为重启所有 Web 的条件。
- 每个 Worker 每 5 秒检查 Agent 与文档两个消费者的运行、暂停和普通/阻塞连接状态，并从受限的队列元数据视图读取最老待分发任务年龄。成功才写入独立的 Redis 心跳。正常停机会撤销心跳，异常退出约 20 秒后过期。时间以 Redis 为准。不同环境使用独立的 Redis 实例或数据库；`SK_WORKER_HEALTH_NAMESPACE` 可额外区分健康记录，同一部署 Web 与 Worker 保持一致。命名空间不会隔离业务队列。
- 在受控运维环境运行 `npm run ops:worker-health`，输出活动副本数、最新心跳距今秒数、`oldestAgentSeconds` 与 `oldestDocumentSeconds`（无可执行任务时为 0）。统计 pending 且未过截止时间的任务从最近一次状态更新时间算起；文档只计已到重试时间的 queued 项，从更新或恢复可执行时间中较晚者算起。等待人工审批、执行中和仍在退避的工作不计入。无有效心跳、Redis 故障或任一队列等待超过 `SK_MAX_QUEUE_AGE_SECONDS`（默认 300，范围 1–86400）时，聚合探针返回 503，命令非零退出。先看副本数、积压和数据库/Redis 可用性，再核对授权、消费者错误与上游延迟。心跳不等于某项任务已成功完成，仍需端到端验收。
- Compose 单容器健康检查执行 `npm run ops:worker-health -- --self` 的等价命令，只看本副本心跳，不能被其他副本掩盖，也不会因积压重启仍在工作的实例。默认使用容器主机名与 PID 1 标识。裸机、自定义 init 或多进程管理器须为每个 Worker 和它自己的检查命令配置相同且在集群内唯一的 `SK_WORKER_INSTANCE_ID`。多副本共享的 .env 里不要硬编码实例标识。
- 测试使用隔离回环数据库。完成全量迁移和分权后，用两个非特权登录分别绑定测试进程的 `DATABASE_URL` 和 `WORKER_DATABASE_URL`，设置 `SCHOLAR_TEST_RLS=1` 运行 `npm test -- src/lib/ops/__tests__/runtime-role-postgres.test.ts src/lib/auth/__tests__/tenant-roles-postgres.test.ts`。该测试会写入合成数据，不能指向业务库。另在独立 Redis 测试库设置 `SCHOLAR_TEST_REDIS_URL` 后执行 `npm test -- src/lib/ops/__tests__/worker-health.test.ts`。

## 保留清理与对象重试

只启用一个调度器。清理按各组织**正数**保留天数执行，作用于过期稿件、终态任务和无近期编辑/消息的对话。删除不可逆；先在恢复库验证策略和备份。对象删除意图与业务删记录同事务提交，外部删除失败时保留意图；每轮按键分页，失败项不会阻塞后页。对象键必须唯一、不可复用，存储端删除必须幂等。非零退出或 `pendingObjectDeletions` 大于 0 应告警，检查存储授权、保留锁与连通性后重试，不要直接清队列表。

- `npm run cleanup:retention` 和 `docker compose --profile maintenance run --no-deps --rm maintenance` 默认只预览。复核范围和恢复能力并获批准后才用 `npm run cleanup:retention -- --apply`，或 `docker compose --profile maintenance run --no-deps --rm maintenance node --import tsx scripts/cleanup-retention.ts --apply`。预览与实际执行间策略可能变化；非零状态暂停后续自动操作并复查。详见[数据生命周期](data-lifecycle.md)。
- 裸机模板：[service](../scripts/ops/systemd/scholarkernel-retention.service) 与 [timer](../scripts/ops/systemd/scholarkernel-retention.timer)。模板会实际执行 `--apply`，启用前务必确认授权。默认每日 UTC 03:15 后随机错峰 0–10 分钟，停机期间漏跑会补跑。先调整账户、目录、Node 22 路径，安装依赖并生成 Prisma 客户端。受限的 `/etc/scholarkernel/maintenance.env` 里只放 Worker 角色的 `DATABASE_URL` 和所需存储配置，不含所有者凭据。先手工验证单次执行，再安装到 /etc/systemd/system，执行 `systemctl daemon-reload` 与 `systemctl enable --now scholarkernel-retention.timer`。用 `systemctl list-timers` 和 `journalctl -u scholarkernel-retention.service` 验证。模板不会自行安装或启动。

## 密钥轮换与回滚

- 本地密钥先保留可解密的备份，在密钥管理系统保留旧版本。预先使所有实例能读取新旧版本，再切换写入版本：配置新的 `ENCRYPTION_KEY_VERSION`、`ENCRYPTION_SECRET`，原版本放进 `ENCRYPTION_PREVIOUS_KEYS` 的 JSON 映射；无版本旧密文对应 v1。不要复用版本号。远程 KMS 先在隔离环境验证旧密文能解封，尤其不要直接用同一提供商的新 key ID 覆盖唯一旧配置。
- 在独立 Worker 环境（只给 Worker 登录身份）依次执行 `npm run rotate:keys -- --verify`、经批准后 `npm run rotate:keys -- --apply`、再次 `npm run rotate:keys -- --verify`。Compose 可用 `docker compose --profile maintenance run --no-deps --rm maintenance npm run rotate:keys -- --verify`。默认只读；检查需要解密，远程 KMS 可能产生请求与费用。旧版记录 pending 会使检查非零退出。应用时先校验重加密后可解密，再以原密文作并发检查并写审计；重复执行跳过已完成项。冲突或失败保留旧密钥，排障后重新验证。**新写入已切换、所有副本兼容、pending/conflicts 均为 0、备份恢复验证通过**后才可从在线配置移除旧版本；历史备份密钥按保留策略归档。
- 发布前保存上一版镜像摘要、迁移状态、受保护的数据库备份（如 `pg_dump -Fc`）、对象版本与密钥版本。将备份用 `pg_restore --exit-on-error` 恢复至**独立新库**，预置角色和扩展支持，验证关键行、权限、向量索引和解密，记录恢复时长及允许丢失的数据窗口。若新旧 schema 兼容，优先摘流回退镜像；否则暂停写入与消费者，在隔离网络核对恢复库、对象版本、账本和待处理任务，确认切换点后再切 DSN。不得覆盖唯一生产库、盲目重放旧队列或重复结算。
