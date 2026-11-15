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
| `AUTH_PASSWORD` | **生产必填** | 设置后需登录；生产启动时缺失会失败 |
| `AUTH_SESSION_SECRET` | Auth 启用时必填 | 会话签名密钥；未设时回退 `ENCRYPTION_SECRET` |
| `AUTH_USER_ID` | 否 | 登录用户的 DB userId，默认 `primary_user` |

生成生产密钥示例：`openssl rand -base64 32`

**生产启动**：`NODE_ENV=production` 时必须配置 `AUTH_PASSWORD` 和 `ENCRYPTION_SECRET`（或 `DATABASE_ENCRYPTION_KEY`）；任一缺失都会在启动阶段失败，避免开放匿名默认租户或使用默认密钥加密用户 API Key。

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

## Local PDF retrieval demo

The demo parses a real PDF, builds an in-memory chunk index, runs BM25, optional dense embeddings, RRF, and an optional local CrossEncoder, then prints the source page for each excerpt. It never calls a paid API or generates an LLM answer.

Install the pinned local inference dependencies into an isolated environment (CPU only):

```powershell
python -m venv .venv-retrieval
.\.venv-retrieval\Scripts\python.exe -m pip install torch==2.15.0 --index-url https://download.pytorch.org/whl/cpu
.\.venv-retrieval\Scripts\python.exe -m pip install -r scripts/requirements-retrieval.lock.txt
```

In the first terminal, set an external model cache and start the local service. The first start downloads the pinned models from Hugging Face:

```powershell
$env:HF_HOME = "$env:LOCALAPPDATA\ScholarKernel\model-cache"
$env:HF_HUB_CACHE = "$env:HF_HOME\hub"
$env:LOCAL_RERANK_MODEL = "cross-encoder/ms-marco-MiniLM-L6-v2"
$env:LOCAL_RERANK_REVISION = "c5ee24cb16019beea0893ab7796b1df96625c6b8"
python scripts/local_retrieval_service.py --host 127.0.0.1 --port 8787 --device cpu
```

In a second terminal, configure the same model IDs and immutable revisions and run a real paper:

```powershell
$env:LOCAL_EMBEDDING_API_URL = "http://127.0.0.1:8787/embed"
$env:LOCAL_EMBEDDING_MODEL = "intfloat/multilingual-e5-small"
$env:LOCAL_EMBEDDING_REVISION = "fd1525a9fd15316a2d503bf26ab031a61d056e98"
$env:LOCAL_EMBEDDING_DIMENSIONS = "384"
$env:LOCAL_RERANK_API_URL = "http://127.0.0.1:8787/rerank"
$env:LOCAL_RERANK_MODEL = "cross-encoder/ms-marco-MiniLM-L6-v2"
$env:LOCAL_RERANK_REVISION = "c5ee24cb16019beea0893ab7796b1df96625c6b8"
npm run demo:pdf -- .\paper.pdf "attention mechanism"
```

The checked-in lock file records the working Windows CPU environment (`torch==2.15.0+cpu`, `sentence-transformers==6.3.0`, `transformers==5.23.0`). The CrossEncoder above is English-only and was used for the paper demo. The SciFact evaluator defaults to the multilingual `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` model; the full SciFact run did not complete in this validation, so no benchmark result is claimed.

The JSON reports which stages actually ran. If the model service is unavailable, only completed stages are reported and the warning names the missing endpoint; BM25 does not stand in for Dense Retrieval or CrossEncoder results. Scanned PDFs still need OCR or a configured external layout parser. This standalone demo uses a temporary in-memory index; persistent chunks and embeddings use the PostgreSQL migration and conversation-scoped retrieval API described in the engineering validation report.

### BEIR SciFact evaluation

Download the official BEIR SciFact archive outside the repository and verify its published MD5 before extraction:

```powershell
$data = "$env:LOCALAPPDATA\ScholarKernel\beir"
New-Item -ItemType Directory -Force -Path $data | Out-Null
Invoke-WebRequest https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip -OutFile "$data\scifact.zip"
if ((Get-FileHash "$data\scifact.zip" -Algorithm MD5).Hash.ToLower() -ne "5f7d1de60b170fc8027bb7898e2efca1") { throw "SciFact checksum mismatch" }
Expand-Archive "$data\scifact.zip" -DestinationPath $data
npm run eval:scifact -- "$data\scifact" "$data\scholarkernel-scifact.json"
```

Before running the evaluator, stop the English demo service and start a dedicated service in terminal A with the benchmark CrossEncoder and memory-release option:

```powershell
$env:HF_HOME = "$env:LOCALAPPDATA\ScholarKernel\model-cache"
$env:HF_HUB_CACHE = "$env:HF_HOME\hub"
$env:LOCAL_RELEASE_EMBEDDING_ON_RERANK = "1"
$env:LOCAL_RERANK_MODEL = "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"
$env:LOCAL_RERANK_REVISION = "8008f0154ca2387468013ed439df09d70c122412"
python scripts/local_retrieval_service.py --host 127.0.0.1 --port 8787 --device cpu
```

In terminal B, configure the same pinned model IDs and endpoints before running the evaluator:

```powershell
$env:LOCAL_EMBEDDING_API_URL = "http://127.0.0.1:8787/embed"
$env:LOCAL_EMBEDDING_MODEL = "intfloat/multilingual-e5-small"
$env:LOCAL_EMBEDDING_REVISION = "fd1525a9fd15316a2d503bf26ab031a61d056e98"
$env:LOCAL_EMBEDDING_DIMENSIONS = "384"
$env:LOCAL_RERANK_API_URL = "http://127.0.0.1:8787/rerank"
$env:LOCAL_RERANK_MODEL = "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1"
$env:LOCAL_RERANK_REVISION = "8008f0154ca2387468013ed439df09d70c122412"
$env:RERANK_TIMEOUT_MS = "120000"
npm run eval:scifact -- "$data\scifact" "$data\scholarkernel-scifact.json"
```

The evaluation uses the 300-query BEIR test qrels and the same project BM25, local E5 dense retrieval, RRF (`k=60`), and local CrossEncoder. It records nDCG@10, Recall@10/@100, and MRR@10; CrossEncoder reranks the first 28 RRF results and leaves the remaining RRF order after that prefix, preserving a common 100-result Recall@100 pool. The archive is CC BY-SA 4.0; cite BEIR and the dataset owner when publishing results. This is one English fact-checking benchmark and does not establish quality on other domains.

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
