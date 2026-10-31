# 算法路线图与验收地图

## 从理论到代码

| 概念 | 教学 | NumPy 参考 | TODO / 验收 |
|---|---|---|---|
| 线性回归 | `classical-ml/linear-regression/README.md` | `src/ml_foundations/linear_regression.py` | 对应目录 `exercise.py`、`acceptance.py` |
| Logistic Regression | `classical-ml/logistic-regression/README.md` | `src/ml_foundations/logistic_regression.py` | 对应目录练习与验收 |
| KNN / Decision Tree | 对应 `classical-ml/*/README.md` | `src/ml_foundations/{knn,decision_tree}.py` | 对应目录练习与验收 |
| K-Means / PCA | `classical-ml/{k-means,pca}/README.md` | `src/ml_foundations/{kmeans,pca}.py` | 对应目录练习与验收 |
| Ridge / Lasso | `classical-ml/ridge-lasso/README.md` | `src/ml_foundations/regularization.py` | 对应目录练习与验收 |
| 检索指标 | `information-retrieval/metrics/README.md` | `src/ml_foundations/metrics.py` | `tests/test_retrieval.py` |
| BM25 / Dense / RRF | `information-retrieval/{bm25,dense,rrf}/README.md` | `src/ml_foundations/{bm25,dense,rrf}.py` | `tests/test_retrieval.py` |
| PyTorch | `deep-learning/README.md` | `src/ml_foundations/query_document_torch.py` | `tests/test_query_document_torch.py` |
| NFCorpus | `reports/NFCORPUS_ERROR_ANALYSIS.md` | `src/ml_foundations/nfcorpus_audit.py` | `tests/test_nfcorpus_audit.py` |

十六个算法模块都包含单独 README、原理/数值例、局限、理解题和动手练习。优先七项有透明 NumPy 参考实现；其他 Naive Bayes、SVM、Random Forest、AdaBoost、Gradient Boosting、XGBoost、DBSCAN、层次聚类、CatBoost 提供概念/API 对照与 TODO，不能称为已从零实现。`experiments/classical_demo.py --all-algorithms` 为十六个算法跑 scikit-learn/API baseline（XGBoost/CatBoost 未安装时显示 skipped），并输出每个模块预测/指标及统一图；这是固定合成数据 smoke demo，不是超参数 benchmark。

## 算法之间的联系

Linear 与 Logistic Regression 都使用线性打分器；后者再经 sigmoid 得到概率并优化 Bernoulli likelihood。Ridge/Lasso 在平方损失上惩罚参数复杂度。KNN 不拟合参数，预测阶段计算距离。Decision Tree 递归划分特征空间；Random Forest 用 bootstrap 和随机特征做 bagging，主要降低方差；Boosting 顺序拟合损失梯度。K-Means 优化簇内平方距离而非分类损失；PCA 保留最大方差投影，不保证保留标签信息。

`experiments/classical_demo.py` 用固定合成 seed 实际演示回归、分类、聚类、PCA，生成图和 JSON；不代表完成了所有算法基准或完整 16 算法可视化套件。真实 ScholarKernel 映射见 `SCHOLARKERNEL_ALGORITHM_MAP.md`。
