# ScholarKernel Research Track R1 — 最终交付记录

## 基线与边界

- Research worktree 基于稳定提交 `ce49accc6e664e47ba0b65dd83f36c4d2e69f005`，分支 `research/r1-ml-foundations`。
- 新增内容均位于 `research/ml-foundations/`。Phase 7 API、数据库、前端和产品业务代码没有修改；未推送、合并或部署。
- 本地验证环境：Python 3.12，NumPy 2.5.4、scikit-learn 1.9.1、Matplotlib 3.11.2、PyTorch 2.12.0+cu130；PyTorch 报告了 CUDA 可用。练习/实验使用固定合成数据或已提交只读 JSONL，不下载模型/新数据、不调用付费 API。

## 交付和实际实现

| 模块 | 已交付 | 验证/深度 |
|---|---|---|
| 数学 | 线性代数、微积分、概率统计教程；手算、NumPy 练习；`mathematics/exercises.py` 留 TODO，`solutions/math_reference.py` 独立存放答案，另有 acceptance | 参考数学函数由单测验证。学生 acceptance 在完成 TODO 前**未运行**，避免把 AI 实现误作学生掌握。 |
| 经典 ML | 16 个算法独立 README、exercise、acceptance；7 个核心算法有 NumPy 参考实现：Linear/Logistic Regression、KNN、Gini Tree、K-Means、PCA、Ridge/Lasso | scikit-learn/API gallery 为 16 个模块 fit/predict 并输出 JSON/图；XGBoost/CatBoost 当前依赖缺失时标为 skipped。不是所有算法都从零实现。 |
| 可视化小实验 | 固定 seed 的回归、分类、K-Means、PCA demo；16 算法 sklearn 画廊 | 已运行；NumPy 与 sklearn 线性回归测试 MSE 分别 `0.05373913437045` 与 `0.05373913437045`，合成分类测试准确率均 `0.9667`。图和 metrics JSON 写入 `experiments/results/`。 |
| PyTorch | 4 数值特征 Query–Document 合成二分类；Logistic 与 MLP；固定 1536/256/256 train/dev/test；仅 train fit scaler | CPU 40 epoch：两者 test accuracy 均 `0.7734`；Logistic test BCE `.4604`、MLP `.4665`，这组小合成数据没有显示 MLP 更优。另做 CUDA 2 epoch smoke，训练可在设备执行。无真实文本、模型或检索结论。 |
| Information Retrieval | BM25、中英文简化 tokenization、固定向量 Dense cosine、RRF、P@K/Recall/MRR/AP/TREC 线性 gain nDCG；Cross-Encoder 解释 | 参考代码和边界单测存在；中文 tokenizer 只是教学 bigram，不等同通用中文分词。 |
| ScholarKernel 源码地图 | 从公式到稳定仓库函数/测试路径，覆盖 BM25、Dense、RRF、rerank gateway、academic chunks、RAG context 和 evaluation | 依据稳定 checkout 中真实符号；报告标明外部研究仓库依赖与实现边界。 |
| NFCorpus | 对原始保存排名和 qrels 只读重算，保留 7 个输入 hash、candidate coverage、seed/query 分组 | 找到 nDCG 混用指数 DCG 与二值 IDCG 的错误；标准线性 gain 复核微调均值 delta `+0.004315`，query 变化为 91/58/174；不是确认性或因果结论。 |
| Reranker 研究 | 旧仓库恢复清单、Random/BM25/Dense/Mixed negative 对照计划、seed/候选/指标/统计和数据隔离 | 旧 Mac 不可访问；当前核验 Windows 路径没有独立仓库或模型文件，历史 checkpoint SHA-256 不能重算。没有重训或声称已复现。 |

## 测试与命令结果

- `python -m unittest discover -s research/ml-foundations/tests -v`：**36 tests passed**（在安装 NumPy/sklearn/Matplotlib/PyTorch 的本地环境执行）。
- `python -m compileall -q research/ml-foundations/src research/ml-foundations/experiments`：通过。
- `experiments/classical_demo.py --all-algorithms`：通过并保存 demo、gallery 图和 JSON；optional XGBoost/CatBoost 未安装时会记录 skipped，而非伪造模型结果。
- `experiments/analyze_nfcorpus.py`：通过，输入行数均为 323，query/qrels 和候选池检查通过，输出只写派生 JSON。
- Query–Document classifier：CPU 40 epoch 训练运行；CUDA 2 epoch smoke 运行。CUDA smoke 不是正式模型效果实验。
- `npm run lint`：通过。基线 `npm test` 曾有 308 passed、4 failed、19 skipped；失败为 Next module resolution 受 junction 路径影响、两个 settings route 500 和 `/api/agent/run` Prisma mock 缺少 `createMany`。这些在研究分支工作前已存在，本轮未触碰产品逻辑或修复。
- 所有研究 Markdown 相对文件链接通过本地路径解析检查。TODO acceptance 未运行属于预期状态。

## 仅为说明或尚未执行

- Naive Bayes、SVM、Random Forest、AdaBoost、Gradient Boosting、XGBoost、DBSCAN、Hierarchical Clustering、CatBoost 当前是原理/API 对照、学生 TODO 与 sklearn 画廊，不是全部独立 NumPy 复现。
- 练习脚本刻意保留 `NotImplementedError`，需要学习者手写并跑 acceptance；材料生成不代表已经掌握算法。
- 没有从旧 Mac 恢复 checkpoint、没有固定配置新训练、没有重新跑 SciFact/NFCorpus 模型 inference。
- 没有定位此前准备的 30 条 Academic RAG 请求文件；没有模型调用、回答生成、原始证据人工标注或真实 Citation Support Rate。
- 没有选定具备许可且未触碰的跨域确认集。NFCorpus 误差分析是旧 test 的描述性审计，只可用于提出研究问题。

## 建议学习顺序

1. 先完成线性代数/导数/链式法则/概率数值练习并独立通过 math acceptance。
2. 按 roadmap 深入 Linear Regression、Logistic Regression、KNN、Decision Tree、K-Means、PCA、Ridge/Lasso；手算后实现 TODO，再和 NumPy 参考、sklearn 对照。
3. 完成余下经典算法 README 与 TODO；解释模型假设、训练/预测成本和评估选择。
4. 从 Logistic baseline 运行 PyTorch 项目；改一项特征或 optimizer，保持 split 和 seed 记录，比较 dev/test，不以 test 选择参数。
5. 实现并解释 BM25/Dense/RRF/指标，再沿 `SCHOLARKERNEL_ALGORITHM_MAP.md` 逐个定位生产源码和测试。
6. 恢复旧研究仓库与原始权重；如果确实找不到，先审查数据/许可和算力、存储预算，再把新训练登记为新实验。
7. 之后单独冻结 30 条 RAG 请求、模型配置与调用上限，保存原始证据并人工标注；最后在未参与模型选择的新确认数据上开展跨域 negative/seed 研究。
