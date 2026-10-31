# Linear Regression

**问题：**根据输入特征预测连续数值。模型是 `ŷ = Xw + b`；最小化 `MSE/2 = Σ(ŷ−y)²/(2n)`。对参数求导得 `∇w = Xᵀ(Xw+b−y)/n`、`∂L/∂b = mean(ŷ−y)`。

手算 `x=[0,1]`,`y=[1,3]`,`w=0,b=0`：预测 `[0,0]`，误差 `[-1,-3]`，`∂L/∂w=-1.5`、`∂L/∂b=-2`；learning rate `.1` 后 `w=.15,b=.2`。参考实现见 `../../src/ml_foundations/linear_regression.py`，含梯度下降和 `np.linalg.lstsq` 闭式解。运行数据 `X=[[0],[1],[2],[3]], y=[1,3,5,7]`，检查预测、系数和 loss_history_。

scikit-learn 对照：`LinearRegression().fit(X,y).predict(X)`。无正则、同一 intercept 时应与最小二乘近似一致；梯度下降只在有限迭代内接近。绘图建议画散点与预测线；本目录共享图脚本见 experiments/classical_demo.py。

局限：对异常值平方惩罚很大；线性假设表达力有限；不同量纲会影响梯度步长；高相关特征可能让参数不稳定。

理解题：1. 为什么闭式解可能需要伪逆？2. 加入 intercept 后如何改写设计矩阵？3. learning rate 翻倍会让收敛必然更快吗？面试：解释梯度下降的一步更新，并说明 MSE 对离群点的影响。

亲手改 `exercise.py` 的 `gradient_step`，先手算再运行 `python acceptance.py`。将 batch 更新改为 SGD，并比较每个 epoch 的 loss 曲线；只看最终训练误差不能验收泛化。
