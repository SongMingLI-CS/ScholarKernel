# Support Vector Machine

线性 SVM 寻找最大间隔分隔面，软间隔目标常写作 `0.5||w||² + C Σ max(0,1−yᵢ(w·xᵢ+b))`，其中 y∈{−1,+1}。支持向量是决定 margin 的边界样本；Kernel trick 用核内积表达非线性特征空间。

手算 `y=+1, score=w·x+b=.4`，hinge loss=`max(0,1−.4)=.6`；score=1.2 时损失 0。scikit-learn 对照 `SVC(kernel="linear",C=1)` 和 `SVC(kernel="rbf",gamma="scale")`。

局限：尺度敏感；大样本 kernel SVM 训练慢；margin 不是校准概率。理解题：C 增大如何权衡 margin 与错分？Kernel trick 避免显式构造什么？为什么要缩放特征？面试：解释 support vector。

TODO：实现 `exercise.py` hinge_loss，运行 `python acceptance.py`，再比较 linear 和 RBF 边界。
