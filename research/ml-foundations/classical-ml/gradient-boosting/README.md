# Gradient Boosting

Additive model `Fₘ(x)=Fₘ₋₁(x)+η hₘ(x)`。每轮拟合当前损失对预测的负梯度；平方误差下负梯度与 residual `y−ŷ` 成比例，所以可直观理解为逐步拟合误差。

手算目标 `y=[3,1]`，当前预测 `ŷ=[1,2]`，residual `[2,−1]`；弱模型应朝该方向修正。learning rate η=.1 会把弱模型输出缩小十倍再累加。

scikit-learn：`GradientBoostingRegressor(n_estimators=50, learning_rate=.1, max_depth=2, random_state=0)`。

局限：树的顺序依赖导致并行性弱；学习率、树数、树深共同影响复杂度；小数据调参很容易过拟合。理解题：平方 loss 下负梯度为何是 residual？learning rate 与 estimator 数为何耦合？与 Random Forest 的训练顺序有何不同？面试：描述 gradient boosting 的 stage-wise 更新。

TODO：在 `exercise.py` 实现 residual；运行 `python acceptance.py`，画训练轮数与验证 loss。
