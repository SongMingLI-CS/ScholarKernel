# ScholarKernel ML Foundations & Research Track

这是一套供学习者亲手实现和检验的中文 ML / IR 课程。参考实现、练习 TODO、验收代码和源码地图分开保存。运行参考代码不表示学习者已经掌握算法；掌握情况要靠独立完成练习和解释结果判断。

## 环境

- Python 3.10 或更新版本。
- NumPy、scikit-learn、Matplotlib 用于算法和对照实验。
- PyTorch 是独立可选依赖；神经网络练习不需要下载预训练模型。
- 默认单测使用 Python 标准库 unittest。

从仓库根目录执行：

    python -m venv work/ml-foundations-venv
    work/ml-foundations-venv/Scripts/python -m pip install -r research/ml-foundations/requirements.txt
    $env:PYTHONPATH = "research/ml-foundations/src"
    python -m unittest discover -s research/ml-foundations/tests -v

Linux/macOS 将 Scripts/python 替换为 bin/python。scikit-learn 与 Matplotlib 仅在需要 sklearn 对照和绘图时使用；PyTorch 项目单独见 deep-learning。

## 学习顺序

1. roadmap/LEARNING_PLAN.md：环境、顺序、验收标准和安全边界。
2. mathematics：线性代数、微积分、概率统计。
3. classical-ml：先做回归，再做分类、树、聚类和降维。
4. deep-learning：手算单神经元梯度，再用 PyTorch 完成 Query–Document 相关性分类。
5. information-retrieval：BM25、Dense、RRF、评价指标，最后理解 Cross-Encoder。
6. reports/SCHOLARKERNEL_ALGORITHM_MAP.md：从公式定位到当前仓库代码和测试。
7. reports/NFCORPUS_ERROR_ANALYSIS.md 与 reports/RERANKER_RESEARCH_PLAN.md：先核对已有输出，再设计无泄漏的新实验。

## 运行实验

    python research/ml-foundations/experiments/classical_demo.py --all-algorithms
    python research/ml-foundations/experiments/analyze_nfcorpus.py

第一条命令保存 NumPy 核心算法图、16 项 sklearn/optional baseline 对照 JSON/图；XGBoost、CatBoost 依赖未安装时明确记录为 skipped。第二条只读 Phase 6 保存的 NFCorpus 排名。PyTorch 命令和设备开关见 `deep-learning/query-document-classifier/README.md`。

数学练习在 `mathematics/exercises.py` 留有 TODO，参考解答在 `solutions/math_reference.py`；可独立运行 `python research/ml-foundations/mathematics/acceptance.py`，但该命令预期在学生完成 TODO 前失败。

## 当前实现范围

- NumPy 参考实现：Linear Regression、Logistic Regression、KNN、Gini Decision Tree、K-Means、PCA、Ridge、Lasso。
- IR 参考实现：BM25、固定向量余弦排序、RRF、Precision/Recall/MRR/AP/nDCG。
- 另含已保存 NFCorpus 排名 JSONL 的只读统计复核工具。
- 16 算法 scikit-learn 对照画廊生成可复现结果；XGBoost/CatBoost 为 optional dependency，未安装时不伪报训练。
- 各模块具体深度、练习 TODO、未执行项目和环境限制见 reports/FINAL_REPORT.md。

## 研究数据与模型

课程小实验使用代码内固定数字或本地可生成的合成数据。NFCorpus 统计脚本只读取仓库已提交的排名 JSONL；不训练模型、不联网、不改写原文件。预训练 embedding、Cross-Encoder、真实 RAG 问答和人工证据标注都需要另行确认数据许可、模型 revision、推理预算和人工评审方案，本课程不会暗中执行这些调用。
