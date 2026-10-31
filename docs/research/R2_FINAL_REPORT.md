# R2 最终报告（含后续明确授权的单任务 Pilot）

日期：2026-10-31。分支 `research/r2-retrieval-deepseek-offline`。离线初版提交为 `66069e6`，基于评测修复 `76b63b6`；Phase 7 稳定分支和 R1 保留。未推送、合并或部署。

## 当前结果与执行边界

R2 任务书最初仅授权离线工作。离线准备完成后，用户另行明确授权：**仅 1 个任务 × 3 条件、最多 10 次内部调用、消费上限 0.50 元，其余任务不执行**。本报告以这项后续授权为准。

- 已完成 **3 组、10 次真实 DeepSeek 调用**，任务为 `scifact-dev-3`；其余 **27 组未执行**。
- 三条件真实调用次数为 A=2、B=4、C=4；节点顺序和共享消息均记录，未仅用角色名称冒充拓扑。
- 十次响应均报告 `deepseek-flash`，system fingerprint 相同；版本对应关系依据执行前官方文档，不能仅凭 alias 保证后端永久不变。
- 供应商 Usage 合计：输入 **4,443 tokens**、输出 **2,121 tokens**，缓存命中为 0。全部调用的实际输入与输出都在 6000/1024 上限内。
- 按已核验高峰价及实际 Usage 保守估算 **0.025854 元**，远低于本次 0.50 元上限。**这不是已核对的供应商账单**；没有另行调用余额/账单 API。
- 三组均 completed；预算 held=0；没有超时、重试、模型切换或服务端工具调用。完成后停止，没有运行 Main。
- 真实答案、证据、节点消息、Usage、时延、模型 fingerprint、请求/配置 hashes 已保存；人工原子事实标注仍 pending，**Citation Support 等效果指标均为 Not Evaluated**。

真实证据：[Pilot 汇总](artifacts/r2/pilot-summary.json)、[三组回答与执行轨迹](artifacts/r2/pilot-results.jsonl)、[冻结 manifest](artifacts/r2/pilot-manifest.json)、[预算状态](artifacts/r2/pilot-budget-summary.json)、[盲化人工标注输入](artifacts/r2/pilot-annotations.jsonl)。标注条件映射单独保存为 `pilot-annotation-key.json`，不要交给盲评人员。

## 真实产品代码改进

本地文档检索先前每路召回 28 条，却在重排前按最终 Top-8 截断。现已解耦 `retrievalCandidateK` / `rerankCandidateK` / `finalTopK`，默认 **28/28/8**，并给出显式 8/20/50/100 候选配置。最终数量只在重排后或 RRF 降级后截断。

参数边界、截断顺序、中英文混合查询、document/chunk ID、页码和 source mapping、reranker 不可用及抛错降级均有回归。生产函数可输出 BM25、Dense、RRF、完整重排和最终候选轨迹。外部学术搜索原有 28→5 路径没有本地 Top-8 早截断问题，保持其兼容行为。

四档候选实验实际调用生产函数和隔离 PostgreSQL，但语料为 100 个合成 chunk、10 个双语查询，Embedding/reranker 为模拟模型。**这些是工程验证，不证明真实检索质量提升**。固定最终 Top-8，记录 candidate recall、Recall/MRR/nDCG@8、零正例 query、各阶段候选和 p50/p95、RSS 差值及 pair 数。没有用 NFCorpus test 选参。详见 [检索结果](R2_RETRIEVAL_RESULTS.md)。

## 独立 Reranker 研究状态

旧 Mac 不可访问；原独立训练仓库、原始数据/许可 manifest、训练日志和 checkpoint 仍未恢复。历史排名和原始审计文件保留。

已建立独立 Python 离线环境、重建版四种负样本准备器及冻结研究配置；明确标记 `reconstructed-not-historical` / `not-trained`。方案统一基础模型/revision、正样本、4 negatives/query、Mixed 2+2、训练预算、候选池和主指标，设计 5 个训练 seed。未下载或伪造旧权重，未训练模型。详见 [恢复记录](R2_RERANKER_RECOVERY.md)。

## 离线采集与预算能力

30 组 Dry Run 与 30 组 Mock Run 已完成，Mock 的 100 次调用及费用均为模拟，与本次真实 Pilot 分开保存。Mock 行和未完成人工标注的真实行都不能进入真实效果评分。

Runner 冻结 config/taskset/snapshot/prompt/topology/tokenizer/implementation hashes；SQLite 事务预留整组费用，保存请求生命周期，已完成组恢复时跳过，不确定组不自动重发。输入用官方 tokenizer 实际编码并加保守字节/封装上界，超限拒绝，不截掉黄金证据。当前官方页面提供 V4 tokenizer demo；与 V4.1 服务端 framing 的逐 token 完全等价未获证明，本次实际 Usage 均在上限内。

默认配置仍 `live_enabled=false`。后续 Pilot 入口额外强制 **task_limit=1、phase=pilot、max_groups=3、预算≤0.50 元、固定共享检查点目录**；Main、第二个任务、换目录重建账本均被拒绝。密钥以不回显标准输入临时传入，未放在命令参数、配置、日志或 Git。具体参数/价格和预算局限见 [实验计划](R2_DEEPSEEK_EXPERIMENT_PLAN.md)、[预算控制](R2_BUDGET_CONTROL.md)。

## 验收与下一步

- Python research tests：**19/19 通过**；Python acceptance tests：**24/24 通过**。
- TypeScript、ESLint、项目质量集 **142/142** 通过；检索深度单测 **9/9**，真实 PostgreSQL 相关集成 **6/6** 通过。
- 完整 npm test 为 **317 passed / 4 failed / 20 skipped**，四个失败与稳定基线一致，涉及 Next ESM、settings 两项和 billing mock。未削弱或删除检查。
- 真实调用只有此次授权 Pilot 的十次；无自动付费重试、网页搜索、Fetch、模型降级、充值或其余任务调用。
- 历史 `docs/phase6/artifacts` 未覆盖，学习课程仍留在 R1。

盲评完成后可使用 `scripts/research/score_blind_pilot.py` 合并条件映射并评分；该工具验证回答/证据未改写、三条件齐全、人工状态完成，原子事实的 citations 必须为含 token/source_id/evidence_relation 的标注对象。

下一步先由人工盲评这三份真实回答：拆原子事实，核对 citation/source/evidence，标 supported / partially_supported / contradicted / insufficient_evidence 并处理分歧。目前只有一个任务，不能据此宣称任何 Agent 条件更好。若后续要运行其余任务或 Main，需要新的明确消费授权，当前许可已经执行完毕。
