# ScholarKernel Web

ScholarKernel 的 Web 全栈客户端：对话式学术 Agent UI、多模型网关、本地会话持久化（Prisma + PostgreSQL）。

**产品主仓库**：[SongMingLI-CS/ScholarKernel](https://github.com/SongMingLI-CS/ScholarKernel)

## Docker 部署

```bash
cp .env.example .env
# 填写 POSTGRES_PASSWORD、DATABASE_URL、ENCRYPTION_SECRET、AUTH_PASSWORD 等生产变量
# DATABASE_URL=postgresql://scholarkernel:<POSTGRES_PASSWORD>@scholarkernel-db:5432/scholarkernel
# DIRECT_URL 与 DATABASE_URL 相同（用于迁移）

docker compose up --build -d
# 应用监听 http://localhost:3001
# PostgreSQL 数据持久化在 Docker volume `sk-postgres`
```

镜像启动时会自动执行 `prisma migrate deploy` 再 `npm start`。

## 开发

```bash
npm install
npm run db:push    # 首次同步 PostgreSQL schema
npm run dev        # http://localhost:3000
```

## 质量门禁（Agent / CI）

```bash
npm test           # Vitest
npm run lint       # ESLint
npm run build      # prisma generate + next build
```

Agent 挂机闭环见 [AGENTS.md](./AGENTS.md) 与 [.cursor/rules/](.cursor/rules/)。

## 环境变量

复制 `.env.example` 为 `.env.local` 并填写：

| 变量 | 必填 | 说明 |
|------|------|------|
| `DATABASE_URL` | 是 | PostgreSQL 连接串 |
| `ENCRYPTION_SECRET` | **生产必填** | 服务端加密持久化 API Key；开发未设置时使用 dev fallback |
| `DATABASE_ENCRYPTION_KEY` | 否 | 与 `ENCRYPTION_SECRET` 二选一（优先读 `ENCRYPTION_SECRET`） |
| `PROXY_ACCESS_TOKEN` | 公开部署必填 | `/api/proxy/*` 鉴权；客户端经 `Authorization: Bearer` 或 sessionStorage `sk:proxy-access-token` 携带 |
| `PROXY_RATE_LIMIT_PER_MIN` | 否 | 每 IP 每分钟 proxy 请求上限，默认 60 |
| `AUTH_PASSWORD` | 公开部署建议 | 设置后需登录；API 与 Proxy 接受 session cookie |
| `AUTH_SESSION_SECRET` | Auth 启用时必填 | 会话签名密钥；未设时回退 `ENCRYPTION_SECRET` |
| `AUTH_USER_ID` | 否 | 登录用户的 DB userId，默认 `primary_user` |

生成生产密钥示例：`openssl rand -base64 32`

**生产启动**：`NODE_ENV=production` 时若未配置 `ENCRYPTION_SECRET`（或 `DATABASE_ENCRYPTION_KEY`），应用将在启动阶段失败，避免用默认密钥加密用户 API Key。

**公开部署 Proxy**：生产环境必须设置 `PROXY_ACCESS_TOKEN`；浏览器请求 `/api/proxy/*` 时需携带相同 token（Bearer 或 `X-ScholarKernel-Proxy-Token`）。开发环境未设置 token 时 proxy 开放以便本地调试。

## 隐私模型（简）

| 层级 | 存放内容 | 说明 |
|------|----------|------|
| 浏览器 sessionStorage | 运行时 API Key（明文） | 当前标签页推理使用 |
| 浏览器 localStorage | 加密密钥包、Zustand 偏好 | 可选；主密码加密 |
| PostgreSQL | 对话、加密后的 runtimeKeys | 服务端 AES 加密持久化 |
| 第三方 LLM/检索 | 对话内容与检索 query | 由你选择的供应商处理 |
| `/api/proxy` | 转发流量 | 不持久化请求体；生产需鉴权 |

勿将 `.env` / `.env.local` 提交到 Git。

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
反向代理需对 SSE 关闭响应缓冲并允许超过 15 秒的空闲超时。后台执行由 Next.js
`after()` 触发，当前依赖应用进程持续运行。进程中断后的自动续跑和跨副本人工审批将在独立 Worker 接入时提供。
私有化部署沿用 token 配额。Hosted 部署按下文的余额账本预留和结算。

Hosted 部署设置 `SCHOLAR_HOSTED_MODE=1`，配置会话认证和服务端供应商密钥，
例如 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY` 或 `TAVILY_API_KEY`。
私有化部署也可从账号加密设置读取密钥。服务端 Ollama 地址可由运维设置为
`AGENT_OLLAMA_BASE_URL`。需要浏览器直连 Ollama 时，在应用中显式启用仅本地模式。

## Hosted 余额与 Stripe 充值

启用 Hosted 计费前运行 `npm run db:migrate`。账户初始余额为零，历史 token 用量和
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
