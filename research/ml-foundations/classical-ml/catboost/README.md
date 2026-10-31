# CatBoost

CatBoost 是 gradient boosting tree 系列，重点处理类别特征和 target leakage。Ordered boosting / ordered target statistics 只用排列中当前样本之前的数据统计类别目标均值，再配合多种排列降低同一训练样本标签泄漏。

手算：某类别先验均值 .5，平滑权重 2；当前样本之前看到类别目标 `[1,0]`，平滑均值 `(1+0+2*.5)/(2+2)=.5`。当前样本自己的标签不得参与自己的 target statistic。

对照需安装 CatBoost 后运行 `CatBoostClassifier(iterations=100, depth=4, learning_rate=.05, random_seed=0, verbose=False)`；记录包版本与类别列索引。

局限：GPU/CPU 行为与参数支持可能不同；小数据仍会过拟合；ordered encoding 不能替代正确 train/test 隔离。理解题：target encoding 如何泄漏？为何有序统计使用排列？类别特征在普通树前手工 one-hot 会有什么代价？面试：解释 CatBoost 与常见 one-hot pipeline 的差异。

TODO：在 `exercise.py` 实现只用历史样本的 `ordered_target_mean`，运行 `python acceptance.py`；把当前样本标签改掉，验证它自己的编码结果不变。
