# Logistic Regression

Logistic Regression is a linear classifier: `z=Xw+b`, `p=σ(z)=1/(1+e⁻ᶻ)`. It minimizes binary cross-entropy (the Bernoulli negative log-likelihood); gradient `Xᵀ(p−y)/n`, intercept gradient `mean(p−y)`.

手算 `z=0` 得 `p=.5`; 若 `y=1`，单点 loss `−log(.5)=.693`。`z=ln(3)` 得 `p=.75`。NumPy 参考：`../../src/ml_foundations/logistic_regression.py`，使用稳定 sigmoid 与 gradient descent。固定小例子：`X=[[-2],[-1],[1],[2]], y=[0,0,1,1]`；通过拟合和预测检查概率及 loss。

scikit-learn 对照 `LogisticRegression(C=1.0, random_state=0)`；默认正则化、solver 与权重可造成差异。边界图见 `experiments/classical_demo.py`。局限：线性 log-odds；类别不平衡时 accuracy 易误导；概率未必校准。

理解题：1. 为什么决策边界仍线性？2. C 与惩罚强度如何变化？3. Accuracy 与 log loss 各漏掉什么？面试题：从 Bernoulli likelihood 推导 BCE 梯度。

亲手完成 `exercise.py` 的 `sigmoid` 和 `gradient_step`，运行 `python acceptance.py`；再把分类阈值从 .5 改为 .8，解释 precision/recall 改变。参考代码与练习隔离，索引见 `../../solutions/README.md`。
