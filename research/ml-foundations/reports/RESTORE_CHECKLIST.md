# ScholarKernel-reranker 恢复与迁移清单

## 当前设备核验

截至 2026-10-31，在当前可访问的 F:\Projects\Github\SongMingLI-CS 与本任务 Codex work 目录中，没有 ScholarKernel-reranker checkout；没有 trainer 源码匹配文件，也没有 .safetensors、.pt、.pth、.ckpt 或 pytorch_model.bin 权重文件。独立研究仓库未恢复。旧 Mac 本身不在此本地文件核验范围内，不能据此断言旧 Mac 数据已丢失。

Phase 6 报告中记录的原 checkpoint SHA-256 为 81e76d68e3a50f482ace7dceb72be2d21ef89909eb6933bcbeda0bdca7b104cb。当前没有对应本地权重可以重算此 hash；因此它只是历史声明，不能作为 checkpoint 已恢复、模型可加载或新设备复现成功的证据。其他两个历史训练结果 hash 也记录在 docs/phase6/AI_RESULTS.md，不替代实际文件验证。

## 找回时的只读取证顺序

1. 先复制旧 Mac 上独立 Git 仓库为只读镜像；保留原仓库不动，并记录 remote、branch、HEAD、未提交文件和 Git LFS 指针状态。
2. 对复制件中逐文件 checkpoint、tokenizer、训练日志、query/positive/negative pair、processed data 和官方原始 split 计算 SHA-256；将 manifest 与仓库 commit 对应。
3. 对照模型 ID 与 revision、tokenizer revision、max length、训练 seed、batch、learning rate、epochs、optimizer、loss、负样本采样、dev checkpoint 选择规则、PyTorch/Transformers/CUDA 版本。
4. 在隔离环境加载本地 checkpoint：先做配置和 tokenizer 加载，再对固定输入做 deterministic score smoke test；记录 CPU/CUDA、dtype 和 checksum。避免 `from_pretrained` 在缺失时自动联网下载。
5. 将依赖、加载脚本和 manifest 迁入 research/r1-ml-foundations，不把用户缓存、密钥、私有语料或模型文件提交进 Git。
6. 先运行原仓库小型单元测试与固定样本 smoke test，再由人工审查本地迁移 diff；不要训练，也不要在 NFCorpus 上重新选 checkpoint。

## 找不回时

- 保留已有 NFCorpus JSONL 和本次独立复核结果，记录其输入 SHA-256。
- 不从报告中的 hash 反造 checkpoint，不把此次课程实现冒称为旧训练复现。
- 只有用户显式同意新的训练预算、数据来源、存储位置和固定配置后，才另起训练；新结果应以全新 experiment ID、commit、seed、日志和 SHA-256 标记。
- 训练之前先证明磁盘空间足够、数据许可允许使用、train/dev/test 边界固定，且验证数据没有被重复用于调参。
