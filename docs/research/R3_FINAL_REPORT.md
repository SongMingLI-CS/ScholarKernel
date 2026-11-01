# R3：真实答案盲评准备与 RAG 工程核验

本轮没有新增付费调用、没有填写人工标签、没有启动训练，也没有运行剩余 27 组实验。可验证的成果是原始 Pilot 审计、独立盲评材料、评分防护及真实源码的离线集成验证。当前不能判断任何 Agent 条件的回答质量更优。

## 原始数据与分支保护

从已核实且干净的 R2 `9b00604` 建立工作树 `work/ScholarKernel-r3`，分支为 `research/r3-answer-quality-agent-evaluation`。其祖先包括 `66069e6`、`76b63b6` 与稳定基线 `ce49accc6e664e47ba0b65dd83f36c4d2e69f005`。稳定分支、R1 完整学习分支及既有工作树保留；本轮没有推送、合并或部署。

原始数据保留在 `docs/research/artifacts/r2/`、工作区外置检查点 `work/r2-authorized-one-task-pilot/`，以及原交付目录 `outputs/R2_20261031_authorized_pilot/`。本轮只读这些文件，SQLite 通过 `mode=ro` 打开。

`artifacts/r3/coordinator/original-hashes.json` 记录 39 个原始及校验输入文件的逐文件 SHA-256。审计验证历史导出哈希、完整 fixture 的规范 LF 哈希、原运行器与预算源码哈希、manifest、问题与证据、10 次 Prompt/Request 哈希、父节点消息、最终回答、账本响应及 Usage；生成后再次校验。未发现原回答、证据或 Usage 被替换。

结果为 1 个问题、3 个条件、10 次已完成调用，Usage 缺失 0、失败 0、重复调用 ID 0，未发现 Mock 混入。三个条件的首个 Analyst 请求 payload 完全相同，各自执行一次，是设计内的重复输入；不能将其描述为“没有任何相同请求”。10 个供应商响应 ID 均不同，账本没有自动重试记录。证据位置：`artifacts/r3/audit.json`、原 `pilot-results.jsonl`、本地原 `budget.sqlite`。

## 已验证的资源消耗

全部响应记录的模型为 `deepseek-flash`，fingerprint 均为 `bc19ba97cbe016479903222bb1578db6`。配置期望版本为 `DeepSeek-V4.1-Flash-1017`；返回字段没有独立证明该日期版本，只能确认记录中的模型与指纹一致。

- A：2 次调用，输入 583、输出 291 tokens；组耗时 3,433.238 ms；估算 0.003494 元。
- B：4 次调用，输入 1,586、输出 856 tokens；组耗时 7,592.214 ms；估算 0.010020 元。
- C：4 次调用，输入 2,274、输出 974 tokens；组耗时 7,912.387 ms；估算 0.012340 元。

合计输入 4,443、输出 2,121 tokens，缓存命中 0、未命中 4,443。按历史冻结的每 token 输入 2、输出 8 micro-CNY 计算，保守估算合计 **0.025854 元**，原账本 held=0。供应商确认费用仍为 `null`；这不是已核对的最终账单。本轮新增收费为零。组耗时是客户端顺序执行的观察值，包含本地处理开销，不是模型服务端纯推理时间或重复测量均值。

真实拓扑、公平性及绝对/相对资源差异见 `R3_AGENT_COMPARISON.md`。

## 人工盲评与评分修正

`artifacts/r3/reviewer/review.html` 是可离线打开的人工标注页面；同目录 `packet.jsonl` 仅包含随机 Blind ID、经 fixture 和原 Prompt 交叉验证的原问题、原回答与原证据。顺序重新随机化，条件映射存于独立的 `coordinator/annotation-key.json`。只向评审者发送 reviewer 文件夹。

目前人工完成 **0/3**。没有确认的原子论断、人工标签、双人复核或裁决结果。Citation Support、引用支持精度、回答完成质量、不确定性表达质量及质量排名全部 **Not Evaluated**；不做显著性检验。引用能解析不等于来源支持论断。来源摘录的充分性及 fixture 标签是否适用于该摘录仍需人工复核。

新增 `scripts/research/r3_evaluation.py` 提供审计、随机盲评包、哈希保护、配置冻结校验和严格人工评分入口。拒绝 pending/disputed、部分完成、Mock、未知/重复 Blind ID、被改写的答案/证据/问题、未声明人工确认与全覆盖的论断；缺失 Usage 报错，不按零费用处理。所谓“全覆盖”依赖标注者声明，程序不能证明其没有遗漏。

修复 `scripts/acceptance/answer_eval.py` 的一个真实评分缺口：标注中填入“存在于来源表、却没有出现在回答中的引用 token”曾能得到支持计数；现在要求 token 实际出现在原回答。对应反例测试先失败，再通过。原始结果没有重写。说明与操作见 `R3_CITATION_ANNOTATION.md`。

独立复核另发现 R3 区分“无引用/无效引用”后未重算聚合计数的问题，已通过先失败的回归测试修正：逐条与各条件汇总现在使用相同口径。审查子任务随后因使用额度中止，未将其记作完整独立审查；剩余部分进行了本地源码复核和下述测试。

## Academic RAG 与研究恢复

新增 `src/lib/__tests__/r3-rag-e2e.integration.test.ts`：使用有明确来源许可的两页工程 PDF，实际调用上传解析与保存 API、真实 PDF.js、chunking、PostgreSQL、BM25/Dense 接口、RRF、重排/降级、生产 AgentExecutor 和 SDK 流式处理，检查页码、chunk ID、重复证据快照、父节点结果进入后续 Prompt 及最终引用映射。

Embedding、Cross-Encoder 和回答模型均为 Mock；工作流冻结并跳过模型规划。这是工程连通性证据，不是真实学术数据检索收益或真实答案质量结果。输入 PDF 是自编工程 fixture，不是研究论文数据集；没有新增教学功能。完整 trace、配置和源码哈希见 `artifacts/r3/rag-e2e-trace.json`、`research/configs/r3-rag-offline.json`、`artifacts/r3/rag-offline-freeze.json`。

检索源码最多取 1,400 字符 snippet，推理序列化再取 360 字符预览；生产 SDK 还配置一次重试并允许工具循环。R2 固定黄金证据 Pilot 不覆盖这些行为。当前尚无生产完整运行级别、与 R2 账本等价的费用硬门验证，因此不能直接迁移 Pilot 的授权和费用上限到完整 Agent。细节及真实实验阻塞项见 `R3_RAG_E2E_READINESS.md`。

旧 Mac 已由用户说明无法访问。本轮重点目录检查未出现独立 reranker checkout，默认 Hugging Face hub 缓存目录不存在；没有得到可用的原 checkpoint。历史恢复状态保持缺失，未改 NFCorpus 排名、未复制教学代码、未伪造训练记录。新实验须另建 ID，并冻结数据许可、模型 revision、权重哈希、负样本、seed 和评价协议。

## 验证与复现

以下命令在 R3 仓库根目录执行。Python 使用已存在的 `..\r2-python\Scripts\python.exe`：

```powershell
..\r2-python\Scripts\python.exe -m unittest discover -s scripts/research -p 'test_*.py'
..\r2-python\Scripts\python.exe -m unittest discover -s scripts/acceptance -p 'test_*.py'
npx tsc --noEmit
npm run lint
npm run test:quality
npm test
git diff --check
```

本轮研究 Python 37/37、既有 acceptance Python 24/24、质量测试 142/142 通过；TypeScript、ESLint、Diff Check 通过。隔离数据库测试 16/16 通过，覆盖新完整链路、已有文档索引、R2 深度实验与边界单元测试。盲评页面 Chromium 实际浏览器测试 1/1 通过，验证条件信息不进入页面、无外部请求、未经人工操作导出的仍为 pending。

全量 `npm test` 为 317 通过、4 失败、21 跳过；修改前为 317 通过、同名 4 失败、20 跳过，新增跳过来自显式需要隔离 DB 的 R3 测试。四项仍是 proxy-gateway 的 `next/server` 模块解析、settings GET/PATCH 的 500，以及 agent/run 的 Prisma 计费 mock。没有为刷绿修改这些无关模块。逐项日志与失败名称对照位于 `artifacts/r3/validation/` 和 `validation.json`。

提交内的验证日志副本仅清理行尾空白和末尾多余空行；工作区原日志保留。PDF fixture 通过 `.gitattributes` 标为 binary，防止 Windows 自动换行破坏其字节哈希与 PDF 偏移。

下一步先由独立人工标注者完成 reviewer 材料并交回 JSONL。核对供应商账单需要用户提供脱敏账单；恢复模型需要可访问的独立仓库/备份或明确的新训练材料。任何真实端到端模型调用、后续任务或新增费用均需另行限定授权，本轮不自动执行。
