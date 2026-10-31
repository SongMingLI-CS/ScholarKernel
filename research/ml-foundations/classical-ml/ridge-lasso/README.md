# Ridge and Lasso

两者在线性平方损失上惩罚参数：Ridge 加 `α||w||₂²`，闭式解为 `(XᵀX+αI)⁻¹Xᵀy`（中心化后 intercept 不惩罚）；Lasso 加 `α||w||₁`，用 soft-threshold `sign(z)max(|z|−α,0)` 逐坐标更新。

手算 Lasso：`z=.3, α=.2` 得 `.1`；`z=.1` 得 0。Ridge 对系数连续收缩，一般不产生精确零。参考 `../../src/ml_foundations/regularization.py`。测试中 y=2x+3 且第二特征无用，Lasso 应把第二系数压近 0。

sklearn 对照：`Ridge(alpha=...)`、`Lasso(alpha=..., max_iter=...)`；特征缩放会改变惩罚的相对强度。

局限：alpha 需由 validation 选；共线特征下 Ridge 更平滑而 Lasso 可能在相关特征间任取；稀疏性不是自动变量因果解释。

理解题：1. L1 为什么能产生稀疏系数？2. 为什么 intercept 通常不惩罚？3. 正则化强到极大时会怎样？面试：比较 L1 与 L2 的几何直觉和优化方法。

练习：`exercise.py` 实现 soft-threshold，运行 `python acceptance.py`；再对固定合成数据画 alpha 与系数路径。
