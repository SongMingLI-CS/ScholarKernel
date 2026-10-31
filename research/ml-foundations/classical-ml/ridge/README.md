# Ridge Regression

Ridge minimizes `||y−Xw−b||² + α||w||₂²`，收缩共线或噪声特征的系数。中心化特征与目标后可解 `(XcᵀXc+αI)w=Xcᵀyc`，intercept 从均值恢复且不惩罚。

手算一维 `X=[−1,1],y=[−1,1]`：无惩罚斜率 1；加入 α 后斜率会向 0 收缩。参考 `../../src/ml_foundations/regularization.py` 的 RidgeRegressor。sklearn 对照 `Ridge(alpha=1)`。

局限：不会自动将系数变为精确 0；alpha 需 validation 选择；对特征尺度敏感。理解题：为什么正则化矩阵加到 Gram matrix 对角线？为何不惩罚截距？alpha→0 与很大时如何变化？面试：说明 bias-variance trade-off。

练习：独立推导中心化后的闭式解，运行 core `ridge-lasso/acceptance.py` 与 sklearn 比较。
