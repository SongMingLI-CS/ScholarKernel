# R3 Citation Support 人工盲评操作

当前三份回答均未完成人工标注，质量指标为 **Not Evaluated**。本轮没有将 AI 分解、自动标签或程序测试用的合成标注作为人工研究结果。没有第二位标注者，也没有双人一致性统计。

## 发给评审者的内容

只发 `artifacts/r3/reviewer/` 文件夹：`review.html` 可直接离线打开，`packet.jsonl` 是相同的结构化材料。每份只展示随机 Blind ID、原问题、原回答及带 token/Source ID 的原证据。问题从已验证的 fixture 恢复，并与原 Prompt 核对，没有根据回答猜测。

不要向评审者发送本报告、架构比较、原始 Trace、R2 目录或 `coordinator/`。该目录内 `annotation-key.json` 保留新 Blind ID 到 task/condition 的双射及问题、回答、来源哈希。随机 ID 与展示顺序重新生成，避免沿用 R2 可关联顺序。

页面源代码及内嵌数据也不含条件名、调用数、耗时、费用、模型中间消息、fixture 预期标签或开发者评价。浏览器测试核对了这一点，并验证页面不发出外部请求。盲化仅指元数据隔离；文风仍可能让评审者产生猜测，不能声称完全消除了推断风险。已看过条件映射的人不应被记作独立盲评者。

## 人工操作

1. 填写标注者代号，独立阅读问题、回答和来源。
2. 逐条添加事实性原子论断，复制原回答中的连续原文片段。一句话可拆成多条；不要把含多个判断的一段当作一个 Claim。`claim_id` 在一份回答内唯一。
3. 标记事实性与否，并填写 supported / partially_supported / contradicted / insufficient_evidence。标签判断的是回答中的该论断与给定来源的关系，不是简单照搬原问题的真假标签。
4. 每条引用填 `{token, source_id, evidence_relation, evidence_span}`，引用多篇则填多个对象。`evidence_span` 建议复制可核验原文。无引用填 `[]`；错误或无法解析的引用照实保留，不补造引用。来源正确但不支持时记录相应 relation。
5. 在复查备注中分别说明无引用、无效引用、来源不支持、正确表达不确定性、超出证据的延伸或合理非事实性建议；质性栏记录回答完成度和不确定性表达。这里不自动生成数值量表。
6. 复查来源和引用，确认覆盖回答中的全部事实论断后，才勾选人工确认。存在争议勾选 disputed，交由人工裁决。未勾选、未填写身份或没有论断时，导出保持 pending。
7. 导出 `human-annotations.jsonl`，交回协调者；定期导出草稿，页面刷新不会保存输入。页面不自动评分或自动完成标注。

对于“不提及某项目”“未比较某属性”“给定证据不能支持原命题”等，应分别核验来源范围与限定。不能把正确的证据不足结论自动算错，也不能把合理建议塞入事实性分母。相互独立的多条事实必须人工拆分；程序只能检查结构、原文绑定和声明，不能替代对完整性与原子性的人工判断。

## 评分口径

Claim-level Citation Support Rate 的分母是所有事实性原子论断；分子要求论断标签为 supported，且至少有一条实际出现在原回答中、可以解析到允许来源、并被人工标为 supported 的引用。部分支持、反驳、证据不足及未引用的事实论断都不能进入分子。无事实性论断时返回 null，不伪造零分或满分。

另保留四类 Claim Label 计数、缺引用的事实论断数、不可解析引用数、引用反驳/部分支持/证据不足计数。原基础评分器的 `unsupported_factual_claim_count` 表示标签不是 supported；R3 另给出 `factual_claims_without_full_citation_support`，覆盖标签虽 supported 却未有充分引用的情况。`uncited_factual_claim_count` 在 R3 表示原标注引用数组为空，不能把“填了无效引用”混同为“未引用”。

Citation Resolution 只检查回答中的数字 token 是否对应来源；它不是 Citation Support。Claim 文本与 Citation 关系均须人工填写，程序不会从引用能解析这一事实推断标签。

## 协调者运行命令

以下在 R3 仓库根目录执行；原始数据、映射与标注分别保存。当前 pending 包运行评分会被拒绝，这是正常状态。

```powershell
# 生成新的独立盲评包；既有目录会拒绝覆盖
..\r2-python\Scripts\python.exe scripts/research/r3_evaluation.py prepare --output ..\another-blind-review

# 验证本机原始文件仍与审计时一致
..\r2-python\Scripts\python.exe scripts/research/r3_evaluation.py verify --hashes docs/research/artifacts/r3/coordinator/original-hashes.json

# 仅在人工交回完整标注后运行；输出必须是新文件
..\r2-python\Scripts\python.exe scripts/research/r3_evaluation.py score --annotations ..\human-annotations.jsonl --key docs/research/artifacts/r3/coordinator/annotation-key.json --hashes docs/research/artifacts/r3/coordinator/original-hashes.json --output ..\r3-human-scores.json
```

哈希清单使用本次实际绝对路径；移机后应只读核验原始文件与历史哈希并明确映射路径，不用新的内容冒充旧实验。旧 SQLite 不在 Git 中，缺失时 prepare 会报告缺失，不能宣称完成账本核对；本机本次账本已实际核对。

评分拒绝 pending/disputed、缺一条件、重复/未知 ID、Mock、被改写的问题/答案/证据、缺 Usage、未确认论断或未确认全覆盖。实际来源表中存在而回答未使用的 token 也不能“补进”标注提升分数。对应回归测试位于 `scripts/research/test_r3_evaluation.py`；其中的标签 fixture 仅用于单元测试，不是研究标注文件。

浏览器核验命令如下（无需启动应用服务器）：

```powershell
$env:R3_REVIEW_HTML=(Resolve-Path docs/research/artifacts/r3/reviewer/review.html).Path
# 本机已有 Chromium 1248；默认所需 1223 未安装，未下载新浏览器
$env:PLAYWRIGHT_EXECUTABLE_PATH='C:\Users\Lenovo\AppData\Local\ms-playwright\chromium_headless_shell-1248\chrome-headless-shell-win64\chrome-headless-shell.exe'
npx playwright test --config scripts/research/playwright.r3.config.ts
```

人工标注完成后仍只允许描述这一问题的配对差异。任何自动评审模型都不得替换或冒充人工结果；新的付费评审也不在本轮授权内。
