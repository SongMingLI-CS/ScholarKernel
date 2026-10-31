# R2 检索召回结果与候选深度修正

日期：2026-10-31。分支：`research/r2-retrieval-deepseek-offline`。基线：`76b63b6`（`research/reranker-evaluation-correction` 的当前本地已验证提交），其父提交为 Phase 7 稳定基线 `ce49acc`。

## 1. 结论

源码确认了一个真实的过早截断：本地文档检索的 BM25 与 Dense 各自保留 28 条候选，但在进入 Cross-Encoder 之前，RRF 结果被按最终展示数 `topK` 截断；默认 `topK=8`，所以 Cross-Encoder 实际只收到 8 条，而不是 28 条。

本轮把三个深度拆开：

| 参数 | 默认值 | 职责 |
|---|---:|---|
| `retrievalCandidateK` | 28 | BM25 与 Dense 每路保留的候选数 |
| `rerankCandidateK` | 28 | RRF 融合后、送入 Cross-Encoder 的候选数 |
| `finalTopK` | 8 | 最终返回给本地文档检索调用方的条数 |

最终展示仍固定为 Top-8；候选池不再被最终展示数提前截断。8 / 20 / 50 / 100 四档已作为显式实验参数接入，默认行为保持 28/28/8。

这只是候选深度与截断顺序的工程修正。下面的 8/20/50/100 数字来自明确标记的合成开发夹具，不是 NFCorpus 或 SciFact 的真实效果提升证据。

## 2. 改动前源码审计

审计对象是分支基线 `76b63b6` 的 `src/lib/document/search-conversation-chunks.ts` 与 API 路由，不采用历史报告中的描述。

| 阶段 | 改动前实际行为 | 源码依据 |
|---|---|---|
| BM25 候选 | 每路最多 28 条 | `RECALL_TOP_K = 28`，`keepTopRows(..., RECALL_TOP_K)` |
| Dense 候选 | 每路最多 28 条 | 同一常量，`keepTopRows(..., RECALL_TOP_K)` |
| RRF 截断 | `min(20, topK)`，默认 8 | `fuseAcademicSearchHits(..., Math.max(1, Math.min(20, topK)))` |
| Cross-Encoder 输入 | 默认 8 条 | `fused.map(...)` 直接作为 reranker 输入 |
| 最终返回 | 默认 8 条 | reranker 分支再次 `slice(0, min(20, topK))`；降级分支 `return fused` |
| 单次调用上限 | 20 条 | `Math.min(20, ...)` |
| API 参数 | 只有 `query` | `SearchBody = z.object({ query })` |

因此，默认 Top-8 确实影响了上游候选深度。问题不在 BM25/Dense 的 28 条召回，而在 RRF 的截断位置。

其他检索路径：

- `src/lib/document/rerank-gateway.ts` 的 `rerankAcademicHits` 原本就是先取 `RETRIEVAL_RECALL_TOP_K=28` 再重排，最终 `RERANK_FINAL_TOP_K=5`；不存在本地文档路径的 8 条早截断问题。该路径服务外部学术搜索，本轮未改变其最终 5 条的产品行为。
- `src/lib/agent-server-run.ts` 通过默认参数调用同一个本地文档检索函数，因此自动继承 28/28/8 的修正。
- Agent 在拿到多路本地结果后还会再次融合，默认上限为 24；这是下游上下文合并，不是 Cross-Encoder 之前的截断。

## 3. 实现

新增 `src/lib/document/retrieval-depth.ts`：

- 数字型旧参数仍兼容：`normalizeRetrievalDepth(8)` 得到 `{ retrievalCandidateK: 28, rerankCandidateK: 28, finalTopK: 8 }`。
- 数字型 `topK` 仍限制在 1..20，保持旧 API 上限。
- 对象型参数分别校验 1..100 / 1..100 / 1..20，并要求 `finalTopK <= rerankCandidateK <= retrievalCandidateK`。
- 非整数、0、负数、NaN、越界值在数据库工作前拒绝。

`searchConversationDocumentChunks`：

- `topK` 改为 `number | RetrievalOptions`，旧调用方式保持兼容。
- BM25 与 Dense 的 `keepTopRows` 使用 `retrievalCandidateK`。
- RRF 使用 `rerankCandidateK`。
- Cross-Encoder 输入数量等于 `rerankCandidateK`。
- 最终结果只按 `finalTopK` 截断。
- 新增可选的 `onCandidates` 回调，记录 `bm25Ids`、`denseIds`、`fusedIds`、`rerankedIds`、`finalIds` 与 `rerankerUsed`，用于离线审计。
- Reranker 不可用或抛错时，降级为 RRF 融合结果的前 `finalTopK` 条。
- 文档/分块 ID、URL、页码和来源映射保持原语义；顺带修正了上一轮工作树中把标题分隔符 `·` 误写成 `路` 的编码损坏。

API 路由新增可选字段 `retrievalCandidateK`、`rerankCandidateK`、`finalTopK`，并在 Zod 层校验顺序；不传时行为不变。

## 4. 开发集与运行方式

| 项 | 内容 |
|---|---|
| 数据性质 | 合成开发夹具，明确标记 `synthetic`，不是真实检索 benchmark |
| 文档 | 100 个 chunk，单一合成文档，双语查询 `battery 电池 protocol query-{0..9}` |
| 金标 | chunk index 49，只有候选深度达到 50 才进入候选池 |
| 查询 | 10 个查询 × 5 次测量重复；另有 1 次预热，不计入指标 |
| 深度 | 8 / 20 / 50 / 100，均固定最终 Top-8 |
| 数据库 | 隔离 PostgreSQL 18，`127.0.0.1:55446/scholar_upgrade` |
| Embedding | 明确标记的 `r2-synthetic-bi`，2 维向量 |
| Cross-Encoder | 明确标记的 `r2-synthetic-cross`，按 `marker-49` 打分 |
| 外部请求 | `fetch` 桩对任何非本地合成端点直接抛错；真实外部请求 0 |
| 模拟模型调用 | 480 次（每查询 2 次 × 10 查询 × 6 轮 × 4 深度） |
| 记录数 | 200 条逐查询/重复/深度记录 |

这不是 NFCorpus test，也没有用它选参。`docs/research/artifacts/nfcorpus-v2/` 只作为历史保存结果保留，本轮未参与调参。

## 5. 结果

数据来自 `docs/research/artifacts/r2/retrieval-db-dev.json`，指标由 `scripts/research/evaluate_depth_snapshot.py` 重新计算到 `retrieval-db-dev-metrics.json`。

| 候选 K | BM25 recall | Dense recall | Candidate recall | Final Recall@8 | MRR@8 | nDCG@8 | p50 ms | p95 ms | Reranker 输入 | 零正例查询 |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 8 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 8.780 | 10.696 | 8 | 10/10 |
| 20 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 0.00 | 8.081 | 9.559 | 20 | 10/10 |
| 50 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 9.185 | 10.579 | 50 | 0/10 |
| 100 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 1.00 | 9.478 | 11.216 | 100 | 0/10 |

每档 50 次测量观测。50/100 的满分是夹具设计使然：金标在第 49 个位置，K=8/20 必然召回失败。它证明的是“截断顺序改动确实生效”，不是“检索质量提升”。

### 5.1 分阶段观察

| 阶段 | K=8 p50 / p95 | K=100 p50 / p95 |
|---|---:|---:|
| corpus page read | 6.045 / 7.754 ms | 5.278 / 6.439 ms |
| BM25 corpus statistics | 0.430 / 0.651 ms | 0.379 / 0.473 ms |
| dense score | 0.155 / 0.248 ms | 0.649 / 0.829 ms |
| BM25 ranking scan | 0.430 / 0.629 ms | 0.388 / 0.512 ms |
| RRF | 0.084 / 0.197 ms | 0.452 / 0.635 ms |
| simulated reranker | 0.170 / 0.301 ms | 0.254 / 0.342 ms |
| total | 8.522 / 10.518 ms | 9.271 / 11.037 ms |

延迟包含数据库分页扫描、查询 embedding、BM25、Dense 与模拟 reranker；不是生产吞吐或真实模型延迟。Node RSS 增量最大约 2.67 MB，波动较大，只作为资源记录。

### 5.2 产物校验

| 文件 | 字节 | SHA-256（文本按 LF 规范化） |
|---|---:|---|
| `retrieval-db-dev.json` | 2,361,916 | `cb08c622e0e1635d482642b79f74482c5664329d58b15f7abb4513382286f41d` |
| `retrieval-db-dev-metrics.json` | 2,084 | `67e89579deeb710a6136010118d90d17b0e0914e97f677c6f113717929e18f91` |
| `tokenizer.json`（DeepSeek 官方 V4 demo） | 6,367,096 | `89085f12ef79460ac5f66d1119325ddfc694b4ab209d80bbd81d35f081dc9614` |

## 6. 测试

- `src/lib/__tests__/retrieval-depth.test.ts`：9 项通过。覆盖旧数字参数兼容、三参数边界、顺序反转、100→50→8 与 100→20→8 的截断顺序、中文查询、标题/URL/页码/来源映射、reranker 不可用与抛错降级。
- `src/lib/__tests__/r2-retrieval-db.integration.test.ts`：1 项通过。真实 PostgreSQL 检索函数，四档深度，模拟模型，外部请求 0。
- `npm run test:quality`：142/142 通过。
- `npx tsc --noEmit --incremental false`：通过。
- `npm run lint`：通过。
- 完整 `npm test`：317 passed / 4 failed / 20 skipped。4 个失败是既有环境/夹具问题，与 R2 改动无关：`proxy-gateway` 的 Next ESM 解析、`/api/settings` GET/PATCH 各 1 个、`/api/agent/run` 的 `prisma.userBilling.createMany` mock 缺失。没有为通过测试删除任何质量检查。

## 7. 限制

- 没有真实用户文档、真实 embedding、真实 Cross-Encoder 或真实学术查询。
- 没有人工相关性标注，不能据此报告真实 Candidate Recall 或 nDCG 提升。
- 延迟只来自本机 PostgreSQL 与合成端点，不能外推到生产。
- 只覆盖本地文档检索路径；外部学术搜索仍是 28 条召回、最终 5 条，未改成 Top-8。
- 候选池扩大有计算成本；是否采用 50/100 必须由真实开发集上的配对指标和延迟共同决定。

## 8. 复现

```powershell
# 单元测试
npx vitest run src/lib/__tests__/retrieval-depth.test.ts

# 真实数据库集成（隔离库）
$env:DATABASE_URL='postgresql://postgres@127.0.0.1:55446/scholar_upgrade'
$env:SCHOLAR_UPGRADE_TEST_DATABASE='1'
$env:R2_RETRIEVAL_RESULT='docs/research/artifacts/r2/retrieval-db-dev.json'
npx vitest run src/lib/__tests__/r2-retrieval-db.integration.test.ts

# 重新计算指标
python scripts/research/evaluate_depth_snapshot.py `
  --input docs/research/artifacts/r2/retrieval-db-dev.json `
  --output docs/research/artifacts/r2/retrieval-db-dev-metrics.json
```
