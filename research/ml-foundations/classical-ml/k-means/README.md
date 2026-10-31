# K-Means

K-Means 无监督地最小化 `Σᵢ ||xᵢ−μ_{cᵢ}||²`。Lloyd iteration 交替做 assignment（分配最近 centroid）和 update（取每簇均值），直到标签/中心收敛。

手算一维点 `0,2,9,11`，初始中心 `1,10`：分配成 `{0,2}`、`{9,11}`，新中心为 `1,10`，目标平方和 `1+1+1+1=4`。参考实现 `../../src/ml_foundations/kmeans.py` 用 fixed seed 初始化，记录 labels_、centers、inertia_。

sklearn 对照：`KMeans(n_clusters=2, n_init=10, random_state=0)`；本实现单次初始化，结果不应与多次初始化的 sklearn 保证相同。

局限：需要预设 K；受尺度、初始化、离群点影响；偏好近似球状等方差簇；空簇需定义处理。

理解题：1. 为什么更新中心是均值？2. 同一数据不同 seed 为什么可能得到不同解？3. K-Means 与分类器的 label 有何差异？面试：写出两个交替步骤与目标函数。

练习：`exercise.py` 中根据 labels 重算中心，空簇沿用旧中心；运行 `python acceptance.py`，再制造空簇并解释你的策略。
