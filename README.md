# ScholarKernel Web

ScholarKernel 提供学术对话、多模型调用、项目文献检索和可协作的文稿。普通会话由应用服务写入 PostgreSQL。仅本机文本模式使用浏览器内存，刷新会丢失未下载的内容。

**产品主仓库**：[SongMingLI-CS/ScholarKernel](https://github.com/SongMingLI-CS/ScholarKernel)

## 先做发布验收

[发布验收与回滚](docs/release-gates.md)定义候选版、预发布和生产小流量三个阶段。使用干净 Git 检出运行 `npm run ops:release` 生成当前版本计划，`npm run release:check -- candidate "$D"` 检查证据目录中的 CI 和独立 Docker 演练报告。缺少证据时命令会阻断；本地回归通过不是生产发布许可。当前完成范围和未验收项见 [PROGRESS.md](PROGRESS.md)。

**升级前请先读[兼容与回退顺序](RELIABILITY.md)和[计量及付款手册](docs/billing-recovery.md)。** 暂停新写入，排空旧任务，备份并验证恢复，再迁移、重新授权和切换进程。旧客户端普通保存缺少所见版本会收到 428。新版默认暂停托管收费任务和新充值，两项独立控制。定期清理仍默认只预演，备份恢复与预演核对后才为获批任务传入 `--apply`。

## 部署与升级

需要 Node.js 22、PostgreSQL（安装 pgvector）和 Redis 7。升级前先备份数据库、对象存储和密钥版本，按[任务与协作恢复说明](RELIABILITY.md)排空旧 Agent、文献 Worker 和协作进程。旧文献消费者没有代次检查，不要与新版同时消费同一队列。不要跨 PostgreSQL 大版本挂载数据卷。下面的命令配合[部署与恢复手册](docs/operations.md)使用。

生产配置分三份，指向同一个数据库：`MIGRATION_DATABASE_URL` 使用迁移所有者直连，`DATABASE_URL` 使用 Web / 协作角色，`WORKER_DATABASE_URL` 使用 Worker / 维护角色。先由管理员创建两个无特权 LOGIN。迁移后、开放流量前用所有者执行[分权脚本](scripts/provision-roles.sql)；已有账号升级也要重跑授权脚本，新增的保留策略锁函数、文献检查点表和协作鉴权函数不继承此前的授权。生产进程启动时会核验实际连接角色与关键表权限，发现缺少授权、运行角色错配或残留管理连接串时拒绝启动。不要把含全部密钥和所有者凭据的环境文件带到自建的运行时进程。

```bash
cp -n .env.example .env  # 已有配置时保留原文件
chmod 600 .env
# 填写 POSTGRES_PASSWORD、三条数据库连接串、Redis、登录模式和可信代理跳数。
# 为 AUTH_SECRET 和 ENCRYPTION_SECRET 分别生成随机值，切勿共用。
openssl rand -base64 32
npm ci
npm run ops:check
# 隔离环境示例。受控部署应使用已演练的同一批镜像，不用重新构建的镜像代替。
plan=$(npm run --silent ops:release) || exit 1
export SK_RELEASE_REVISION=$(node -p 'JSON.parse(process.argv[1]).revision' "$plan")
export SK_RELEASE_ID=$(node -p 'JSON.parse(process.argv[1]).releaseId' "$plan")
docker compose --profile maintenance build migrate worker maintenance scholarkernel-web
docker compose up -d --wait scholarkernel-db redis
docker compose run --rm --no-deps migrate
# 在这个数据库创建专用 sk_web、sk_worker LOGIN（仅首次，口令单独配置）
docker compose exec -T scholarkernel-db psql -X -v ON_ERROR_STOP=1 \
  -U scholarkernel -d scholarkernel -v app_role=sk_web -v worker_role=sk_worker \
  < scripts/provision-roles.sql
docker compose up -d --no-deps --wait worker scholarkernel-web
docker compose ps -a
# 若构建前已设置 NEXT_PUBLIC_COLLAB_URL，再启动协作进程
docker compose --profile collaboration up -d --no-deps --build collaboration
```

仅当 `migrate` 和授权步骤均成功后才启动 Web 和 Worker。默认 Web 绑定 `127.0.0.1:3001`，Redis 开启 AOF 和 noeviction。按需用 `docker compose up -d --scale worker=2` 扩容。限制数据库、Redis 和容器端口仅供内网使用。

- Web：`/api/health/live` 用于存活检查，`/api/health/ready` 用于流量就绪检查。生产模式要求通过实际数据库角色校验并能访问 Redis。
- 消费者：独立检查 `/api/health/worker`。没有有效心跳、共享队列状态不可读或可执行积压超过阈值时返回 503。此时不强制 Web 下线，用户仍可访问其他可用功能。使用 `npm run ops:worker-health` 查看活跃实例数、最老可执行任务等待时间及超限标记。默认每 5 秒更新，心跳有效 20 秒；不是任务完成或零积压保证。部署与故障演练见[运维手册](docs/operations.md)。

非 Compose 部署在独立迁移进程执行 `npm run db:migrate`，同时检查迁移 SQL 和 HNSW 索引状态。只在开发时回退到 `DIRECT_URL` 或 `DATABASE_URL`。Web、Worker 各自只接收本角色的 `DATABASE_URL`。每个进程的池上限 `DATABASE_POOL_MAX=5`，空闲和建连超时分别为 `DATABASE_POOL_IDLE_MS=30000`、`DATABASE_POOL_TIMEOUT_MS=5000`。按副本总数为数据库预留连接。PG 扩展、全文索引、触发器、RLS 均在迁移中。Prisma 无法表示向量余弦 HNSW，检查自动生成的 SQL 并保留 `DocumentChunk_embedding_idx`，不要用 `db push` 替代迁移。

```bash
npm ci
npm run db:migrate
# 管理员在此处按 docs/tenant-isolation.md 执行角色授权
npm run build
mkdir -p .next/standalone/.next/static .next/standalone/public
cp -R .next/static/. .next/standalone/.next/static/
cp -R public/. .next/standalone/public/
NEXT_MANUAL_SIG_HANDLE=1 node .next/standalone/server.js
# 单独启动；将 Worker 专用 DSN 绑定为该进程的 DATABASE_URL
npm run worker
npm run collab  # 用 Web 角色，COLLAB_PORT 默认 1234，公网通过 WSS 反向代理
```

## 开发和验收

本地将共享变量放入 `.env`，运行迁移后分别启动 `npm run dev` 和 `npm run worker`。仅私有开发环境支持 `AGENT_INLINE_EXECUTION=1`。常用配置见 [.env.example](.env.example)，计费开关与文件托管开关见下文。不要提交真实凭据。

```bash
# 使用专用的测试数据库和独立 Redis 编号，先部署迁移
SCHOLAR_TEST_JOB_DB=1 SCHOLAR_TEST_REDIS_URL=redis://127.0.0.1:6379/5 SCHOLAR_TEST_AGENT_REDIS_URL=redis://127.0.0.1:6379/3 npm test
npm run lint
npm run build
npm run eval
npm run eval:retrieval
# 针对已启动的隔离 Hosted 实例、协作服务、Worker 和可用的测试桶，需预装 Playwright Chromium
PLAYWRIGHT_BASE_URL=http://127.0.0.1:3001 NEXT_PUBLIC_BASE_PATH=/scholar SCHOLAR_TEST_HOSTED=1 SCHOLAR_TEST_COLLAB=1 SCHOLAR_TEST_LIBRARY=1 npm run test:e2e -- e2e/hosted-identity.spec.ts
# 仅用回环地址和一次性 Hosted 库，需同时具备 Playwright 的 Chromium、Firefox 与 WebKit
PLAYWRIGHT_BASE_URL=http://127.0.0.1:3001 NEXT_PUBLIC_BASE_PATH=/scholar SCHOLAR_TEST_HOSTED=1 SCHOLAR_TEST_HANDOFF=1 npm run test:e2e -- e2e/hosted-handoff.spec.ts --retries=0
```

GitHub Actions 在主分支推送或 PR 时运行。普通集成测试使用一次性测试库；另建两套非特权登录，设置 `SCHOLAR_TEST_RLS=1`，单独运行租户边界、运行身份、协作撤权和数据生命周期四组测试。完整文件列表见 [CI](.github/workflows/ci.yml) 的 `RESTRICTED_SUITES`，手动复测见[租户隔离说明](docs/tenant-isolation.md)。

[外部服务预检与联调](docs/external-integrations.md)列出各服务的实际验收项。例如 `node --import tsx scripts/check-integrations.ts --require=github,s3,models` 只检查配置，不发起登录、计费或推理请求。

CI 将离线学术回归结果输出到 `evals/reports/`。样本覆盖引用证据匹配、规划器解析、审稿分歧和双栏公式文本。新增双语检索基准检查两种语言的 Recall@5、nDCG@5 和 MRR。结果只衡量固定用例，不能代表线上质量和时延。[学术质量验证](evals/README.md)说明如何使用开放中英文论文进行字段核验，以及如何区分固定样本与真实模型评测。

## 登录和入口流量

| 模式 | 启用条件和行为 |
|---|---|
| 单人 | 设置 `AUTH_PASSWORD` 且 `AUTH_SINGLE_USER` 未设为 0。保留 `AUTH_USER_ID`（默认 primary_user）以及密码登录，关闭注册和第三方登录。 |
| 多用户 | 显式设 `AUTH_SINGLE_USER=0`，或未配置单人密码且启用 Hosted 或 OAuth。POST `/api/auth/register`、`/api/auth/login` 接收 email 和 password。邮箱去空白转小写，密码至少 12 字符，含字母和数字，最多 72 个 UTF-8 字节。新建及重复注册统一返回 202。 |
| 本地开放 | 未配置上述模式时沿用匿名账号，仅用于可信私网。可设 `PROXY_ACCESS_TOKEN` 限制代理。登录模式下代理校验会话。 |

公开部署使用 HTTPS，入口覆盖不可信的 Host 和转发头。设置独立的 `AUTH_SECRET`，会话兼容旧 `AUTH_SESSION_SECRET`。按需配置 `GITHUB_ID + GITHUB_SECRET`、`GOOGLE_ID + GOOGLE_SECRET` 或 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`。回调地址使用 `AUTH_URL` 加 `/callback/github`、`/callback/google` 或 `/callback/oidc`。SAML 需经 OIDC 联邦网关。Hosted 下可设正整数 `HOSTED_SIGNUP_GRANT_MICRO_USD`，与创建用户同事务发放一次。

`TRUSTED_PROXY_HOPS=0` 忽略转发头，所有未知 IP 共用限额。可信代理固定追加来源地址且禁止绕过代理时，可设置 1–32，从 X-Forwarded-For 右侧计数。以 IP、账号、组织及登录邮箱分别限流。每分钟默认额度为 proxy 60、agent 180、parse 15、checkout 10、register 5、login 10，变量为大写组名加 `_RATE_LIMIT_PER_MIN`。超限返回 429 和 Retry-After、X-RateLimit-Limit、X-RateLimit-Remaining。生产 Web 必须配置 `REDIS_URL`。运行时 Redis 不可用或共享额度无法确认时，受限接口返回 503 和 `Retry-After: 5`，不再按进程分别放行。只有非生产环境默认回退到进程内滑窗；预发布环境可设置 `RATE_LIMIT_REQUIRE_REDIS=1` 强制拒绝式降级。

## 数据隔离和密钥

每个用户自动创建个人组织及工作区。多用户模式下 `GET /api/organizations` 列出自身成员关系，POST 提交 `{"name":"课题组"}` 创建团队和工作区。所有者用 PATCH 提交 `organizationId` 和以下任一组字段。
- `userId`、`role` 用于调整团队成员。支持 admin、researcher、viewer 和 remove。设为 owner 时仅允许转让给已有成员，原所有者转为 admin。个人组织禁止添加成员。
- `allowedProviders`、`retentionDays` 用于修改该组织策略。空列表允许全部模型供应商，null 关闭过期清理。个人任务仍归入个人组织。加入团队不会自动共享个人对话、文献或额度。

团队事务通过 `withOrganization` 校验成员权限，个人事务从已认证身份设置事务级组织上下文。Worker 先从受限视图获取任务元数据，再进入单个组织读取业务内容。RLS 与路由层授权共同生效，不能将表所有者、超级用户或 BYPASSRLS 角色用作运行时账号。身份目录、个人账单与团队资源的边界见[租户隔离说明](docs/tenant-isolation.md)。

Hosted 的供应商密钥仅从服务端读取。私有账号设置使用随机数据密钥及 AES-GCM 信封加密。生产必须提供 `ENCRYPTION_SECRET`（兼容 `DATABASE_ENCRYPTION_KEY`）。本地轮换时将旧版本和对应主密钥写入 `ENCRYPTION_PREVIOUS_KEYS` JSON，更新 `ENCRYPTION_KEY_VERSION` 与主密钥，使用维护角色执行 `npm run rotate:keys -- --verify` 只读预检，确认备份可用后再运行 `npm run rotate:keys -- --apply`。验证全部重写且旧备份可恢复后再退役旧密钥。也可设置 `KMS_PROVIDER` 为 aws、gcp 或 vault，凭据及密钥名见配置模板。更换远端密钥名之前先用原配置解密迁移，保留原密钥访问权限。

按组织配置 `allowedProviders` 和 `retentionDays`。用 Worker 身份运行 `npm run cleanup:retention` 仅预演；经批准的定时任务使用 `npm run cleanup:retention -- --apply` 分批清理并重试对象删除。启用 Compose profile 不会创建定时任务。命令、策略变更与失败恢复见[数据生命周期](docs/data-lifecycle.md)。导出与删除入口位于侧栏，活动任务或团队所有权会阻止删除。审计日志保留。第三方推理、检索、版面解析和向量接口会收到对应内容，应先核对供应商数据使用条款。

## 文献库、模型和观测

- 对象存储使用 `S3_BUCKET` 和可选 S3/R2 端点。配置桶 CORS 仅允许应用域的 PUT、Content-Type 与 If-None-Match。上传签名有效 5 分钟，单文件最多 50 MiB。部署 HTTPS 时使用 HTTPS 对象端点。
- 设置 `LAYOUT_PARSER_URL` 接入版面服务，失败降级本地解析。无可靠坐标时只展示原文。向量接口 `EMBEDDING_API_URL` 需返回 1536 维，未配置时用本地特征哈希。Web 与 Worker 须配置相同的向量端点、模型及 `EMBEDDING_MODEL_VERSION`；同名模型更换权重时更新该版本。仅匹配当前向量空间的片段参与向量排序。旧版未标记文献仍可按全文检索；重建相应索引前不使用其旧向量。项目精排默认为本地词法，只有设置 `PROJECT_RERANK_PROVIDER=cohere` 或 `bge-http` 才选择外部精排。组织有非空模型供应商限制时，项目文献改走本地解析、向量和精排，不外发至辅助服务；不等于禁用获准的模型调用。在文献库输入比较问题后检索，可复制最多 60 篇的 Markdown 方法对比表，方法、数据集、指标和局限均摘录自召回片段，保留各自位置。未检出不等于论文未报告，请逐项返回原文核对。可用 `SCHOLARLY_SEARCH=0` 关闭 Agent 额外的 OpenAlex、Semantic Scholar、arXiv、Crossref 聚合。
- 文献导入先领取数据库租约，按输入内容和向量版本复用已提交的批次检查点；只在完整入库事务提交后开放新片段。硬中断后可以换代接管；正在进行但尚未写入检查点的请求可能重复调用。详见[文献导入与恢复](docs/document-ingestion.md)。
- 项目问答跳过纯问候等无需检索的轮次，常规问题最多取 8 篇，比较和综述最多取 16 篇；实际证据同时受 6,000 个 UTF-16 码元及约 3,072 个估算 token 限制，这不是计费口径。向量服务故障时可降级为全文检索；用户取消、权限和数据库错误不能当作供应商降级。详见[质量验证](evals/README.md)。
- `LLM_MODEL_ROUTES` 是按角色列出候选模型的 JSON。配置 planner、query_rewrite、reasoning、peer_review、direct_chat，主凭据用对应 `_API_KEY`，路由可用 `_API_KEYS` 逗号列表轮询。429、5xx 在流建立前可切换备选，熔断状态按进程维护。
- 设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 或 `OTEL_EXPORTER_OTLP_ENDPOINT` 开启追踪；指标另设完整的 `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`。见[可观测性和告警](docs/observability.md)。Web、Worker 使用一致的采集端配置，按需设置 `OTEL_SERVICE_NAME` 和导出鉴权头。协同画布需在构建前设置 `NEXT_PUBLIC_COLLAB_URL`，与 Web 共享签名密钥和数据库。文档通过 PostgreSQL 中的 Yjs 快照跨副本同步；光标和在线状态仍仅在单个进程内广播。批量校验当前房间成员，数据库提交后的通知仅用于触发复核，断开通知时仍会轮询。见[协作鉴权](docs/collaboration-authorization.md)和[恢复边界](RELIABILITY.md)。

## 技术栈

Next.js 16 · React 19 · Prisma · Zustand · Vercel AI SDK · Tailwind 4

## Learning Studio 连接

接收端设置 `SCHOLAR_BRIDGE_TOKEN`（独立随机密钥）、`AUTH_USER_ID`（接收账号），可选
`SCHOLAR_DEFAULT_MODEL`（学习对话默认 DeepSeek 模型）。Learning Studio 设置相同的
`SCHOLAR_KERNEL_BRIDGE_TOKEN`，以及公开的 `SCHOLAR_KERNEL_URL` 和服务端
`SCHOLAR_KERNEL_API_URL`。服务端通过带 Bearer 密钥的
`POST /api/integrations/learning-studio` 保存原文、来源、问题；同一 UUID 重试只创建一次。

网页登录后自动打开对应对话并预填问题，原文也保存在 Canvas 文档中。导入不会调用模型。

共享 HTTPS 入口时，在构建前设置 `NEXT_PUBLIC_BASE_PATH=/scholar`，然后重新构建镜像；
反向代理保留 `/scholar` 前缀，将 `/scholar` 和 `/scholar/*` 转发至 `127.0.0.1:3001`。
`AUTH_URL` 使用公开的 `/scholar/api/auth` 地址。学习站服务端 API 地址也需要带 `/scholar`。
独立部署不设置此变量。不要删除 PostgreSQL 卷；备份同时保存数据库和 `ENCRYPTION_SECRET`。

若服务器连接 Debian 官方源缓慢，可设置 `DEBIAN_MIRROR=http://mirrors.aliyun.com` 再构建；npm 下载缓慢时可设置 `NPM_REGISTRY=https://registry.npmmirror.com`。

## 会话、文稿与资料边界

- 切换会话期间等待详情加载，失败后重试目标会话。普通文稿由 `clientDraftId` 标识首次创建，修改时发送 `baseVersion`。遇到 409 时先核对原稿和本地副本，保留当前编辑并选择另存。已有协作快照的文稿在协作页继续编辑。详见[协作权限和版本](docs/collaboration-authorization.md)。
- 对话备份按当前身份、批次和序号逐会话恢复为新副本。中断后用同一文件和账号核对收据。原消息编号不会被复用。会话备份不能替代协作快照、文献对象或数据库备份。
- 仅本机文本模式只向浏览器所在机器的回环 Ollama 发送本轮文字及该内存会话的上下文。可问答、摘要、润色。需要服务端处理的项目检索、上传、PDF/DOCX 解析与多人评审在此模式下不可用。离开前下载草稿。登录、页面和配置仍可能访问应用，先前已受理的后台任务可能继续。服务器端 Ollama 由服务端发起，按普通会话保存。
- 需要关闭新文件托管时，在服务端设置 `PROJECT_FILE_HOSTING=0`。已签发的短期链接、已有对象、入队任务和公开书目查询分别管理。参见[文献上传和恢复](docs/document-ingestion.md)。

## Agent 后台任务与流式恢复

部署前先用 `npm run db:migrate` 应用迁移。`POST /api/agent/jobs` 提交后返回 HTTP 202，
客户端以 `Idempotency-Key` 安全重试同一请求。使用响应中的 `streamUrl` 接收 SSE，
断线后以最后收到的事件 ID 设置 `Last-Event-ID`。取消使用
`POST /api/agent/jobs/{id}/cancel`，读取和取消均需要任务属主的会话。

提交回包丢失先查 `GET /api/conversations/{id}/jobs?assistantMessageId=…`。列表可用 `recoverable=1` 或 `status` 过滤，使用 `nextCursor` 继续翻页。按返回的 `jobId` 重新连接。查无结果时保留待确认状态，避免自动重新生成。
只有 `canResume=true` 时才提示属主确认 `POST /api/agent/jobs/{id}/resume`。请求体带 `expectedAttempt`，托管模式另带 `X-Scholar-Reservation`。重新预留对应额度并复用任务和对话消息。响应返回新轮次和 `afterSeq`，
可作为首次连接的 `Last-Event-ID`。SSE 默认回放当前轮次，并通过
`X-Agent-Start-After` 告知客户端当前轮次的起始游标。已成功落库的步骤由
`AgentJobStep` 恢复，上一轮事件继续留存在 PostgreSQL。

事件和最终回复落在 PostgreSQL。配置 `REDIS_URL` 将启用 Redis Streams 缓存，
单机开发默认使用有界内存缓存，两种配置均从 PostgreSQL 回放缺失事件。
反向代理需对 SSE 关闭响应缓冲并允许超过 15 秒的空闲超时。生产任务需要 Redis 和独立 Worker。
`AGENT_WORKER_CONCURRENCY` 默认 4。人工审批时任务进入 `waiting_approval`，释放 Worker，
由属主通过 `POST /api/agent/intervention` 带原审批号、轮次和节点提交决定，Worker 恢复时复核授权和预留条件。会话还有在途任务时，删除会话和清空消息均返回 409。
`AGENT_APPROVAL_TTL_MS` 默认 86400000。Worker 定期补投待执行任务。运行中的任务使用数据库租约；若执行进程中断，其他 Worker 可在租约失效后、任务截止前接管同一计费轮次。旧代次不能再提交结果。外部调用仍可能重试，详见[恢复边界](RELIABILITY.md)。
私有化部署沿用 token 配额。Hosted 部署按下文的余额账本预留和结算。

Hosted 部署设置 `SCHOLAR_HOSTED_MODE=1`，配置会话认证和服务端供应商密钥，
例如 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 或 `TAVILY_API_KEY`。
私有化部署也可从账号加密设置读取密钥。服务端 Ollama 地址可由运维设置为
`AGENT_OLLAMA_BASE_URL`。需要浏览器直连 Ollama 时，在应用中显式启用仅本地模式。

## Hosted 余额与 Stripe 充值

`SCHOLAR_HOSTED_MODE=1` 选择托管模式。新托管任务还要求 Web 和 Worker 均设置 `SCHOLAR_HOSTED_CHARGES_APPROVED=1`。新建和错误续跑需要展示并确认该轮预留。无确认或条件变化返回 428，余额不足返回 402。每次模型请求有独立的输出参数，一项任务可能多次调用。当前合同按已计费用量结算，费用可超出预留并使余额为负。业务方未接受这一规则时保持关闭。

新收款另需 `SCHOLAR_CHECKOUT_APPROVED=1` 和可用的 Stripe 配置。停收后保留签名回调、历史结算及对账流程。`GET /api/user/billing-metrics` 区分估算、待核、已计量和实际结算。没有确认的金额不能当作零费用。接口字段、价格版本、失败处理、异步支付、注销和只读核对见[计量及付款手册](docs/billing-recovery.md)。
