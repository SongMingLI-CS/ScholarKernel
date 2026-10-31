# Principal Component Analysis

PCA 寻找投影后方差最大的方向。先中心化 `Xc=X−mean(X)`，算样本协方差 `C=XcᵀXc/(n−1)`，最大 eigenvalue 对应的 eigenvector 是第一主成分。

手算数据点 `(-2,0),(-1,0),(1,0),(2,0)`：均值 `(0,0)`，协方差对角项 `(10/3,0)`，第一方向 `(1,0)`，一维投影保留全部方差。参考实现 `../../src/ml_foundations/pca.py` 使用对称 `eigh` 并固定 eigenvector 符号，降低不同运行时方向正负翻转造成的困惑。

sklearn 对照：`PCA(n_components=1).fit_transform(X)`；组件符号可以相反但表示同一子空间。

局限：线性降维；最大方差未必最有预测信息；量纲可改变主方向；大数据稠密协方差存储昂贵。

理解题：1. eigenvalue 的大小代表什么？2. 为什么中心化？3. PCA 选择的方向一定最利于分类吗？面试：从最大投影方差推导 eigenvector 条件。

练习：在 `exercise.py` 写样本协方差矩阵，并用二维手算 fixture 通过 `python acceptance.py`；再比较标准化前后主方向。
