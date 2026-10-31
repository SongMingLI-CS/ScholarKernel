# AdaBoost

AdaBoost 逐轮训练弱分类器，下一轮提高错分样本权重。二分类常用 `α=0.5 ln((1−ε)/ε)`；样本权重乘以 `exp(−α y h(x))` 再归一化。

手算弱分类器错误率 `ε=.2`，则 `α=.5 ln(4)=.693`；若 ε 接近 .5，贡献趋近 0。练习见 `exercise.py` 的 estimator weight。

scikit-learn：`AdaBoostClassifier(n_estimators=50, learning_rate=1.0, random_state=0)`；弱学习器选项随 sklearn 版本变化，按已安装文档核对。

局限：噪声和离群错例会被反复增权；错误率必须低于随机猜测；对深层弱学习器较易过拟合。理解题：为什么错分样本权重变大？α 随错误率如何变化？与 bagging 的训练顺序差异？面试：推导 α 的直觉。

TODO：实现 `estimator_weight(error)`，运行 `python acceptance.py`；手算两轮权重更新并对照 sklearn。
