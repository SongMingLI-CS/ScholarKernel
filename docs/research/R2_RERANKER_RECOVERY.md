# R2 Reranker 研究恢复状态

日期：2026-10-31。结论先说清楚：旧 Mac 上的 `ScholarKernel-reranker` 研究仓库没有在当前可访问工作区恢复；没有找到原始训练脚本、数据处理记录、数据许可文件、tokenizer/config 或 checkpoint。当前只有可追溯的评测修复、历史文档和已保存的 NFCorpus 排名产物。本轮没有训练任何 reranker，也没有把新权重伪装成历史 checkpoint。

## 1. 恢复检查范围

检查了当前可访问的重点路径：

- `D:\GitHub\SongMingLI-CS`
- `F:\Projects\Github\SongMingLI-CS`
- `F:\Projects\Codex\2026-10-31\files-pasted-by-the-user-scholarkernel\work`
- `C:\Users\Lenovo\Desktop`
- `D:\Archive`、`D:\Download`、`D:\Downloads`
- `F:\AI`、`F:\Learning`

搜索了目录名、Git bundle、模型权重文件、训练参数文件、NFCorpus/SciFact 数据文件、qrels、许可/清单文件。结果如下。

| 对象 | 状态 | 说明 |
|---|---|---|
| 原研究 Git 仓库 `ScholarKernel-reranker` | 未找到 | 重点路径下没有同名目录或 checkout |
| Git Bundle | 未找到 | 没有与 ScholarKernel/reranker 相关的 `.bundle` |
| 源码备份 | 未找到 | 只有主仓库中的评测重算脚本与文档，不是训练源码 |
| 数据 Manifest | 未找到 | 没有原始 SciFact/NFCorpus 下载清单或许可清单 |
| 训练样本生成器 | 未恢复 | 本轮新增的是重建版负样本准备器，见第 3 节 |
| 模型配置 | 未找到 | 没有历史训练 config |
| Tokenizer | 未找到 | 没有历史 cross-encoder tokenizer 目录 |
| 训练日志 | 未找到 | 没有历史 loss/step 日志 |
| 模型 Checkpoint | 未找到 | 没有 `pytorch_model.bin`、`model.safetensors`、`training_args.bin` 等 |
| 原始数据许可与来源文件 | 未找到 | 不能据此重新声明数据许可已核验 |

搜索中出现的 `.bundle` 文件是无关 Unity 资源；出现的 `torch/distributed/checkpoint` 是 Python 包内部目录，不是研究 checkpoint。除此之外没有发现可用的 reranker 权重或训练数据。

## 2. 当前仍可追溯的历史证据

### 2.1 历史训练事实

来自 `docs/upgrade/phase4-reranker.md`，属于历史文档记录，不是本轮重新运行的结果：

- 基础模型：`cross-encoder/ms-marco-MiniLM-L6-v2`
- 历史 revision：`c5ee24cb16019beea0893ab7796b1df96625c6b8`
- 历史训练环境：Apple Silicon MPS、Python 3.13.3、PyTorch 2.8.0、Transformers 4.57.1、tokenizers 0.22.1
- 训练数据：SciFact 官方 train claims；排除 2 条与 dev 精确重复的 train claim；505 个带证据 query group、564 个正样本 pair、2,020 个 BM25 未标注候选负例
- 参数：1 epoch、batch size 16、learning rate `2e-5`、最大 pair 长度 384、`BCEWithLogitsLoss`
- 历史 seed：`20261030`
- 历史 checkpoint 目录哈希：`81e76d68e3a50f482ace7dceb72be2d21ef89909eb6933bcbeda0bdca7b104cb`

`81e76...` 是“排序后的目录相对路径字节 + 文件内容”的组合哈希，不是单个权重文件的 SHA-256。恢复后必须按同一算法、同一相对路径集合复核；不能用某个 `.safetensors` 文件的哈希替代。

### 2.2 历史 SciFact 结果（文档保存，未重跑）

| 方法 | Recall@5 | Recall@10 | Recall@20 | MRR@10 | nDCG@10 |
|---|---:|---:|---:|---:|---:|
| BM25 | 0.8728 | 0.9295 | 0.9479 | 0.7852 | 0.8163 |
| Dense | 0.8685 | 0.9117 | 0.9516 | 0.7314 | 0.7743 |
| Hybrid RRF | 0.9035 | 0.9383 | 0.9580 | 0.7896 | 0.8234 |
| Hybrid + pinned 预训练 Cross-Encoder | 0.9262 | 0.9551 | 0.9803 | 0.8447 | 0.8675 |
| Hybrid + SciFact 微调 Cross-Encoder | 0.9408 | 0.9819 | 0.9883 | 0.8838 | 0.9050 |

这是单个英文公开 benchmark 的 dev 结果；dev 同时用于选 epoch 和报告，不是独立 test。原始逐查询排名和 checkpoint 不在当前工作区。

### 2.3 历史 NFCorpus 结果（已修正重算）

`docs/research/RERANKER_EVALUATION_CORRECTION.md` 保留了评测公式修正后的结果。历史错误公式把 nDCG 的 IDCG 当成二值理想值，导致 grade-2 正例排第一时 nDCG 可大于 1；修正协议为 `trec-linear-gain-v2`。修正后：

| 系统 | nDCG@10 | Recall@10 | MRR@10 |
|---|---:|---:|---:|
| BM25 | 0.306945 | 0.149150 | 0.515083 |
| Dense | 0.316673 | 0.154988 | 0.507654 |
| Hybrid | 0.336756 | 0.161469 | 0.546190 |
| Pretrained reranker | 0.354809 | 0.166475 | 0.579454 |
| Fine-tuned seed 20261030 | 0.358888 | 0.167237 | 0.578021 |
| Fine-tuned seed 20261031 | 0.358211 | 0.168265 | 0.578713 |
| Fine-tuned seed 20261032 | 0.360271 | 0.169302 | 0.582746 |

三个 seed 的 nDCG 算术均值为 `0.359123`，相对 pretrained 为 `+0.004315`。这只是多个 checkpoint 的指标平均，不是模型 ensemble；原始权重仍缺失。NFCorpus test 只作为描述性结果保留，没有参与本轮参数选择。

## 3. 本轮新增内容的性质

| 内容 | 分类 | 状态 |
|---|---|---|
| `scripts/research/prepare_reranker.py` | Reconstructed Implementation | 可运行；只做负样本准备 |
| `research/configs/reranker-reconstruction.json` | Reconstructed Implementation | 不是历史训练配置 |
| `research/requirements-reranker.txt` | 环境声明 | 依赖已在本机验证导入 |
| 任何新训练权重 | 尚未产生 | 本轮禁止训练，没有 checkpoint |
| 旧 Mac checkpoint | 未恢复 | 不能用新权重替代 |

`prepare_reranker.py` 支持 Random / BM25 / Dense / Mixed 四种负样本策略，固定每条 query 4 个负例，Mixed 为 BM25 2 个 + Dense 2 个；拒绝 test split、重复 query、正例缺失和不足的困难负例，不做静默策略回退。它明确输出 `reconstructed-not-historical` 与 `not-trained`，并警告未标注文档不等于真实负例。

## 4. 独立研究环境

当前可用的 Windows 隔离环境：

- Python `3.12.10`
- PyTorch `2.12.0+cu130`
- Transformers `5.22.1`
- tokenizers `0.23.3`
- scikit-learn `1.9.1`
- NumPy `2.5.4`
- GPU：NVIDIA GeForce RTX 4070 Laptop GPU，CUDA 可用

已执行 import smoke test：`torch`、`transformers`、`tokenizers`、`sklearn` 均可导入，CUDA 可用。没有下载基础模型权重，没有加载 checkpoint，没有执行训练。

环境依赖记录在 `research/requirements-reranker.txt`；CUDA 版 PyTorch 需按文件内注释从 PyTorch 官方 CUDA 索引安装。历史环境是 Apple MPS + 旧版本栈，因此任何在新环境重新训练的结果都必须登记为“Newly Trained Experiment”，不能称为历史复现。

## 5. 后续实验计划

```text
冻结：base model revision、tokenizer revision、正样本、负例总数、候选池、开发集
比较：Random / BM25 Hard / Dense Hard / Mixed
随机种子：17 / 29 / 43 / 59 / 71（五个）
每个策略每个种子独立训练与评测
```

| 变量 | 固定值或计划 |
|---|---|
| Base model | `cross-encoder/ms-marco-MiniLM-L6-v2` |
| Revision | `c5ee24cb16019beea0893ab7796b1df96625c6b8` |
| Tokenizer | 与 base revision 对齐；当前未恢复，需先取得并校验 |
| 正样本 | SciFact train，冻结并 hash |
| 负例总数 | 每 query 4 个 |
| Mixed | BM25 2 + Dense 2 |
| Batch size | 16 |
| Optimizer | AdamW |
| Learning rate | `2e-5` |
| Epoch / step budget | 1 epoch；固定总 step 预算 |
| 推理候选池 | 训练前冻结并 hash；不在 test 上调参 |
| 主指标 | 独立确认集上的端到端 nDCG@10 |
| 次指标 | Recall@5/10/20、MRR@10、配对逐 query delta |
| 统计 | 五个 seed 的均值/方差；配对逐 query 分析；不宣称显著性除非有相应检验 |

每个策略在每个 seed 下生成独立的 run ID、数据 manifest hash、tokenizer revision、checkpoint 目录哈希和评测产物。报告必须同时给出五个 seed，不允许只挑最好 seed。

## 6. 训练前的硬阻塞

在以下条件满足前，不应开始训练：

1. 找回或重新取得合法、可核验的 SciFact/NFCorpus 数据与许可文件。
2. 恢复原始数据 manifest、tokenizer/config 与训练样本生成器；若重建，登记为新实现。
3. 明确 base model 与 tokenizer revision，并完成本地加载 smoke test。
4. 审计未标注负例的 false-negative 风险；必要时人工抽查。
5. 冻结候选池和开发集，并写入不可变 hash。
6. 获得训练计算与时间的明确授权；本轮没有该授权。
7. 明确 checkpoint 的目录哈希算法，禁止把组合哈希写成单文件 SHA-256。

## 7. 结论

- 恢复状态：**未恢复**，不是“部分恢复后假装完成”。
- 可复现的只剩：历史文档、评测修正、NFCorpus 保存排名与重算产物、重建版负样本准备器。
- 本轮没有训练、没有新权重、没有外部模型调用。
- 下一步应先做数据与许可恢复，再做 4 策略 × 5 seed 的受控训练；这两步都需要新的明确授权。
