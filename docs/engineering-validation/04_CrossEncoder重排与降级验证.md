# CrossEncoder 重排与降级验证

## 实现与配置

ScholarKernel 已有 `src/lib/document/rerank-gateway.ts` 的 provider 链路，本轮增加本地服务适配及批量/超时保护。可选使用固定 revision 的本地 CrossEncoder；demo 配置为 `cross-encoder/ms-marco-MiniLM-L6-v2` revision `c5ee24cb16019beea0893ab7796b1df96625c6b8`，该模型面向英文。SciFact 评测默认配置使用 mMARCO multilingual 模型；两者不可混作同一次实验。模型信息及版本应随评测配置记录。

流程：BM25/Dense → RRF → 有界候选 → CrossEncoder → 按有限合法分数重排。上游失败、超时、响应无效或部分索引异常时沿用融合顺序；不以异常分数覆盖既有排名。实际候选集和耗时由 demo/服务日志观测，本轮没有生成完整 benchmark 延迟分布。

## 真实运行

本地 CPU 服务在公开论文演示中实际载入 pinned English CrossEncoder 并返回结果；attention mechanism 对应的 Figure 3 段落排在 greenhouse 对照段落之前。该结果只证明模型端到端被调用，不是独立质量基准。

另一次 SciFact 批量运行完成了 corpus embedding，但第一次 CrossEncoder 请求返回 HTTP 503。Windows 记录到 Torch 的 CPU allocator 请求 24 MiB 失败，而系统提交空间几乎耗尽。该运行没有输出排名指标。增加 `LOCAL_RELEASE_EMBEDDING_ON_RERANK=1` 选项，在需要排序时先释放 embedding 模型并 GC；单元测试验证开关的状态转换。此开关尚未完成 SciFact 重跑验证，因此不声称已解决评测 OOM。

## 异常测试证据

`rerank-gateway.test.ts` 覆盖 provider timeout/异常、无效/缺失分数与 lexical fallback；这些为 mocked provider 测试。真实服务仅验证成功模型路径，没有在真实模型服务中注入网络中断或超时。

## 限制

- CPU 内存提交限制会阻碍 embedding 与 CrossEncoder 顺序加载；需要足够 Windows pagefile/commit 或更大内存环境。
- 英文 CrossEncoder 不应用于中文质量结论。
- 重排只会改变召回候选内部顺序，不能找回 BM25/Dense/RRF 候选池之外的相关文档。
- 本轮未报告端到端 P50/P95 延迟、成本估计或显著性结论。
