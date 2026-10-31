# ScholarKernel Research Track R1 实施与学习计划

## 目标

从稳定基线建立一套中文教学、英文代码路径、可本地复现的 ML/IR 学习环境，让学习者沿着数学、NumPy 算法、PyTorch、检索评估、ScholarKernel 源码、研究设计逐步完成独立练习。

## 结构与技术选择

课程材料集中在 research/ml-foundations。NumPy 参考实现保持小而透明；scikit-learn 用作对照而不是黑盒答案；PyTorch 为可选依赖，项目不下载预训练模型。自动化检查以 Python unittest 为基础，减少运行门槛；数值实验使用固定随机种子并保存配置和指标。测试、题目和解答分开放置，学习者提交到 exercise 文件的实现可单独验收。

```text
research/ml-foundations/
  README.md
  roadmap/LEARNING_PLAN.md
  mathematics/{linear-algebra,calculus,probability}/README.md
  classical-ml/<algorithm>/{README.md,exercise.py}
  deep-learning/{README.md,query-document-classifier/README.md,exercise.py}
  information-retrieval/{README.md,bm25,rrf,metrics,dense}/README.md
  src/ml_foundations/       # 可运行参考实现
  solutions/                # 与 exercise.py 分离的完整解答
  tests/                    # 参考实现自动化测试
  experiments/              # 固定种子、无需模型下载的小实验
  reports/                  # 源码地图、误差分析、研究计划、总结
  requirements.txt
```

## 分阶段执行

### A. 环境与数学基础

1. 核对稳定 commit、干净状态、忽略规则和 Python 版本；仅建立 research/r1-ml-foundations 本地分支。
2. 建立课程入口、依赖说明与逐周路线；明确所有模型调用、数据下载、训练默认关闭。
3. 编写线性代数、微积分、概率统计三份教程，每个概念包含英文术语、定义、直觉、数字手算、NumPy 练习和 ML 用途。
4. 建立数值基础 exercise 与独立 solution；测试覆盖向量范数、点积、余弦、有限差分梯度和概率计算。

### B. 经典机器学习

按线性回归、逻辑回归、KNN、决策树、K-Means、PCA、Ridge/Lasso 深入；每个模块提供理论推导、固定小数据、NumPy 参考结果、scikit-learn 对照、图表运行命令、局限性、三道理解题、面试题与可修改 TODO。Naive Bayes、SVM、Random Forest、AdaBoost、Gradient Boosting、XGBoost、DBSCAN、层次聚类、CatBoost 使用较短的原理与 API 对照模块，并标明差异、适用条件和亲手练习，不伪称从零实现。

### C. 神经网络与 PyTorch

从感知机、激活、前向传播、损失、链式法则与反向传播推进到 SGD、Momentum、Adam/AdamW、正则化、batch/epoch、DataLoader、Autograd 和训练循环。先实现数值特征上的逻辑回归，再用小型 MLP 做 Query–Document 相关性分类；记录 seed、数据生成规则、参数量、loss 和准确率。Transformer Cross-Encoder 作为结构与成本比较模块，需权重和模型许可审查后才可接入；本轮不下载权重、不调用付费服务。

### D. Information Retrieval

独立实现带确定性 tokenization 的 BM25、固定向量 Dense 相似度、RRF，以及 Precision/Recall/MRR/MAP/nDCG。使用手算 fixture 和边界测试；额外说明中文分词、零向量、重复候选、缺失候选、相关等级和 K 截断。Cross-Encoder 以联合编码、候选池成本和不可恢复的召回缺口解释，不把教学分数混作生产服务结果。

### E. ScholarKernel 与 NFCorpus

对照稳定基线的源码、测试、运行产物，逐项记录公式、教学实现、生产路径、函数、测试与证据链接。使用仓库内已保存 NFCorpus JSONL 重新核对逐 query 排序、qrels 覆盖、候选覆盖、种子间变化；输出是已保存结果的事后描述性复核，不重新训练、不调 test、不称确证性科研结论。

### F. Reranker 研究准备与交付

记录旧研究仓库、checkpoint 的搜索结果与 SHA-256 状态；区分历史报告中的 hash 与本机可重新验证的文件。提出 Random/BM25/Dense/Mixed negatives 的预注册假设、训练/开发/确认数据隔离、多 seed 与统计方法、候选召回上限分析。逐项核对本任务交付清单，报告真实测试和未运行实验，写出学习者下一步练习。

## 验收命令

- Python 单元测试：python -m unittest discover -s research/ml-foundations/tests -v
- 核心 demo/16 算法 sklearn 画廊：python research/ml-foundations/experiments/classical_demo.py --all-algorithms
- PyTorch 项目：仅在安装 optional 依赖后运行指定脚本；CPU、CUDA 和训练状态需单独记录。
- NFCorpus 复核：运行报告给出的分析脚本，对 7 份固定排名文件做一致性检查；不得向文件写回或覆盖原始 artifacts。
- 每个完成的代码模块先观察预期失败的测试，再实现、复跑；每个模块单独本地 commit，不 push、不 merge。

## 范围边界与状态标记

- 稳定 Phase 7 产品逻辑只读；本分支新增内容限于 research/ml-foundations。
- 历史模型、私有权重和原始数据均不复制、不提交、不伪造。
- TODO 文件是学习者要完成的任务，不代表学习者已经掌握。
- 未执行的训练、真实问答、人工证据标注和模型比较必须明确标成未执行。
- “完成”仅用于已写入且经本地命令验证的材料或代码；实验结论必须能回溯到输入 artifact 和分析命令。
