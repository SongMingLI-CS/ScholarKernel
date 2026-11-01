# R3 Agent 拓扑与公平性审查

研究问题仍未得到质量层面的回答：一个 SciFact 问题、三份待人工标注回答，无法说明 Single-Agent 或 Multi-Agent 的一般优劣。以下只比较原始 Trace 可证实的结构与资源。

## 实际执行图

源文件为 `scripts/research/run_answer_experiment.py` 的 `TOPOLOGIES`、`messages_for` 和 `run_experiment`；逐节点验证结果为 `artifacts/r3/audit.json`。图中的箭头表示收到其他节点的完整输出；每个节点另收到同一问题和同一证据。

```mermaid
flowchart LR
 subgraph A[Condition A]
  A1[Analyst] --> A2[Answer]
 end
 subgraph B[Condition B]
  B1[Analyst] --> B4[Answer]
  B2[Checker] --> B4
  B3[Reviewer] --> B4
 end
 subgraph C[Condition C]
  C1[Analyst] --> C2[Checker]
  C1 --> C3[Reviewer]
  C2 --> C3
  C1 --> C4[Answer]
  C2 --> C4
  C3 --> C4
 end
```

- A 为 Analyst 后接最终回答，共两次推理调用；不能把它描述为一次调用。
- B 按 Analyst、Checker、Reviewer、Answer 顺序调用。前三个节点输入中的 `shared_agent_messages` 均为空，只有 Answer 收到三份输出。分析独立，但历史运行器没有并行调度它们。
- C 同样顺序执行四次调用。Checker 看见 Analyst；Reviewer 看见 Analyst 和 Checker；Answer 看见三者。由真实消息绑定证明协作，无需根据角色名推测。

每条父消息均与先前该节点的原输出逐字比对。中间分析不是外部新增证据。所有节点的真实请求均无工具，非流式，无额外检索或 Fetch。原始耗时字段是经过时间，没有完整墙钟起止时间；串行结论由冻结源码及 Trace 的依赖/执行顺序共同支持。

## 共同配置与差异

三个条件均来自 `scifact-dev-3`，同一来源 `scifact:14717500` 和同一固定证据摘录；没有实际执行检索，不能据此比较召回。相同角色使用相同 system prompt，最终回答提示词相同，引用格式均要求 `[n]`。`prompt_hash` 是逐次实际 messages 的哈希；请求还包含相同的模型、temperature=0、有效 top_p=1、thinking disabled、reasoning none、max_tokens=1024、tool_choice none。

响应模型与 fingerprint 相同；日期模型版本只是冻结配置的期望值，没有独立服务端版本证明。单次输出上限相同不意味着总计算预算相同：A 两次，B/C 四次；C 的信息共享进一步增加输入长度。温度为零也不等于已验证的跨次完全确定性。

## 逐任务观察：scifact-dev-3

A 输入/输出为 583/291，总计 874 tokens；B 为 1,586/856，总计 2,442；C 为 2,274/974，总计 3,248。均为 Provider Usage，缓存命中为零。

以 A 为基准，B 多 2 次调用（+100%），输入多 1,003（+172.04%），输出多 565（+194.16%），耗时多 4,158.976 ms（+121.14%），保守估算费用多 0.006526 元（+186.78%）。

以 A 为基准，C 多 2 次调用（+100%），输入多 1,691（+290.05%），输出多 683（+234.71%），耗时多 4,479.149 ms（+130.46%），保守估算费用多 0.008846 元（+253.18%）。原始精度与公式 `相对差异=(条件值−A)/A` 保存在 `audit.json` 的 `difference_from_single`，不以展示时的舍入值重算。

Latency 分别为 A 3,433.238、B 7,592.214、C 7,912.387 ms；估算费用分别为 0.003494、0.010020、0.012340 元。没有账单确认，没有重复采样，因此不能将这些值解释为稳定延迟分布或确定的长期成本。

三份原回答均保留在 R2 原始 JSONL，盲评包未润色、裁剪或替换它们。回答长度、范围和措辞可以描述，但在人工证据判断前不将其转换为质量排名，也不根据 fixture 标签自动判断答案错误。

## 得到人工结果后

`r3_evaluation.py score` 输出每个任务/条件的原始标注计数、Citation Support、Citation Resolution，以及相对 A 的绝对和相对差异；基准为零或缺值时相对差异为 null。原子论断分母、缺失引用和无效引用同时保留。人工质性备注用于审查完成度与不确定性，未建立量表时不伪造其数值分数。

当前质量指标仍为 **Not Evaluated**，因此也不能计算“每元质量收益”。即使三份全部标完，仍只有一个配对任务；不做显著性检验，不宣称稳定协作收益。后续应预先冻结更多独立学术任务、领域分层、人工流程与费用上限，并区分等预算对照和等拓扑对照；本轮未执行这些实验。
