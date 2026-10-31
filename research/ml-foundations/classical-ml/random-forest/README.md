# Random Forest

Random Forest 对多棵 Decision Tree 做 bagging：每棵树从训练样本有放回抽 bootstrap 样本，节点再随机选择部分特征；分类投票，回归取平均。样本与特征随机性降低树之间相关性，通常降低方差。

手算：五棵树投票 `[A,A,B,A,B]`，森林输出 A。bootstrap 从 4 个索引抽 4 次，可能出现重复并遗漏样本；这是预期，不是数据损坏。

scikit-learn：`RandomForestClassifier(n_estimators=100,max_features="sqrt",random_state=0)`。TODO 见 `exercise.py` 的 deterministic bootstrap index 生成。

局限：比单树难解释；森林很大时内存/延迟增加；外推连续值能力有限；特征重要性可能偏好高基数变量。理解题：bootstrap 与随机特征各提供什么随机性？树相关性高时 bagging 为何收益小？OOB 样本是什么？面试：解释 bagging 如何降低方差。

TODO：给定 n 和 seed 输出可复现有放回索引，运行 `python acceptance.py`，再对比单树与森林验证误差。
