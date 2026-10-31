# Decision Tree Classification

树在每个节点选 feature 与 threshold，把样本划到左右子树。Gini impurity `G=1−Σc p(c)²`；选择加权子节点 Gini 最低（等价于 impurity gain 最大）的切分。

手算 `labels=[A,A,B,B]`：父节点 `G=1−.5²−.5²=.5`。按 `x<=1.5` 切分后左右纯度都 0，加权 Gini=0，gain=.5。参考实现 `../../src/ml_foundations/decision_tree.py`。小型可分数据 `x=0,1,2,3`,`y=low,low,high,high`。

sklearn 对照：`DecisionTreeClassifier(criterion="gini", max_depth=2, random_state=0)`；两者阈值遍历或 tie-breaking 细节可能不同。

局限：单树容易过拟合；小数据扰动可能换出不同切分；类别特征需编码；轴对齐 split 表达斜线边界会较复杂。

理解题：1. Gini 与 entropy 都在衡量什么？2. `max_depth` 如何控制复杂度？3. 为什么 impurity gain 相同需固定 tie rule？面试：手算一次 split 的 weighted Gini。

练习：在 `exercise.py` 完成 Gini 函数，运行 `python acceptance.py`；再调 max_depth，用 train 与 validation 对比，不得用 test 选择深度。
