# XGBoost

XGBoost 是带正则项和系统优化的 gradient-boosted trees。二阶 Taylor 近似每个叶子的目标可写成 `G w + .5(H+λ)w²`，最优叶权重 `w*=−G/(H+λ)`；split gain 还比较分裂前后的目标变化并扣除复杂度成本。

手算叶子 `G=4,H=2,λ=2`，则 `w*=−4/(2+2)=−1`。该数字只解释局部二阶近似，不表示完整训练只有一个叶子。

对照可选 `xgboost.XGBClassifier`（额外依赖）与 sklearn `HistGradientBoostingClassifier`；记录库版本、seed、objective 和 eval_metric。

局限：超参数多；类别特征和缺失值处理需看具体版本配置；高性能不保证跨域泛化。理解题：G 与 H 分别代表什么？λ 如何改变叶权重？为什么它仍属 boosting？面试：解释 second-order tree split gain 的组成。

TODO：实现 `optimal_leaf_weight(G,H,lambda)`，运行 `python acceptance.py`；再用一个 sklearn/XGBoost 运行配置与固定 split 做比较。
