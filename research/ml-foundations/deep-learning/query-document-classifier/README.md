# Query–Document Relevance Classifier

## 范围和数据

二分类 Query–Document pair，四个**合成**数值特征：词项重叠、cosine-like similarity、BM25-like score、长度惩罚。标签由固定潜在线性规则加随机性生成。只用于学习 BCE、反向传播、训练循环和过拟合诊断，不是 ScholarKernel 训练数据或真实检索评测。

## 模型和执行

固定 seed 生成 2048 pairs，按 1536/256/256 切 train/dev/test。标准化统计只拟合 train。先比较 `Linear(4,1)` Logistic baseline，再比较 `Linear(4,16)→ReLU→Linear(16,1)` MLP；相同 batch、optimizer 和 split。报告 BCE、accuracy、参数数目、seed、设备、torch 版本。训练流程为 `zero_grad → forward → BCEWithLogitsLoss → backward → optimizer.step`。

安装与硬件匹配的 PyTorch 后，从仓库根运行：

```powershell
$env:PYTHONPATH = "research/ml-foundations/src"
python research/ml-foundations/experiments/train_query_document.py --seed 17 --epochs 80 --device auto
```

JSON 写入 `experiments/results/query_document_seed-17.json`。不下载模型，也不上传数据。GPU kernel 可能有非确定性；单测固定 CPU 检查复现。

## 练习

比较 linear 与 MLP，不预设 MLP 一定更优。为特征加入尺度偏移或噪声，只用 dev 调整。理解题：1. 为什么 scaler 只能 fit train？2. BCE 和 accuracy 分别量什么？3. 高训练准确率、低 test accuracy 说明什么？面试题：逐步描述训练循环。真实 Transformer Cross-Encoder 需要另行固定 revision、数据许可和算力预算，本项目不会启动它。
