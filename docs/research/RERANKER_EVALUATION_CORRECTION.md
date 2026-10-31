# ScholarKernel Reranker 评测修正

核验日期：2026-10-31。修复分支 `research/reranker-evaluation-correction` 从稳定基线 `ce49accc6e664e47ba0b65dd83f36c4d2e69f005` 建立。R1 分支保持在 `3e2686b`，`06e4d0b`、`48f7eb6`、`3e2686b` 和全部课程材料保留。没有 cherry-pick 整个 R1，也没有修改 Agent、前端、数据库或生产检索逻辑；未推送、合并、部署。

## 1. 已验证的计算事实

历史 NFCorpus JSONL 的相关性等级为 **1、2**：完整集 323 个 query 的 embedded qrels 共 11,758 个 grade-1、576 个 grade-2 标注。它们在七个系统间逐 query 完全一致。当前可访问工作目录未找到官方原始 `qrels/test.tsv`；本轮核验的是已提交 qrels 副本，不能声称重新验证了原数据下载。重算工具支持 `--qrels <restored-test.tsv>`，恢复后要求与完整集逐项一致。

错误公式为 `DCG=Σ(2^rel−1)/log₂(rank+1)`，但 `IDCG=Σ1/log₂(rank+1)`，分子按等级、分母按二值。一个 grade-2 正例排第一时旧值为 3，正确归一化值为 1。预训练与三个 seed 的 1,292 个保存值中 **193 个 >1，最大 3**；保存值与该旧公式的最大误差为 0。七个完整系统均受影响；历史 overlap-filtered nDCG 和基于它们的 bootstrap 区间同样不可沿用。SciFact 的二值 qrels 不触发这项 graded-gain 差异，但本机缺少原研究材料，未重新运行 SciFact。

修正协议 `trec-linear-gain-v2`：DCG 与 IDCG 都直接用 qrel relevance grade 作 gain；前 10 个排序计算 DCG，IDCG 从全部正例按 grade 降序取前 10。未标注和 grade-0 文档为零；Recall@5/10/20 的分母是所有 `rel>0` 文档，MRR@10 取前 10 中首次正例的倒数排名。重复 doc ID、非有限/负 grade 拒绝输入。无正例 query 显式排除并计数；本数据排除数为 0，所有 323 query 等权宏平均，零命中 query 保留。

依据：[TREC `m_ndcg_cut.c`](https://github.com/usnistgov/trec_eval/blob/main/m_ndcg_cut.c) 的 gain/discount/ideal 定义；[BEIR `evaluation.py`](https://github.com/beir-cellar/beir/blob/main/beir/retrieval/evaluation.py) 将 nDCG/Recall 交给 pytrec_eval 并宏平均。BEIR 默认删除 query ID 与 doc ID 相同的结果，本数据没有这种 ID。重算保留 JSONL 的原始排序和 tie 顺序，不重新按 score 排列；没有调用外部 trec_eval 二进制做逐条交叉验证，因此不宣称任意 tied-score 输入与其他实现排序完全相同。

## 2. 修正结果与描述性观察

| 系统 | nDCG@10 | Recall@10 | MRR@10 |
|---|---:|---:|---:|
| BM25 | 0.306945 | 0.149150 | 0.515083 |
| Dense | 0.316673 | 0.154988 | 0.507654 |
| Hybrid | 0.336756 | 0.161469 | 0.546190 |
| Pretrained reranker | 0.354809 | 0.166475 | 0.579454 |
| Fine-tuned seed 20261030 | 0.358888 | 0.167237 | 0.578021 |
| Fine-tuned seed 20261031 | 0.358211 | 0.168265 | 0.578713 |
| Fine-tuned seed 20261032 | 0.360271 | 0.169302 | 0.582746 |

三 seed 的 nDCG 算术均值为 **0.359123**，相对 pretrained **+0.004315**，替代错误口径的约 +0.0088。先在每条 query 平均三个 seed 的指标，再与 pretrained 比较：**91 提升、58 下降、174 持平**（容差 1e-12），替代原 96/62/165。逐 seed delta 为 +0.004079、+0.003402、+0.005462。这是多个 checkpoint 指标平均，不是模型 ensemble。Recall 和 MRR 重算与保存值完全一致。

已保存的历史去重敏感性排名也重算：pretrained 0.354647，三 seed 均值 0.359069，delta **+0.004422**，同为 91/58/174。本轮没有重新过滤、补齐排名或运行检索；该视图不等于无重叠新语料实验。未重报旧置信区间，也不据点差声称统计显著或稳定跨领域泛化。

候选检查：四个 reranker 的候选列表在 323/323 query 上与 Hybrid 原始 Top-50 **顺序完全相同**，输出各为候选集合的完整排列。Top-50 平均正例 recall 0.254533；零覆盖 **62**、部分覆盖 242、全部覆盖 19。

| 候选阶段 | 平均 positive recall | 零正例 query 数 |
|---|---:|---:|
| BM25@100 | 0.236894 | 74 |
| Dense@100 | 0.311450 | 51 |
| 两路各 Top-100 并集（最多 200） | 0.356943 | 40 |
| Hybrid/RRF@100 | 0.313715 | 49 |
| Hybrid/RRF@50 | 0.254533 | 62 |

这些观察提示融合与候选截断也会造成覆盖损失，不能全部归因于 reranker。改变候选深度会改变计算成本，未来实验需冻结深度并分别报告 candidate recall 与固定池内排序。

事后分层（仅提出假设）：正例数 1 / 2–3 / ≥4 的 query 数为 23 / 39 / 261，平均 seed delta 为 0 / +0.000525 / +0.005261；按 whitespace 词数 ≤1 / 2–4 / ≥5 分组，query 数 103 / 124 / 96，delta 为 −0.001586 / +0.006864 / +0.007353。分组粗糙、样本不平衡且事后选择，没有因果识别或多重检验控制。

## 3. 真正迁移的代码与可追溯证据

- `scripts/acceptance/retrieval_metrics.py` 是共用指标实现。现有 `recompute_scifact_evaluation.py`、`evaluate_nfcorpus.py`、`evaluate_nfcorpus_overlap_sensitivity.py` 均改用它；后两者不再从缺失的独立仓库加载 `metrics.query_metrics`。敏感性脚本同时重算 full/filtered 两侧，防止混用旧 full 指标；并核对恢复 TSV 与保存 qrels。
- 从 R1 仅选择性移植 `nfcorpus_audit.py` 的候选/seed/分层复核及相关测试，nDCG 委托给共用实现；新增 `recompute_nfcorpus_metrics.py` 做只读批量重算。
- 修正产物为 [聚合与校验数据](artifacts/nfcorpus-v2/metrics.json)、[逐查询指标](artifacts/nfcorpus-v2/per-query.jsonl)：14 个输入文件（完整、历史敏感性各七个），4,522 条逐查询记录。记录原文件字节 SHA-256、LF 标准化 SHA-256、每条 ranking hash、query 数和协议。输入文件、qrels、score、ranking 未改写；测试在重算前后比较全部输入哈希。
- 16 算法课程、数学教程、gallery、TODO、合成分类器及 PyTorch 教学项目均留在 R1，本分支没有 `research/ml-foundations/`。

复现：`python -m unittest discover -s scripts/acceptance -p "test_*.py" -v`；`python scripts/acceptance/recompute_nfcorpus_metrics.py`。后者只写新派生目录，并拒绝写入历史 artifacts 目录。离线重算不需 checkpoint；未来完整模型 inference 仍需恢复独立研究环境。

## 4. 回到 Academic RAG 产品的最小后续工作

**研究材料恢复。**当前可访问的任务 work 目录和 `F:\Projects\Github\SongMingLI-CS` 未找到独立 `ScholarKernel-reranker` checkout、模型权重或原始 NFCorpus TSV；旧 Mac 不可访问，不能断言数据丢失。优先取回 Git HEAD/未提交源码、原始/processed 数据、pairs/negative 生成器、原始排名日志、tokenizer/config 和全部 checkpoint。历史 seed-30 SHA-256 `81e76d68e3a50f482ace7dceb72be2d21ef89909eb6933bcbeda0bdca7b104cb` 使用目录相对路径+文件内容的算法，不能当作单个权重文件 hash。恢复后对齐该算法、模型 revision 和数据 manifest，再做本地加载 smoke；找不到时新训练必须用新 experiment ID。

**真实请求位置纠正。**稳定基线实际文件 `docs/phase6/artifacts/answer-eval-requests.jsonl` 是 **20 行、10 个任务、single-agent/multi-agent 各 10 行**，模型 `pending-selection`、budget 4096、全部 pending，没有答案；R1 及其他三个本地副本也为 20 行。所谓“已有 30 条请求”未在这些副本证实。fixture 是 `docs/acceptance/fixtures/citation-support-v1.jsonl`：10 个 SciFact dev claim/evidence，非 30 个独立 query。请求记录的 taskset hash `76948ca51d1b024dd6fe08d503b93c64de3bb69bef0e4f6d647352ca7073d338` 与 fixture Git blob/LF 字节一致；Windows CRLF 工作副本 hash 不同，证据文本相同。

当前 `answer_eval.py prepare` 已支持 single / multi-no-collaboration / collaborative 三个变体。本轮仅离线执行 prepare，在会话 `work/evaluation-correction-30-pending.jsonl` 生成 **新的** 10×3=30 行 pending 请求，未覆盖历史文件、未调用模型；它不是找回的历史 30 行或生成答案。旧 `multi-agent` 在评分器里映射为 `multi-agent-no-collaboration`。

**服务与采集配置。**接口已有 `src/lib/document/embedding-gateway.ts`（model/revision/dimensions 校验）、`rerank-gateway.ts`（`LOCAL_RERANKER_API_URL/MODEL/REVISION` 和响应核验）、稳定 document/chunk IDs、Agent 执行与 token usage 记录。`.env.example` 提供本地接口模板；本轮工作树没有运行凭据和端点配置，未验证真实模型服务在线。历史 pretrained 为 `cross-encoder/ms-marco-MiniLM-L6-v2@c5ee24cb16019beea0893ab7796b1df96625c6b8`，运行前需与恢复权重对应。

最小缺项是冻结 provider/model/revision、prompt、temperature/seed、每条件总 token 和费用上限、重试/超时、语料和 chunk hashes、检索配置；为三个变体提供可审计的真实执行适配器，记录实际拓扑/中间消息/证据及 provider usage。当前 `answer_eval.py` 只 prepare/score，prompt 中写“多 Agent”不能证明真实执行了该条件。准备请求给的是黄金证据，先用于 answer-grounding pilot；若验收完整 Academic RAG，还要走文档入库与检索、保存实际候选/引用轨迹。人工需拆原子事实、按原始证据标 supported/partial/contradicted/insufficient，并复核分歧，之后才计算 Citation Support Rate；本轮没有答案或人工分数。

**尚未验证的研究假设。**负例分布、false negatives、query 写法、领域和截断可能解释 SciFact→NFCorpus 收益弱，现有观察不能证明原因。后续固定 base/tokenizer revision、positive pairs、负例总数、训练预算和 candidate pool，在 SciFact train/dev 比较 Random/BM25-hard/Dense-hard/Mixed（可先统一 4 negatives/query、Mixed 2+2），至少 5 个训练 seed；事先锁定主指标和独立跨域确认数据/许可。已多次查看的 NFCorpus test 只保留为描述性结果，不参与调参或选择 seed。

## 5. 验收

Python 评测/答案评分测试 **22/22 通过**，覆盖 graded ideal=1、手算反序、未标注/零等级、截断、重复/非法值、macro、真实文件哈希不变、相同候选池，以及 full/filtered 同协议的管线回归。项目 `test:quality` **142/142 通过**；`npx tsc --noEmit --incremental false`、`npm run lint` 通过。

稳定基线与修复分支的完整 `npm test` 均为 **308 passed / 4 failed / 19 skipped**，失败名称一致：proxy-gateway 的 Next ESM `next/server` 解析、settings GET/PATCH 返回 500、agent/run mock 缺少 `userBilling.createMany`。本轮 TS/产品源码 diff 为零，故没有擅自修这些无关模块。真实模型 inference、生产服务端到端运行和人工答案评测均未执行。
