# Deep Learning 与 PyTorch

学习顺序：Perceptron → Sigmoid/ReLU/GELU → MLP forward → loss → chain rule/backprop → SGD → Momentum → Adam/AdamW → regularization → batch/epoch/DataLoader → Autograd → training loop。

先手算 `z=w·x+b` 及平方损失梯度，再扩展 sigmoid/BCE 和多层链式求导，最后运行 [Query–Document 分类项目](query-document-classifier/README.md)。该项目只从固定 seed 合成四个数值特征，不下载真实语料/权重。

ReLU 在负半轴导数为零；Sigmoid 饱和时梯度变小；`GELU(x)=xΦ(x)` 平滑抑制负值。SGD 用当前 batch 梯度；Momentum 累积方向；Adam 用一、二阶移动平均自适应步长；AdamW 将 weight decay 与梯度更新解耦。Epoch 是训练数据遍历一轮，batch 是一次更新处理的样本数。PyTorch autograd 记录张量运算图并计算梯度，optimizer 执行 `zero_grad/backward/step`。

在 dev 上使用预先固定的选择规则；test 保留一次确认。Cross-Encoder 仅做结构学习，本轮不调用模型。理解题：1. `requires_grad` 做什么？2. `train()`/`eval()` 影响哪些层？3. Adam 与 AdamW 的 weight decay 有何差别？面试题：描述一轮训练并解释 `zero_grad` 的必要性。
