# 概率与统计基础（Probability and Statistics）

统一使用硬币或小型分类例子。概率不是模型“确定正确”的保证。

## 随机变量、分布、期望与方差

**Random Variable** 把随机结果映射为数字；**Probability Distribution** 给出每种结果的概率。**Expectation** 是长期平均，`E[X]=Σx p(x)`；**Variance** 是围绕均值的平方偏差平均，`Var(X)=E[(X−E[X])²]`。手算公平硬币的正面指示变量 `X∈{0,1}`：期望 `.5`、方差 `.25`。NumPy 练习：`rng.binomial(1,.5,10000).mean()` 近似 `.5`，但固定种子只保证可复现，不会使有限样本等于真实值。ML 用途包括标签噪声、预测校准与误差分析。

## 条件概率与 Bayes 定理（Conditional Probability, Bayes' Theorem）

`P(A|B)=P(A∩B)/P(B)`；Bayes 定理为 `P(A|B)=P(B|A)P(A)/P(B)`。手算疾病筛查：患病率 `.01`，灵敏度 `.9`，假阳性率 `.05`。阳性后患病概率 `(.9×.01)/(.9×.01+.05×.99)=.009/.0585≈.154`。高灵敏度不等于阳性就很可能患病，因为基率很低。NumPy 直接实现分子除以全概率分母。ML 用途包括朴素 Bayes 和基率校准；先验与证据必须来自适当人群。

## 最大似然估计（Maximum Likelihood Estimation）

选择让观察数据概率最大的参数：`θ̂=argmaxθ Πᵢ p(xᵢ|θ)`，常用等价 log-likelihood 将乘积改为和。手算伯努利观测 `[1,1,0,1]`：似然 `p³(1−p)`，最大值在 `p=3/4`。NumPy 枚举候选 `p` 或用解析均值验证。Logistic Regression 的 binary cross-entropy 是 Bernoulli 负 log-likelihood。最大似然仅针对模型假设和已观察样本，不代表参数在分布漂移下仍可靠。

## Train / Validation / Test 与区间

Train 用于拟合参数；Validation 用于选超参数、早停与模型选择；Test 在方案冻结后用于最终报告。不能因 test 结果不好继续改模型再把它当确认集。随机拆分不适用于所有任务；按患者、论文、时间或来源分组可避免相关样本泄漏。**Confidence Interval** 描述在抽样假设下统计量的不确定性，不是“参数有 95% 概率在这个区间”。

手算二项近似区间：100 次独立试验中 60 次成功，比例 `.6`，粗略标准误 `sqrt(.6×.4/100)≈.049`；正态近似 95% 区间约 `.6±1.96×.049=[.504,.696]`。小样本或极端比例应考虑 Wilson/exact 区间。NumPy 用固定 seed bootstrap 观察均值区间如何随样本变化；明确重采样单位（query、用户、seed）和独立性假设。

**理解题**：1. 为什么低基率会改变阳性预测值？2. MLE 与最小化交叉熵为何相关？3. 反复查看 test 后为什么普通 CI 不再代表预先规定的一次验证？**面试题**：区分数据拆分、统计置信区间和训练 seed 方差。
