# Hierarchical Clustering

Agglomerative clustering 从每个样本一个簇开始，按 linkage 距离反复合并。Single linkage 是两簇点对最小距离；complete linkage 取最大距离；average linkage 取平均。合并过程形成 dendrogram。

手算簇 A=`{0,2}`、B=`{8,10}`，single-link distance 是最小跨簇距离 6；complete-link distance 是最大跨簇距离 10。切 dendrogram 的高度决定簇数。

scikit-learn：`AgglomerativeClustering(n_clusters=2, linkage="average")`；生成树状图需单独保存 children/distances 或用 SciPy linkage。

局限：朴素实现内存和时间可达 O(n²)；早期错误合并不可撤销；linkage 选择会大幅改变结果。理解题：single 与 complete 对链状簇的差异？为什么层次结构能给多尺度分析？K-Means 与它的复杂度/输出有何不同？面试：解释 dendrogram cut。

TODO：实现给定距离矩阵的 `single_link_distance`，运行 `python acceptance.py`，并手算 4 点合并顺序。
