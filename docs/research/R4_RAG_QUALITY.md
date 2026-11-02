# R4 Academic RAG 证据质量

## 问题与修正

检索结果中的约 1,400 字符文本是 retrieval/UI snippet；推理序列化中的 360 字符 `snippet_preview` 是预览字段。它们不能代替送入模型的来源正文。本轮保留这些小型字段用于展示和提示，同时将索引 chunk 的完整原文通过独立 `evidence` 对象传到模型上下文。

新选择器 `src/lib/document/evidence-context.ts` 从检索顺序处理证据，验证 offset 与文本长度一致，去除重复 span，最多纳入 24 个来源；默认文本预算 12,000 UTF-8 字节上界、单 span 6,000，上限分别为 64,000 和 16,000。预算不足时记录截断原因和剩余范围，不静默把引用指向已舍弃内容。预算仅覆盖证据正文；`budgetLanguageModel` 另行保守核算完整调用输入及 framing。

证据项携带 `sourceId`、`documentId`、`chunkId`、`pageNumber`、section、chunk 内 UTF-16 offset、文档 revision、原 span hash、检索/融合/重排分数。哈希对应原始来源 span；被选中的前缀由 start/end 标识。缺失、无效或非正页码保留为 `null`，不推断 PDF 页码。

| 阶段 | R4 行为 |
|---|---|
| PDF / 已存文档 | 使用解析后的真实 chunk 和页码；旧文档未知页码保持 `null` |
| 索引与检索 | BM25/本地向量候选分别保留完整文本、内容 hash、版本与页码；1400 字符 snippet 仍只用于展示 |
| Rerank / 融合 | 保留候选身份与分数；reranker 失败走显式 lexical fallback |
| Agent 序列化 | 完整 `evidence_context` 独立于 360 字符预览序列化 |
| 生成与引用 | 多 Agent 节点转发同一证据对象；最终引用映射回原 document/chunk/page |

## 验证

`src/lib/__tests__/rag-evidence.test.ts` 覆盖长 span、混合文本、未知页码、重复和冲突来源、预算边界、可见截断与 fallback。`src/lib/__tests__/r4-rag-evidence.integration.test.ts` 走真实解析器、隔离 PostgreSQL、生产 AgentExecutor 和两个 Mock 模型节点：第二页尾部证据超过 preview 限制，两个模型节点都收到相同 span，最终引用回到第 2 页；模拟 reranker 503 后再次验证来源映射。产物是 `artifacts/r4/rag-evidence-e2e.json`，其 metadata 标注模拟答案且质量未评估。

## 限制

UTF-8 字节数是保守上界，不是模型 tokenizer 的真实 token 计数；模型包装器还会核算请求 envelope。单篇人工构造 PDF、模拟 embedding/reranker 和 Mock 生成只能验证数据流及边界，不能证明真实答案受支持率提升、跨语言召回收益或生产模型行为。
