# 学术质量验证

## 中英文开放论文：片段级回归

在项目根目录执行。目录只存放公开原文，不提交 PDF；下载是可选步骤，脚本本身不联网、不调用模型或数据库。先安装锁文件中的依赖并生成 Prisma 客户端。

```sh
papers="$(mktemp -d)"
for id in 2020.ccl-1.21 2020.emnlp-main.550; do
  curl --fail --location "https://aclanthology.org/$id.pdf" -o "$papers/$id.pdf" || exit 1
done
node --import tsx evals/papers.ts "$papers"
```

脚本核对 PDF 的 SHA-256，再走项目本地 PDF.js 分段器。每篇取预先标记的三个完整片段，调用文献库同一提取函数，并检查四项摘录的关键内容、PDF 页码、原文起止位置。输出仅含计数、页码和检查结果。换版 PDF 或分段器变更需要人工复核索引，不能直接改预期让测试变绿。

| 论文 | 实测分段 | 方法 | 数据集 | 指标 | 局限 |
| --- | ---: | --- | --- | --- | --- |
| [联合依存分析的汉语语义组合模型](https://aclanthology.org/2020.ccl-1.21/) | 83 | 联合依存分析与语义组合，p.1 | CTB5、LCQMC，p.7 | 复述识别 F1 78.03%，p.1 | 与已有复述识别模型存在差距，p.9 |
| [Dense Passage Retrieval for Open-Domain Question Answering](https://aclanthology.org/2020.emnlp-main.550/) | 127 | 双编码器，p.2 | 五个问答数据集，p.4 | Natural Questions top-20 检索准确率 DPR 78.4%、BM25 59.1%，p.5 | SQuAD 为例外，p.5 |

两篇共 8 个目标字段均通过；这是**定点回归**，不是整库召回率、任意论文的准确率或在线模型实测。页码按 PDF 从 1 起计。中文论文摘要与表 6、7 的正确率数值不同（76.81% 与 76.37%），所以只核对一致的 F1，不替作者消解差异。

实际界面按权限从每篇召回的前 8 个片段中抽取候选句，不拼接也不补写。可点击单项返回对应片段，复制 Markdown 对比表时保留摘录与位置。未检出不等于原文未报告；作者对基线的描述、表格跨行、PDF 章节识别都可能导致误归类，引用前需核对。

## 三种不同的结果

1. `npm run eval`：9 个固定样例，CI 逐项比对预期，包括「应识别无效引用」和「应回退」等反例。结果在 `evals/reports/quality.{json,md}`，任一失败即非零退出。这里的 `fixtureP95Ms` 是测试函数耗时，不能作为线上基线。
2. 上述 PDF 回归：使用真实开放论文，检查片段级摘录，不调用模型。
3. `node --import tsx evals/replay.ts /private/capture.jsonl`：回放已授权、去标识化的模型实测，输出聚合 JSON。它不拉取生产日志、调用模型或鉴别采集者身份。尚未提供真实采样时，线上质量和 P95 均为**未验证**。测试中的模拟数据不能用于上线验收。

## 采样与延迟口径

- 先确定版本、服务环境、模型路由、并发、连续采样窗口和公开语料清单，不按结果筛选。按主要论文语言（zh/en）和任务（citation/planner/peerReview）分别统计，每次执行只分到一个预定组。各组至少 100 次、2 篇不同论文，六组都需满足门槛。这是最低覆盖约束，不是置信下界或代表性证明。
- Web/Worker 配置 OTLP 后，取 `agent.run` 完整服务端执行跨度（毫秒）。它包含这次调用中的项目检索、执行器运行、流消费、计费核验，不包含排队、浏览器传输与用户思考时间。断点续跑另算一次。不要用 `llm.request` 开流耗时或首 token 时间代替。每次重试保留独立 ID，超时或崩溃缺少完整跨度时用同一边界的看门狗实测耗时；不能还原的漏样需重新采样，不得剔除后报通过。
- 先对齐独立请求总数、跨度数及错误/超时数，确保未因追踪采样或筛选而漏掉失败。组内所有时延升序，第 `ceil(0.95 × N)` 项为 P95，无样本报 null；不对各组 P95 求平均。报告中没有预设延迟达标线。只有来源经复核的 production 样本可作为该版本线上基线，staging 结果独立保存。
- 原始输出和人审记录另行在受控目录保存，不写入追踪属性、不加入仓库或 CI 制品。按最小权限仅采集授权评测的模型输出，不含密钥、原始提示、用户标识、文件路径和会话。报告包含模型标签和发布标签，勿在这些字段填写私密值。

## JSONL 格式与验收

每行一个对象。下方**仅为格式示意**，不是实测。单行输入会返回样本不足。

```json
{"id":"trial-0001","at":"2026-01-01T00:00:00Z","environment":"staging","release":"example","model":"model-tag","operation":"citation","language":"en","paperSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","durationMs":1200,"outcome":"ok","output":"Example claim [1].","audit":{"reviewedAll":true,"sources":[{"source_id":"1","title":"Example","url":"https://example.org/a"}],"references":[{"key":"[1]","locator":"p. 2","supported":true}]}}
```

- 同一文件限一个环境与发布版本，每种任务固定一个模型标签或预登记的路由版本。id 为唯一匿名尝试编号，at 为带时区的 ISO 时间，paperSha256 为主论文原件的十六进制摘要，durationMs 为正数。outcome 为 error 或 timeout 时不填 output 和 audit，保留耗时并计入失败。成功则填原始 output；空字符串代表模型空答，算失败。
- **引文 ≥ 98%**：只在 citation 任务填写 audit。sources 是检索时真实可用的来源，允许附 doi。按 `citationChecks` 的键逐条核对：编号范围展开为各个 `[n]`，DOI 小写，参考文献链接标题按原文。每个键一条 references，记录原文页码或章节 locator；核验原件、文献身份和所有相关断言，任一不支持即标 false。全部人工核完才设 reviewedAll；键不齐、重复、缺人审或未能解析的格式不算通过。同一答复内同键只计一次。分别报告引用键支持率和整答通过率，两者都要达标；无引用、超时、缺证据都不能算整答成功。程序只能检查对应关系，不能取代对语义和标注可信度的复核。
- **规划 ≥ 99%**：planner 使用修复前的原始 JSON 数组或 tasks 数组，复用项目协议与节点守卫，并检查待执行状态、重复 ID、research 检索词和 read_file 项目相对路径。容错修复或兜底的可运行计划不等于原始规划合格。
- **审稿 ≥ 98%**：peerReview 使用最终 Area Chair 原文，检查 Summary、Strengths、Weaknesses、Score 和 Final Recommendation 五个二级标题、非空正文、1–10 整数分与解释及规定的推荐项。只评结构，不评研究判断是否正确。

退出码：0 为当前采样通过；1 有组不达标；2 覆盖不足；3 输入缺失、格式错误、重复 ID 或混合版本。每组都附总数、通过数、错误数、超时数、论文数和 P95。不要将小样本结果作为验收结论。

## 项目检索：预算、降级与执行计划

- 纯问候等直答请求跳过项目召回；一般提问最多取 8 篇，比较/综述最多 16 篇。对应每路 40/64 个片段的上限。文献库面板显式检索不受此 Agent 限制。项目证据按排名取前缀，最多 6,000 个 UTF-16 单元和 3,072 个估算 token。ASCII 三字符、非 ASCII 每个 UTF-16 单元粗计一 token；不代表计费或整轮提示的精确 token 数。
- 仅查询侧的远程向量请求使用 3 秒软超时。连接失败、服务错误、格式错误或此超时触发时，仅用同权限范围内的 FTS 候选，不切换向量空间。无版本或版本与当前模型不符的旧文档仍参与全文检索，需重建索引才能参加语义召回。写入侧不会吞掉嵌入错误。用户取消或任务截止会中止外部请求，不会改走其他供应商；数据库执行中的 SQL 由驱动返回后再检查取消信号。
- 通过 OTLP 查看 `retrieval.hybrid` 的 `retrieval.mode`、`retrieval.fallback_reason`、候选数和结果数，按 `retrieval.embedding`、`retrieval.db`、`retrieval.rerank` 区分耗时。上下文预算见 `agent.run` 的 `retrieval.evidence_papers`、`retrieval.evidence_chars` 和 `retrieval.estimated_tokens`。不将原文、问题或凭据写进这些属性。
- 在已启用 pgvector、已迁移的本机**一次性测试库**，以测试库属主设置 `DATABASE_URL`（回环地址、数据库名含 test）、`SCHOLAR_TEST_JOB_DB=1`。执行 `npm test -- src/lib/__tests__/project-rag-postgres.test.ts` 验证版本隔离、FTS 兜底和 70 篇合成语料上的中英首条命中。它不代表真实论文召回率。
- 同一测试环境运行 `SK_RETRIEVAL_PLAN_ROWS=32768 node --import tsx evals/retrieval-plan.ts`。仅使用事务内临时表，可选 8,192（默认）、32,768 或 65,536 个合成片段，每个租户可见四分之一。两个租户、两个查询、三个 K，共核对 12 组、1,376 个名次。脚本输出 EXPLAIN ANALYZE 计划节点、命中索引名和最近秩 P50，不包含网络、鉴权、FTS 和精排。
- `exact-reference` 对限定范围按距离和 ID 精确排名后截取；`scoped-exact-limit` 使用项目真实的参数化距离表达式，在精确 Top-K 内排名。两者任一 ID、名次或返回条数不符即失败。另列 `unguarded-control` 作为诊断对照：直接按距离排序时，全局 HNSW 可能先于项目和版本过滤生效，即使条数足够也可能改变名次。优化器选择随规模和统计信息变化，并不要求对照组必然失配。
- 本次 32,768 条合成数据试验中，旧对照有 4/12 组排名不同，精确限量方案 12/12 组全部一致。以准确性换取的代价是精确方案需要计算所有候选距离，不能把本地结果表述成无条件提速或生产 P95。保留现有向量库和 HNSW 索引；以后若采用分区近似召回，需另外验证逐租户召回率和延迟。

## 双语离线检索质量门禁

运行 `node --import tsx evals/retrieval-quality.ts`（或 `npm run eval:retrieval`）。结果写入 `evals/reports/retrieval-quality.json`。这项门禁不联网，固定使用本地哈希向量和词项精排，不使用外部密钥。

- 44 条自编合成片段，中文、英文各 8 个问题。每题各有一个直接答案（相关度 2）和一项补充材料（相关度 1），其余按不相关处理。包含同标题、相近主题和中文 PDF 拆字等回归。候选按文本排序，标签和文档 ID 不传给打分函数。
- 两路召回分别取本地向量点积与词项打分前 40，复用项目的 RRF 合并、项目精排与上下文截取，再对前 5 项按问题求平均。词项召回是内存代理，不等于 PostgreSQL 的全文排序；真实 SQL、版本隔离和跨租户检查由独立数据库测试覆盖。
- 每种语言至少 8 题，Recall@5 ≥ 0.90、nDCG@5 ≥ 0.80、MRR@5 ≥ 0.80，且不得有题目完全漏检。Recall 按两篇相关文献计，nDCG 使用指数增益与对数折扣，MRR 取首个相关结果的倒数排名。任一组不合格就非零退出。该结果不能代替真实语料、人工引文审阅或线上模型评测。
- 词法处理会合并相邻汉字之间的 PDF 分隔空格，不修改原文、页码、引用偏移和已发布的 V1 向量。旧全文索引需要重新入库后才能获得相同的拆字修复。

## 项目数据的第三方接口范围

配置公共搜索使用的 Cohere 或 HTTP 精排密钥不会自动授权项目片段外发。项目默认使用本地词项精排。只有明确设置 `PROJECT_RERANK_PROVIDER=cohere` 或 `bge-http` 才调用选定的一家，失败回退本地；不向另一家重发，也不附内部预览链接。项目身份以文档 ID 为准，同标题版本独立保留。缺少当前版本索引时跳过远端查询向量调用。

组织的非空 `allowedProviders` 目前只枚举大模型，不能授权其他项目数据接口，因此项目入库和检索在这种策略下使用本地解析和独立标记的本地向量，不做外部题录补全、向量化或精排。策略切换后，旧向量仅在指纹一致时参与召回；其他文档仍可全文检索。空列表按部署方的显式配置执行。这里的限制只针对项目解析和检索，不等于关闭 Agent 生成、公共检索、存储等其他服务。
