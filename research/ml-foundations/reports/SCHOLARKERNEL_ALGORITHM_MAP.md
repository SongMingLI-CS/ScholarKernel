# ScholarKernel 算法到生产源码映射

映射基于稳定提交 `ce49accc6e664e47ba0b65dd83f36c4d2e69f005` 的实际源码、测试和已提交结果；不代表独立旧 `ScholarKernel-reranker` 仓库或权重已恢复。

| 技术 | 数学 / 教学参考 | 生产实现与关键入口 | 实际测试/结果 |
|---|---|---|---|
| BM25 | `information-retrieval/bm25/README.md`; `src/ml_foundations/bm25.py` | `src/lib/document/rerank-gateway.ts`: `createBM25CorpusStatistics`, `addBM25CorpusBatch`, `lexicalRerankScoresAgainstCorpus`, `lexicalRerankScores`; `getBM25Parameters` 读取受限 `k1/b`。本地文档路径先累计全 corpus stats 再打分。 | `src/lib/__tests__/rerank-gateway.test.ts`; NFCorpus 排名脚本中用于 BM25 top-100。 |
| Dense / Embedding | `information-retrieval/dense/README.md`; `src/ml_foundations/dense.py` | `src/lib/document/embedding-gateway.ts`: `createHttpEmbeddingProvider`, `configuredLocalEmbeddingProvider`, `cosineSimilarity`, `readStoredEmbedding`; `src/lib/document/search-conversation-chunks.ts` 编 query embedding、只按 model/revision 匹配已存向量、余弦打分，并可限量 lazy indexing。 | `src/lib/__tests__/embedding-gateway.test.ts`, `src/lib/__tests__/document-index.integration.test.ts` 覆盖维度、零向量、model@revision、索引和检索。 |
| RRF | `information-retrieval/rrf/README.md`; `src/ml_foundations/rrf.py` | `src/lib/tools/academic-search-strategy.ts`: `fuseAcademicSearchHits` 使用常数 60、URL key 去重并累计 reciprocal ranks；本地 chunk 路径把 BM25/Dense top rows 交给它。评测脚本 `scripts/acceptance/evaluate_nfcorpus.py:rrf` 是另一实现。 | `src/lib/tools/__tests__/academic-search-strategy.test.ts`, `src/lib/__tests__/document-index.integration.test.ts`; saved BM25/Dense/Hybrid JSONL。 |
| Reranker gateway | `information-retrieval/cross-encoder/README.md` | `src/lib/document/rerank-gateway.ts`: `rerankWithLocalService`, Cohere/BGE HTTP adapters, `rerankAcademicHits`; `src/lib/tools/search-tool.ts` 将 recallLimit 候选送入并裁到 finalTopK。本地 chunk search 走 local service；Lexical fallback 不是 Transformer。 | `src/lib/__tests__/rerank-gateway.test.ts`, `src/lib/__tests__/document-index.integration.test.ts`。Phase 6 报告记载 `cross-encoder/ms-marco-MiniLM-L6-v2` 和 revision `c5ee24cb16019beea0893ab7796b1df96625c6b8`；本机未恢复旧 checkpoint。 |
| Academic chunks | 本报告；chunk 是索引单元，不是排序模型 | `src/lib/document/academic-semantic-chunker.ts`: `semanticChunkAcademicText`, `formatAcademicChunksForContext`; `src/lib/document/document-chunk-index.ts`: `buildDocumentChunkRows`, `replaceDocumentChunkIndex`, `indexDocumentChunkEmbeddings`。 | `src/lib/__tests__/academic-rag.test.ts`, `document-chunk-index.test.ts`, `document-index.integration.test.ts`, `src/app/api/documents/parse/__tests__/route.test.ts`。 |
| RAG retrieval/context | `information-retrieval/README.md` | Local API `src/app/api/conversations/[id]/documents/search/route.ts` → `src/lib/document/search-conversation-chunks.ts`; web academic search `src/lib/tools/search-tool.ts` → gateway; agent consumes source metadata in `src/lib/agent-executor.ts`。Local chunk URL preserves document/chunk/page identifiers. | `academic-rag.test.ts`, `document-index.integration.test.ts`, `academic-search-strategy.test.ts`, agent runtime tests。 |
| Evaluation | `information-retrieval/metrics/README.md`; `src/ml_foundations/metrics.py` | `scripts/acceptance/evaluate_nfcorpus.py` imports `metrics.query_metrics` from an external `--research-root`; `scripts/acceptance/recompute_scifact_evaluation.py:score_query` contains the local legacy formula. Neither should be silently equated with standard graded nDCG. | `docs/phase6/AI_RESULTS.md`, `docs/phase6/artifacts/nfcorpus/*.jsonl`, corrected descriptive output `research/ml-foundations/experiments/results/nfcorpus_reanalysis.json`. |

## Design questions

### Why BM25?

BM25 offers transparent lexical matching without requiring model downloads, embeddings or an inference endpoint. It can match technical terms and acronyms exactly, but that is a hypothesis to measure for a corpus, not a universal advantage. ScholarKernel local document search combines lexical and optionally configured dense candidates.

### Why not Dense alone?

Dense ranking can miss rare exact terms and inherits language/domain limitations of its encoder. It also depends on vector dimensions, model revision and service availability. BM25/Dense complementarity is empirically testable; the production local path separately builds lexical and dense candidates before fusion.

### Why can RRF help?

BM25 and cosine scores have different scales. RRF fuses rank positions without treating their raw values as calibrated. ScholarKernel uses `k=60`, URL deduplication and deterministic tie breaks. It can help when retrievers make complementary errors; it cannot guarantee a gain if their errors overlap.

### Why is Cross-Encoder slower?

Bi-Encoder document vectors can be computed and cached once. Cross-Encoder jointly processes each query-document pair; scoring N candidates has work proportional to N pairs (batching can improve throughput, not remove pairwise work). Production gateway can call local/external rerank providers and has lexical fallback, so inspect `rerankerModel` and `rerankProvider` before calling a result a neural rerank.

### Why fix the candidate pool?

Larger pools increase pair scoring and latency; smaller pools can omit positives. Gateway exposes recall limit and final top-k. The saved Phase 6 NFCorpus pipeline used BM25/Dense top-100, RRF top-100, and the same top-50 to rerankers. Fix and report these values in a fair comparison.

### Why can reranking not recover a missed positive?

The ranker only reorders input candidates. If no qrels positive is present in the pool, its maximum possible positive recovery is still zero. Phase 6 saved pool has zero qrels-positive coverage for 62 of 323 queries; report candidate recall separately from conditional and end-to-end ranking.

### Why did SciFact and NFCorpus results differ?

Their queries, corpus, domain, number of positives, and candidate coverage differ; a SciFact-trained decision function may transfer incompletely. In the saved NFCorpus artifacts, all reranker seeds shared the same pool, so the reranker comparison is conditional on that pool. This is an observational comparison on a repeatedly inspected test set; it does not identify which training choice caused a gain. Also, saved nDCG uses an invalid mixed formula; corrected linear-gain mean delta is about +0.004315 rather than the reported +0.0088. Use a new preselected confirmation set for further claims.
