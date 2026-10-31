# K-Nearest Neighbors

KNN 是 **instance-based / lazy learning**：训练只保存样本，预测时找最近 K 个点投票。欧氏距离 `d(x,xᵢ)=sqrt(Σⱼ(xⱼ−xᵢⱼ)²)`；分类标签取众数。

手算一维训练点 `0:a, 2:b, 4:b`，查询 `x=1.8,K=1`，最近点 2，预测 b。若 K=2，最近点 2 和 0，一票对一票；本课程平票按字符串排序稳定打破。参考实现 `../../src/ml_foundations/knn.py`；固定小数据并检查两个 query。

sklearn 对照：`KNeighborsClassifier(n_neighbors=3, metric="euclidean")`。特征需考虑标准化，否则大尺度维度支配距离。

局限：存储与预测成本高；维度升高后距离区分度变弱；对特征尺度和局部密度敏感；类别不平衡会影响多数票。

理解题：1. K=1 与 K 接近训练集大小时偏差/方差如何变化？2. 什么时候 cosine 比 Euclidean 合适？3. 为什么不应该在 test 上选 K？面试：解释 KNN 的训练成本、推理成本和特征标准化。

练习：在 `exercise.py` 实现 `majority_vote`，明确平票规则并运行 `python acceptance.py`；再修改 K 比较边界样本预测。
