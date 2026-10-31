# SciFact → NFCorpus Reranker 研究计划

## 研究目标与当前证据

目标不是证明一个旧 checkpoint “有效”，而是辨析负样本构造是否影响 Cross-Encoder 跨领域排序，及收益来自召回、条件排序还是数据分布。当前只有历史离线产物；checkpoint 和独立训练仓库未在当前 Windows 可访问目录恢复。nDCG 保存字段存在口径错误，按 TREC/BEIR 线性 gain 复核的旧模型点差约 +0.004315；这只是保存结果的描述性观察，不能当成重训、显著性检验或因果结论。

## 可证伪假设

- H1：固定候选池和样本预算后，BM25 hard negatives 会提高词项匹配型错误上的排序，但不一定改善 Dense-only 召回遗漏。
- H2：Dense hard negatives 可提供词面不相似的近邻错例；若弱标签把尚未标注的相关文献当负例，收益会被 false-negative noise 抵消。
- H3：Mixed negatives 在多个领域上可能比单一挖掘器稳健，但结果取决于每类负例数量与标签覆盖；不可预期必然胜出。
- H4：提升若只出现在 reranker candidate pool 已包含 qrel positive 的 query，主要是条件排序收益；对候选集之外的 qrel 不会产生 end-to-end 改善。

这些是假设，不是现有 NFCorpus artifacts 证明的机制。

## 负样本比较设计

四组：Random、BM25-hard、Dense-hard、Mixed。每个 query 保持相同 positive pair、总 negative 数、候选文本预处理、模型初始权重、训练步数、batch、optimizer、learning-rate schedule 和 checkpoint 选择规则；每个策略至少 5 个训练 seed。先运行冻结的 SciFact train/dev 管线用于开发，记录有多少负例后来在其它可用 qrels 中被标成 positive，并报告 label-noise audit。Hard negative 排除该 query 已知所有正例，但明确注明 incomplete qrels 仍可能造成 false negatives。

推荐起始预算：每个 query 4 个负例，Random 4；BM25 4；Dense 4；Mixed 2 BM25 + 2 Dense。此配置与旧 Phase 6 的每 query 4 个 BM25 negative 总量可比；策略间不得再改总 pair 数。所有排序按固定规则、固定 query 顺序、相同 tokenization/max length/batch 完成。

## 数据和模型隔离

1. SciFact train 用于更新权重；SciFact dev 只用于预先规定的 checkpoint 选择和训练失效诊断。
2. 已经反复查看过的 NFCorpus test 只能作为历史描述性分析，不再承担“未触碰确认集”角色，也不用于负例或参数选择。
3. 在下载新数据前，挑选一个有可核验许可、领域不同、qrels 足够、与训练/dev 文本交集较少的确认数据集；先固定名称、版本、split、下载 SHA-256 和唯一评估一次的规则。数据是否适合还需许可与 query/corpus 重叠审计，本文件不授权下载。
4. 固定 pretrained Cross-Encoder 与 tokenizer 的确切 revision，并对每个策略所有 seed 使用同一初始化；保存模型目录 SHA-256。
5. BM25 与 Dense candidate recall@50/@100、Hybrid/RRF Recall@100、reranker conditional nDCG@10、end-to-end nDCG@10 和 MRR@10 分开报告。至少给出候选池 qrel 覆盖率与零覆盖 query 数。

## 分析计划

- 主要比较：确认集上的 end-to-end nDCG@10，按 query 配对；报告每策略 5+ train seed 的均值与 seed 标准差。
- 区分两种不确定性：query bootstrap 在每个 seed 内配对比较；训练 seed 作为独立重复层汇总。不可把 query-bootstrap CI 说成 training-seed uncertainty。
- 预先注册一个 primary comparison 和多重比较处理办法；其它指标和 subgroup 作为次要或探索性分析。
- 错误分类由盲化模型系统 ID 的人工审阅完成：candidate miss、hard negative false-negative、lexical mismatch、semantic mismatch、truncation/context failure、ranking swap。
- NFCorpus 词长、relevance-count、重叠筛选分组只可生成新假设，不作为本轮显著性结论。

## 最小阶段与停止条件

1. 恢复代码/权重并核 checksum；若失败，先停止“复现旧结果”声明。
2. 复核数据来源、许可、分割和历史负例生成器；对 tiny synthetic fixture 测试四种采样策略的确定性与去重。
3. 用固定 train/dev 做 pilot，确认 loss、数据计数、硬件和存储；只评估 train/dev，不打开确认集。
4. 锁定配置、seed 清单、主指标、分析脚本与保存目录；生成配置 hash。
5. 依次跑四策略与所有 seed，先自动验证完整性和 checksum，再一次性打开确认集。
6. 若数据/权重来源不明、qrels 对齐失败、seed 崩溃、负例发生泄漏或确认集被用于模型选择，暂停并记录偏差，不通过删 query 或重试 seed 隐藏失败。

## 还没有执行的工作

- 没有恢复旧 Mac 仓库或验证旧 checkpoint。
- 没有新训练、下载模型/数据、跑新的 SciFact/NFCorpus inference。
- 没有真实 Academic RAG answer generation 或人工 Citation Support 标注。
- 没有新确认集；先完成许可审查和 artifact 搜索，再明确预算。

## 后续三项交付的衔接

1. **恢复旧研究**：优先找旧 Mac 上独立仓库、原始实验输出和 checkpoint；对每个恢复文件重算 SHA-256、核 model/data revision、训练配置与原始 qrels。当前 Windows 未找到；旧 Mac 不在访问范围。若找回失败，任何重训都用新 experiment ID 和固定配置，明确标成新结果。
2. **真实 Academic RAG 评测**：把先前准备的 30 条请求作为固定 pilot 输入；开始生成前定位源文件、校验 query IDs 和输入 hash，冻结模型/provider/revision、prompt、retrieval config、sampling 参数、最大输出长度、失败重试规则和总调用/费用上限。保存逐条回答及证据快照，再由人工按原始证据判 Citation Support；公开 numerator/denominator、歧义规则和双人分歧处理。此工作不属于本轮，没有生成回答、调用模型或人工标注；30 条请求在本轮未定位到可复核文件。
3. **可信 ML/DL 研究**：先分析 SciFact 微调模型在 NFCorpus 泛化较弱的可证伪解释，再在冻结开发流程中比较 Random/BM25/Dense/Mixed negative、至少 5 个 training seed 及独立跨数据集确认；报告 candidate recall、conditional ranking、end-to-end ranking 和 label-noise。已多次查看的 NFCorpus test 不作后续调参集。
