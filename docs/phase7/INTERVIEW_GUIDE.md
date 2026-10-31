# ScholarKernel Phase 7 面试讲解提纲

## 1. 这次 Phase 7 做了什么？

从已验证的 Phase 6 commit `62055ecc` 建立隔离分支，修了两个 Windows 本机基线问题，补了证据约束的同行评审执行器状态，修正新会话 Playwright 的等待时序，并把 GitHub Actions 拆为质量、集成、构建、浏览器 jobs。没有重写已存在的 Durable Job、RAG 或 UI。

## 2. 为什么基于 Phase 6，而不是 main 或 production-closure？

Phase 6 是祖先关系清楚、包含 31 个后续提交的已验证基线。`fix/production-closure` 与它明显分叉，带有 staging 运行与受限状态；整支合入会混入大量改动。旧设备 commit `8c4c3ae...` 在 Git 对象库和远端都不存在，所以没有声称恢复。

## 3. PDF 为什么在 Windows 上失败？

`pdfjs-dist` 检查目录字符串是否以 `/` 结尾。原代码用 Windows `path.sep`，传入反斜杠路径，PDF.js 在加载前直接拒绝。现在将目录分隔符转成正斜杠并保留 `/` 结尾，既符合 PDF.js 校验，也可由 Windows Node 文件系统读取。

## 4. Agent 如何避免引用幻觉？

同行评审节点之前若有检索步骤，执行器会将可验证来源 URL 和 citation 列表显式放入 Reviewer/Area Chair 上下文。检索失败或没有可核验来源时，依赖文献的审稿 group 以错误状态结束，不再继续生成看似有引用的审稿。fixture 测试验证了 URL 传递、无来源拦截和失败说明；这不是模型质量评测。

## 5. 如何处理 partial workflow 的错误？

如果前两个 reviewer 已完成而 Chair 失败，失败节点状态要保留，循环不能再把 group 后续节点改回 running。最终回答会附上未完成节点说明，避免成功 reviewer 文本遮盖失败。取消等待也会返回含 AbortError 语义的错误，便于调用方区分取消和成功。

## 6. Playwright 为什么改等 POST？

新建对话由 `POST /api/conversations` 返回会话摘要并直接写入 store；不会随后发出 `GET /api/conversations/{id}`。原测试先等 URL，再等待这个不存在的 GET，且事件监听注册得太晚。新测试在点击前监听 POST，核对其返回 ID 和 URL ID，再按输入框状态发送。

## 7. 本轮测试证明了什么？

质量集 25 个文件 142 项通过；workflow 8 项通过、1 项遵循项目既有过滤规则跳过；PG18.1 集成 12 文件 29 项通过；typecheck、lint、build、E2E 5 项和 migration/schema parity 通过。模型、搜索和生成结果由 fixture/mock 提供。没有真实模型调用，PG16 的远端 job 未运行。

## 8. RAG 的新实验是什么？

只跑了集成测试内的 synthetic BM25 基准，最新一次独立串行运行中 100/1,000/5,000 chunks 的本机 p95 约 11.38/49.67/357.03 ms。不同运行间有波动；没有 embedding、reranker、真实论文集或并发流量，因此不应把这个数字包装成端到端生产性能。

## 9. 微调 reranker 的实验结论是什么？

Phase 6 文档记录 NFCorpus test 上 3 seed 微调平均 nDCG@10 0.5589、预训练 0.5501，点差 +0.0088；逐 seed 区间并非都高于 0，且发现部分 corpus overlap。本轮没恢复独立研究 repo/checkpoint，也没有复算；答案生成和 Single/Multi-Agent 质量比较仍没有真实结果。

## 10. 是否可以部署生产？

不能据本轮证据作此结论。CI YAML 已拆分并静态解析，本地 build/E2E 通过；但没有 GitHub Actions 实际结果、PG16 本机测试、Docker daemon、真实模型 provider 或生产服务验证。本轮没有 push 或部署。

## 11. 下一步是什么？

先触发 Phase 7 分支的 GitHub Actions 并确认 PostgreSQL 16 migrations/parity；再恢复并哈希校验独立 reranker 源码、数据和权重；最后用预算明确、标注方案冻结的独立评测完成生成与多 Agent 对照。
