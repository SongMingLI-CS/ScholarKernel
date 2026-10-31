# Linear Algebra for Machine Learning

先把数字手算，再在 Python REPL 中逐行验证。向量默认是 column vector；NumPy 中样本常按矩阵的 row 保存，形状要先确认。

| 概念 | 定义与直觉 | 手算 | NumPy | ML 用途 |
|---|---|---|---|---|
| Scalar | 一个数；只有大小 | `3 × 2 = 6` | `np.array(3.) * 2` | 单个权重、loss、learning rate |
| Vector | 有序的一维量；每个位置代表一个特征 | `[1,2]` 有两个特征 | `x=np.array([1.,2.])` | 样本特征、embedding |
| Matrix | 行列组成的线性变换；维度决定能否相乘 | `[[1,2],[3,4]] @ [1,1] = [3,7]` | `A @ x` | batch、线性层权重 |
| Dot Product | `a·b=Σaᵢbᵢ`，投影方向越一致绝对值通常越大 | `[1,2]·[3,4]=3+8=11` | `a @ b` | Linear Regression 的预测 `x·w` |
| L2 Norm | `||x||₂=sqrt(Σxᵢ²)`，向量长度 | `||(3,4)||=5` | `np.linalg.norm([3,4])` | 正则化、距离、归一化 |
| Euclidean Distance | 两点差向量的 L2 norm | `(1,2)` 到 `(4,6)` 为 `sqrt(3²+4²)=5` | `np.linalg.norm(a-b)` | KNN、K-Means |
| Cosine Similarity | `a·b/(||a||||b||)`，看方向、不看共同缩放 | `[1,0]` 与 `[2,0]` 为 1；与 `[0,1]` 为 0 | `a @ b / (np.linalg.norm(a)*np.linalg.norm(b))` | Dense Retrieval；零向量需单独处理 |
| Eigenvalue / Eigenvector | 若 `Av=λv`，方向 `v` 经矩阵变换只缩放 `λ` | `diag(2,1)[1,0]=2[1,0]` | `np.linalg.eig(A)` | PCA 用协方差矩阵的主方向 |
| SVD | 任意矩阵 `A=UΣVᵀ`；旋转、缩放、再旋转 | `diag(3,1)` 的奇异值为 3 和 1 | `np.linalg.svd(A)` | PCA、低秩近似、embedding 压缩 |

## 运行示例

```python
import numpy as np
a = np.array([1.0, 2.0])
b = np.array([3.0, 4.0])
print(a @ b)                         # 11
print(np.linalg.norm([3.0, 4.0]))    # 5
print(np.linalg.norm([1, 2] - np.array([4, 6])))  # 5
A = np.array([[2.0, 0.0], [0.0, 1.0]])
values, vectors = np.linalg.eig(A)
print(values, vectors)
u, singular_values, vt = np.linalg.svd(A)
print(u @ np.diag(singular_values) @ vt)  # reconstruct A
```

## 亲手练习

不用调用 `np.linalg.norm`，用 Python 循环实现点积与 L2 norm；再用固定向量 `[1,2,0]`、`[2,1,1]` 手算 cosine，并与 NumPy 比较。写出零向量为什么不能直接做 cosine 除法。面试检查：矩阵乘法形状如何计算？PCA 的 eigenvector 表示什么？SVD 与 eigen-decomposition 的输入限制有什么不同？
