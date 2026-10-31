# Lasso Regression

Lasso 最小化 `||y−Xw−b||²/(2n)+α||w||₁`。L1 penalty 在零点不可微；coordinate descent 使用 soft-threshold，部分系数能精确到 0。

手算 soft-threshold：`S(.3,.2)=.1`，`S(−.1,.2)=0`。参考 `../../src/ml_foundations/regularization.py` 的 LassoCoordinateDescent；scikit-learn 对照 `Lasso(alpha=.1,max_iter=5000)`。

局限：相关特征中可能不稳定地选一个；alpha 依赖标准化与 validation；稀疏特征不等于因果变量筛选。理解题：为什么 L1 几何球有角？soft threshold 三段式是什么？数据标准化会怎样改变惩罚？面试：写出 coordinate update 的相关量与 shrinkage。

练习：在 core `ridge-lasso/exercise.py` 实现软阈值，运行 acceptance.py；再画不同 alpha 下的系数路径。
