# R3 Academic RAG 端到端评测准备

结论：已验证真实源码在隔离 PostgreSQL 和 Mock 模型下的工程链路；真实学术文献上的完整检索、真实 reranker 与真实答案质量尚未完成评测。R2 是固定证据 Answer Grounding Pilot，不能替代完整 RAG。

## 已实际运行的路径

`src/lib/__tests__/r3-rag-e2e.integration.test.ts` 上传 `research/fixtures/r3-traceability.pdf`，调用 `src/app/api/documents/parse/route.ts`，再经会话 documents 保存 API、`document-chunk-index.ts`、`search-conversation-chunks.ts`，最终进入生产 `AgentExecutor` 的 research → reasoning → reasoning。SDK 的实际流式消费与 Prompt 构造保留，只替换模型边界。

PDF 有两页，自编文本依据已有 PDF 测试生成器结构构造，文本许可 CC0-1.0；它没有科研真实性用途。SHA-256 为 `0fc9fa7be77dd101795fd6e2719c5ddaa6b8b94d15b52cc7fb4cd296e4dec174`，来源记录见同目录 JSON。实际 PDF.js 解析与重复解析结果一致，页码为 1、2；持久化 chunk ID 与真实索引构造一致。

已核验：

- 页码来自 PDF 几何文本，不按 chunk 顺序猜页；目标检索片段保留 page=2。
- 相同文档 ID、相同解析内容及配置得到相同 chunk ID；这不表示重新上传产生的新 document ID 会复用旧 chunk ID。
- 同一数据库状态重复检索的来源和证据快照一致，记录实际 evidenceHash。
- 每路候选 20、进入 reranker 2、最终返回 1；fusedIds 实际含两个片段，证实没有在重排前先裁成最终一个。
- 正常重排和模拟 503 降级两条路径均保留 documentId、chunkId、来源 URL 与页码。
- 本地检索证据实际进入第一个推理 Prompt；第一个推理输出实际进入下一个 Prompt。
- 最终回答的 `[1]` 能映射到源 chunk 和 page=2，参考文献保留页码。这里只验证映射，没有人工支持性判定。

隔离数据库地址为 `127.0.0.1:55446/scholar_upgrade`，测试强制检查该地址；创建唯一测试用户/会话并只清理自身行。没有删除数据库或历史材料。鉴权仅在测试中注入测试用户，没有覆盖登录 UI、生产鉴权或浏览器上传交互。模型规划由冻结 checkpoint 跳过；没有把完整自主规划列为已验证事项。

复现：

```powershell
$env:DATABASE_URL='postgresql://postgres@127.0.0.1:55446/scholar_upgrade'
$env:SCHOLAR_UPGRADE_TEST_DATABASE='1'
npx vitest run --no-file-parallelism src/lib/__tests__/r3-rag-e2e.integration.test.ts src/lib/__tests__/document-index.integration.test.ts src/lib/__tests__/r2-retrieval-db.integration.test.ts src/lib/__tests__/retrieval-depth.test.ts
# 可选保存新的 trace，指定的文件不得已存在
$env:R3_E2E_RESULT=(Join-Path (Resolve-Path ..).Path 'another-r3-e2e-trace.json')
npx vitest run --no-file-parallelism src/lib/__tests__/r3-rag-e2e.integration.test.ts
```

已保存的 trace 是 `artifacts/r3/rag-e2e-trace.json`；其中 simulated=true、quality=Not Evaluated、newPaidCalls=0。没有将模拟回答混入 R2 真回答。

## 已冻结的离线配置

`research/configs/r3-rag-offline.json` 记录本次 PDF 哈希/许可、PDF.js、chunk parser、2,400 字符分块上限、80 字符小节合并阈值、无 overlap、BM25 k1=1.2/b=0.75、中文 bigram、RRF 常数 60、20/2/1 深度、Mock 模型 ID/revision、Prompt 源码、实际消息快照、冻结拓扑、输出上限 1,024、contextLimit=16,000 字符及零费用授权。

`artifacts/r3/rag-offline-freeze.json` 保存配置 canonical hash、PDF/许可文件、package lock、解析/检索/Agent/提示词与测试源码的逐文件 SHA-256。`freeze_config` 拒绝收费或非离线配置；`verify_freeze` 拒绝参数与文件漂移：

```powershell
..\r2-python\Scripts\python.exe scripts/research/r3_evaluation.py verify-freeze --hashes docs/research/artifacts/r3/rag-offline-freeze.json --config research/configs/r3-rag-offline.json
```

Mock Embedding 是两维确定性向量，Mock Cross-Encoder 是固定规则，Mock LLM 是 SDK 测试模型；这些 revision 不对应实际预训练权重。Mock Usage 每节点 20/15 仅测试 SDK 通路，不是实际服务器计数。冻结的是这个离线工程实验，不能拿它冒充真实模型配置已就绪。

## 与真实评测有关的现有边界

`search-conversation-chunks.ts` 的 snippet 最大 1,400 字符，`academic-search-strategy.ts::serializeResearchOutputForReasoning` 再取 360 字符 preview；`llm-utils.ts::serializeSubtaskForReasoning` 对前序推理还有 500 字符 preview。真实端到端快照必须记录实际送进每次调用的文本与截断，不能仅保存检索候选或完整 PDF 后假定模型看到了全文。

`AgentExecutor` 的本地来源与网络来源会重新融合；localOnly 的实际无外网行为仍需要执行级拦截。本测试的全局 fetch 只允许两个假端点并拦截其他请求，真实外部调用为零。research 工具会报告网络检索 key 缺失，再成功使用本地来源；没有为此添加真实检索 key。生产工具循环、query rewrite、模型规划及 `llm-utils.ts` 的 maxRetries=1 都可能增加调用数；R2 的 10 次调用封顶机制没有因此自动覆盖生产 Agent。

## 尚缺的真实实验条件

`artifacts/r3/real-e2e-readiness.json` 明确标为 blocked-not-executed，所有未选定材料保持 null：真实 PDF 数据集与许可清单、Embedding 不可变 revision、Reranker 权重 SHA、LLM 服务版本、实际 Prompt 哈希、最终工作流、候选深度与 token/费用预算。没有新付费调用授权，限制为零。

原研究仓库与 checkpoint 仍未恢复。原 Mac 当前不可访问；本次重点目录没有独立 checkout，默认 Hugging Face hub 不存在。这是可访问范围内的缺失状态，不证明其他设备或备份不存在。R2 重建版负样本器不是旧训练仓库，也没有新权重。

后续最小步骤是：选定合法真实文献和独立问题/标注协议；提供或恢复本地 Embedding/Reranker 服务及权重哈希；冻结生产实际输入、节点/工具调用上限与持久费用账本；再申请明确任务数、内部调用数和人民币上限的真实端到端实验。若重新训练，使用新 Experiment ID 并记录数据、负样本、seed 和跨数据集协议，不改写历史 NFCorpus 排名。本轮没有开展这些收费或训练步骤。
