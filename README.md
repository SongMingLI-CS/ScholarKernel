# ScholarKernel Web

ScholarKernel 的 Web 全栈客户端：对话式学术 Agent UI、多模型网关、本地会话持久化（Prisma + PostgreSQL）。

**产品主仓库**：[SongMingLI-CS/ScholarKernel](https://github.com/SongMingLI-CS/ScholarKernel)

## 部署与升级

需要 Node.js 22、PostgreSQL（安装 pgvector）和 Redis 7。先备份数据库、对象存储和密钥版本。升级现有数据库时保持 PostgreSQL 大版本一致，单独安装对应版本的 pgvector。不要把其他版本的数据卷直接挂到 PG16。

```bash
cp .env.example .env
# 配置 POSTGRES_PASSWORD，分别生成 AUTH_SECRET 和 ENCRYPTION_SECRET
openssl rand -base64 32
# DATABASE_URL 与 DIRECT_URL 都指向 Compose 内网地址
# postgresql://scholarkernel:<编码后的密码>@scholarkernel-db:5432/scholarkernel
# 选择下文的登录模式，配置服务端模型密钥
docker compose up --build -d
docker compose ps -a
# 需要协作时先设置 NEXT_PUBLIC_COLLAB_URL，再使用
docker compose --profile collaboration up --build -d
```

Compose 先等待数据库健康，再由一次性 `migrate` 服务执行 `npm run db:migrate`。退出码为 0 后启动 Web 和 Worker。默认 Web 绑定 `127.0.0.1:3001`，Redis 开启 AOF 和 noeviction。按需用 `docker compose up -d --scale worker=2` 扩容。探针为 `/api/health/live` 和 `/api/health/ready`，后者检查 PostgreSQL 及已配置的 Redis，不可用时返回 503。限制数据库、Redis 和容器端口仅供内网使用。

自建发布流水线先运行一次 `npm run db:migrate`，用直连的 `DIRECT_URL` 执行 SQL。Web、Worker 运行时使用 `DATABASE_URL`。每个进程的池上限 `DATABASE_POOL_MAX=5`，空闲和建连超时分别为 `DATABASE_POOL_IDLE_MS=30000`、`DATABASE_POOL_TIMEOUT_MS=5000`。按副本总数为数据库预留连接。PG 扩展、全文索引、触发器、RLS 均在迁移中。Prisma 无法表示向量余弦 HNSW，检查自动生成的 SQL 并保留 `DocumentChunk_embedding_idx`，不要用 `db push` 替代迁移。

```bash
npm ci
npm run db:migrate
npm run build
cp -R .next/static .next/standalone/.next/
cp -R public .next/standalone/
NEXT_MANUAL_SIG_HANDLE=1 node .next/standalone/server.js
# 独立进程，需提供与 Web 一致的运行环境
npm run worker
npm run collab  # 可选，COLLAB_PORT 默认为 1234，公网通过 WSS 反向代理
```

## 开发和验收

本地将共享变量放入 `.env`，运行迁移后分别启动 `npm run dev` 和 `npm run worker`。仅私有开发环境支持 `AGENT_INLINE_EXECUTION=1`。所有配置示例见 [.env.example](.env.example)，不要提交真实凭据。

```bash
# 使用专用的测试数据库和独立 Redis 编号，先部署迁移
SCHOLAR_TEST_JOB_DB=1 SCHOLAR_TEST_REDIS_URL=redis://127.0.0.1:6379/5 SCHOLAR_TEST_AGENT_REDIS_URL=redis://127.0.0.1:6379/3 npm test
npm run lint
npm run build
npm run eval
# 针对已启动的隔离 Hosted 实例、协作服务、Worker 和可用的测试桶，需预装 Playwright Chromium
PLAYWRIGHT_BASE_URL=http://127.0.0.1:3001 NEXT_PUBLIC_BASE_PATH=/scholar SCHOLAR_TEST_HOSTED=1 SCHOLAR_TEST_COLLAB=1 SCHOLAR_TEST_LIBRARY=1 npm run test:e2e -- e2e/hosted-identity.spec.ts
```

CI 将离线学术回归结果输出到 `evals/reports/`。样本覆盖引用证据匹配、规划器解析、审稿分歧和双栏公式文本。准确率和 P95 只衡量这些固定用例。线上质量需要独立的真实论文与模型评测。

## 登录和入口流量

| 模式 | 启用条件和行为 |
|---|---|
| 单人 | 设置 `AUTH_PASSWORD` 且 `AUTH_SINGLE_USER` 未设为 0。保留 `AUTH_USER_ID`（默认 primary_user）以及密码登录，关闭注册和第三方登录。 |
| 多用户 | 显式设 `AUTH_SINGLE_USER=0`，或未配置单人密码且启用 Hosted 或 OAuth。POST `/api/auth/register`、`/api/auth/login` 接收 email 和 password。邮箱去空白转小写，密码至少 12 字符，含字母和数字，最多 72 个 UTF-8 字节。新建及重复注册统一返回 202。 |
| 本地开放 | 未配置上述模式时沿用匿名账号，仅用于可信私网。可设 `PROXY_ACCESS_TOKEN` 限制代理。登录模式下代理校验会话。 |

公开部署使用 HTTPS，入口覆盖不可信的 Host 和转发头。设置独立的 `AUTH_SECRET`，会话兼容旧 `AUTH_SESSION_SECRET`。按需配置 `GITHUB_ID + GITHUB_SECRET`、`GOOGLE_ID + GOOGLE_SECRET` 或 `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`。回调地址使用 `AUTH_URL` 加 `/callback/github`、`/callback/google` 或 `/callback/oidc`。SAML 需经 OIDC 联邦网关。Hosted 下可设正整数 `HOSTED_SIGNUP_GRANT_MICRO_USD`，与创建用户同事务发放一次。

`TRUSTED_PROXY_HOPS=0` 忽略转发头，所有未知 IP 共用限额。可信代理固定追加来源地址且禁止绕过代理时，可设置 1–32，从 X-Forwarded-For 右侧计数。以 IP、账号、组织及登录邮箱分别限流。每分钟默认额度为 proxy 60、agent 180、parse 15、checkout 10、register 5、login 10，变量为大写组名加 `_RATE_LIMIT_PER_MIN`。超限返回 429 和 Retry-After、X-RateLimit-Limit、X-RateLimit-Remaining。未配置 `REDIS_URL` 或瞬断时记录告警并退回进程内有界滑窗，此时多副本不共享额度。

## 数据隔离和密钥

每个用户自动创建个人组织及工作区。多用户模式下 `GET /api/organizations` 列出自身成员关系，POST 提交 `{"name":"课题组"}` 创建团队和工作区。所有者用 PATCH 提交 `organizationId` 和以下任一组字段。
- `userId`、`role` 用于调整团队成员。支持 admin、researcher、viewer 和 remove。设为 owner 时仅允许转让给已有成员，原所有者转为 admin。个人组织禁止添加成员。
- `allowedProviders`、`retentionDays` 用于修改该组织策略。空列表允许全部模型供应商，null 关闭过期清理。个人任务仍归入个人组织。加入团队不会自动共享个人对话、文献或额度。

组织事务通过 `withOrganization` 校验成员权限并设置事务级 `app.current_org_id`。仅非表所有者且无 BYPASSRLS 权限的数据库角色受 RLS 约束。旧个人路由和跨租户后台扫描仍依赖受信任的数据库服务角色与应用属主校验，不能直接给全部进程换成仅限单租户的角色。生产启用前验证自己的权限分层。

Hosted 的供应商密钥仅从服务端读取。私有账号设置使用随机数据密钥及 AES-GCM 信封加密。生产必须提供 `ENCRYPTION_SECRET`（兼容 `DATABASE_ENCRYPTION_KEY`）。本地轮换时将旧版本和对应主密钥写入 `ENCRYPTION_PREVIOUS_KEYS` JSON，更新 `ENCRYPTION_KEY_VERSION` 与主密钥，备份后运行 `npm run rotate:keys`。验证全部重写且旧备份可恢复后再退役旧密钥。也可设置 `KMS_PROVIDER` 为 aws、gcp 或 vault，凭据及密钥名见配置模板。更换远端密钥名之前先用原配置解密迁移，保留原密钥访问权限。

按组织配置 `allowedProviders` 和 `retentionDays`。每日由调度器运行 `npm run cleanup:retention`，清理到期内容并重试对象删除。导出与删除入口位于侧栏，活动任务或团队所有权会阻止删除。审计日志保留。第三方推理、检索、版面解析和向量接口会收到对应内容，应先核对供应商数据使用条款。

## 文献库、模型和观测

- 对象存储使用 `S3_BUCKET` 和可选 S3/R2 端点。配置桶 CORS 仅允许应用域的 PUT、Content-Type 与 If-None-Match。上传签名有效 5 分钟，单文件最多 50 MiB。部署 HTTPS 时使用 HTTPS 对象端点。
- 设置 `LAYOUT_PARSER_URL` 接入版面服务，失败降级本地解析。无可靠坐标时只展示原文。向量接口 `EMBEDDING_API_URL` 需返回 1536 维，未配置时用本地特征哈希。切换嵌入模型后重建索引。精排使用 `RERANK_API_URL`。在文献库输入比较问题后检索，可复制最多 60 篇的 Markdown 方法对比表，内容取自命中段落，需核对原文。可用 `SCHOLARLY_SEARCH=0` 关闭 Agent 额外的 OpenAlex、Semantic Scholar、arXiv、Crossref 聚合。
- `LLM_MODEL_ROUTES` 是按角色列出候选模型的 JSON。配置 planner、query_rewrite、reasoning、peer_review、direct_chat，主凭据用对应 `_API_KEY`，路由可用 `_API_KEYS` 逗号列表轮询。429、5xx 在流建立前可切换备选，熔断状态按进程维护。
- 设置 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` 或 `OTEL_EXPORTER_OTLP_ENDPOINT` 启用 OTLP 导出。Web、Worker 使用一致的采集端配置，按需设置 `OTEL_SERVICE_NAME` 和导出鉴权头。协同画布需在构建前设置 `NEXT_PUBLIC_COLLAB_URL`，与 Web 共享签名密钥和数据库。同一文档的连接应路由到同一协作进程。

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

## Agent 后台任务与流式恢复

部署前先用 `npm run db:migrate` 应用迁移。`POST /api/agent/jobs` 提交后返回 HTTP 202，
客户端以 `Idempotency-Key` 安全重试同一请求。使用响应中的 `streamUrl` 接收 SSE，
断线后以最后收到的事件 ID 设置 `Last-Event-ID`。取消使用
`POST /api/agent/jobs/{id}/cancel`，读取和取消均需要任务属主的会话。

处于 `error` 状态的流式任务可由属主调用 `POST /api/agent/jobs/{id}/resume`，
重新预留 token 配额并复用原有任务和对话消息。响应返回新轮次和 `afterSeq`，
可作为首次连接的 `Last-Event-ID`。SSE 默认回放当前轮次，并通过
`X-Agent-Start-After` 告知客户端当前轮次的起始游标。已成功落库的步骤由
`AgentJobStep` 恢复，上一轮事件继续留存在 PostgreSQL。

事件和最终回复落在 PostgreSQL。配置 `REDIS_URL` 将启用 Redis Streams 缓存，
单机开发默认使用有界内存缓存，两种配置均从 PostgreSQL 回放缺失事件。
反向代理需对 SSE 关闭响应缓冲并允许超过 15 秒的空闲超时。生产任务需要 Redis 和独立 Worker。
`AGENT_WORKER_CONCURRENCY` 默认 4。人工审批时任务进入 `waiting_approval`，释放 Worker，
由属主通过 `POST /api/agent/intervention` 提交决定，任意 Worker 可恢复。
`AGENT_APPROVAL_TTL_MS` 默认 86400000。Worker 定期补投待执行任务，运行中的任务异常中断后需等待过期再续跑。
私有化部署沿用 token 配额。Hosted 部署按下文的余额账本预留和结算。

Hosted 部署设置 `SCHOLAR_HOSTED_MODE=1`，配置会话认证和服务端供应商密钥，
例如 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 或 `TAVILY_API_KEY`。
私有化部署也可从账号加密设置读取密钥。服务端 Ollama 地址可由运维设置为
`AGENT_OLLAMA_BASE_URL`。需要浏览器直连 Ollama 时，在应用中显式启用仅本地模式。

## Hosted 余额与 Stripe 充值

启用 Hosted 计费前运行 `npm run db:migrate`。未配置体验金时初始余额为零，历史 token 用量和
美元展示字段保留。新托管任务以微美元整数记账，创建和续跑均预留估算额度。
结束时按该轮次已记录的用量结算；失败、取消或过期且无用量时释放冻结额。
超出估算的用量仍按实扣除，余额可能为负。余额不足时新任务返回 HTTP 402。
用量基于应用定价表和供应商返回的统计，检索用量按等效 token 估算。

配置 `STRIPE_SECRET_KEY`、`STRIPE_WEBHOOK_SECRET`、`STRIPE_TOPUP_PRICE_ID`、
`STRIPE_TOPUP_USD_CENTS` 和 `STRIPE_APP_ORIGIN`。Price 必须是符合配置金额的一次性
USD 价格，origin 填公网 HTTPS 协议和域名，子路径由 `NEXT_PUBLIC_BASE_PATH` 提供。
以登录会话和 `Idempotency-Key` 调用 `POST /api/billing/checkout` 取得 `checkoutUrl`。
在 Stripe 注册含部署子路径的 `/api/billing/webhooks/stripe`，订阅
`checkout.session.completed` 和 `checkout.session.async_payment_succeeded`。
到账以签名支付事件和账本为准，余额可在 `GET /api/user/billing-metrics` 的
`credits` 对象查看，金额字段为十进制微美元字符串。

如执行进程退出且没有连接回放，到期任务的冻结额会在该账户下次提交或续跑时处理。
