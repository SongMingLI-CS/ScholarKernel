# DBSCAN

DBSCAN 用 `eps` 邻域和 `min_samples` 判断 core point；密度可达的 core points 形成簇，稀疏点成为 noise。无需先指定簇数，且可发现非球形簇。

手算：A 周围 eps 半径内有 3 个点、min_samples=3，A 是 core；孤立点不够阈值就是 noise。距离边界使用 `distance <= eps`，不要混淆严格小于。

scikit-learn：`DBSCAN(eps=.5,min_samples=4,metric="euclidean")`。需先缩放特征并按数据密度选择 eps。

局限：不同密度簇难同时匹配同一 eps；高维距离退化；大 n 距离邻域查询可能昂贵。理解题：core/border/noise 如何区分？min_samples 变大影响什么？为什么对尺度敏感？面试：描述 density reachability。

TODO：给距离矩阵和点索引实现 `region_query`，运行 `python acceptance.py`，再用 sklearn 标注两个稠密团与孤立噪声点。
