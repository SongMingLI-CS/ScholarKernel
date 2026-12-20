# 外部服务：离线预检与联调验收

**配置完整、替身测试通过、真实联调通过是三件事。** 这里的预检只读取进程环境，不联网，不初始化 SDK，不查云凭据链，不写数据库，也不会把变量值、地址或原始异常写进检查报告。它不代替数据库、Redis 或服务健康探针。测试使用合成数据，不向第三方发送文档。

## 1. 在发布任务中先检配置

在已按锁文件安装依赖的源码目录中运行，使用与运行时一致的环境和构建时的 `NEXT_PUBLIC_BASE_PATH`。在开发机上可在 `node` 后加 `--env-file=.env`，脚本本身不自动加载文件。不要把密钥作为命令行参数，也不要把真实配置提交到 Git。

```sh
# 只检查已启用的服务、生产加密密钥及 Hosted 主模型凭据；允许设计中的本地降级
node --import tsx scripts/check-integrations.ts

# 推荐在发布流水线显式列出该部署必需的外部能力
node --import tsx scripts/check-integrations.ts --require=github,s3,models,layout,otlp

# 仅适用于确实需要全部 13 组外部能力的部署
node --import tsx scripts/check-integrations.ts --all
```

标准输出是 JSON，`liveChecks` 恒为 `false`。退出码 0 表示所选配置检查通过，1 表示有无效或缺失的配置，2 表示参数有误。服务状态分别为 `configured`、`disabled`、`fallback`、`invalid`。显式要求某项时，未启用或处于降级状态会使检查失败。比如自建站使用本地加密，不必要求远端 `kms`；未启用 Stripe 不必配置充值。

这是面向发布的严格子集：OAuth 要求独立配置 `AUTH_SECRET` 和 `AUTH_URL`，外部 URL 要求 HTTPS，不允许内嵌用户名、密码或片段；仅允许同机 OTLP 采集端使用回环 HTTP。预检不校验凭据有效性、域名控制权、网络连通性、额度、费用、路由实际调用情况或线上延迟。

### 三项独立开关

预检输出 `approvals.hostedCharges`、`approvals.checkout` 和 `approvals.projectFileHosting`。前两项仅在对应的 `SCHOLAR_HOSTED_CHARGES_APPROVED`、`SCHOLAR_CHECKOUT_APPROVED` 为 `1` 时开启。`PROJECT_FILE_HOSTING` 默认沿用原行为，显式 `0` 关闭，显式 `1` 需配置对象桶。三个开关的非空值仅接受 `0` 或 `1`。

启用托管计费要求 Hosted、主模型和每个显式路由的供应商与价表匹配。启用收款要求 Hosted 及完整 Stripe 配置。保留回调配置时仍可暂停新收款。`--all` 强制检查服务组，不能授权付费。见[计量和收款恢复](billing-recovery.md)。

## 2. 对照表

| 组 | 配置与常见失败 | 获准联调后应核对的结果 |
| --- | --- | --- |
| `github`、`google`、`oidc` | 各自的客户端 ID 和密钥；OIDC 另需 issuer。单人密码模式关闭 OAuth。公开回调根地址应为 `https://域名/部署子路径/api/auth`，独立部署省略子路径。 | 在各自的隔离测试应用中登记根地址加 `/callback/github`、`/callback/google` 或 `/callback/oidc`。同一账号二次登录不重复开户，退出后会话失效。SAML 需 OIDC 联邦网关。 |
| `stripe` | Hosted 模式；Secret、Webhook Secret、Price ID、以美分计的正整数和不带路径的应用 Origin。 | 仅用 Stripe 测试模式；核对一次性美元 Price 与金额一致，成功与取消回跳路径正确；两种支付成功事件及其重复投递合计只记一次账，未付款不入账。 |
| `s3` | 桶名；AWS 使用实际区域，R2 使用兼容端点。若显式指定 S3 凭据，必须同时给出两项；否则保留 AWS SDK 默认链。 | 用无敏感内容的小 PDF，在浏览器验证 CORS、签名 PUT、Content-Type/Length、If-None-Match、5 分钟有效期，以及 Worker 下载、解析和删除。 |
| `kms` | 生产需加密主密钥（兼容旧变量）；远端另选 aws、gcp 或 vault 并提供相应的密钥标识、区域或凭据。 | 用随机数据密钥做包裹与解包，另对无敏感样本测试轮换前后读取；核对撤销测试权限时能停止写入，保留旧密钥直到备份恢复验证完成。 |
| `layout` | 解析地址、可选 Bearer 密钥和超时。 | 合成双栏 PDF 验证页码、归一化坐标和原文高亮。先发送 multipart，仅在 415 后以 JSON 重试一次，共用时限；不确定是否收到文件时，不重复上传，改用本地解析。 |
| `embedding`、`rerank` | 嵌入地址、模型与可选密钥；精排支持 Cohere 或 HTTP 服务。项目内默认 lexical；显式选择 PROJECT_RERANK_PROVIDER=cohere 或 bge-http 时分别需要 Cohere 密钥或精排地址。 | 校验索引顺序、每条 1536 维；远端嵌入异常不能混入本地向量。更换模型后重建索引。精排失败时确认降级顺序及来源编号。 |
| `scholarly` | `SCHOLARLY_SEARCH=0` 关闭 Agent 额外聚合；完整配置要求 OpenAlex 和 Semantic Scholar 两项配额密钥，匿名模式标作降级。 | 用公开 DOI 和 arXiv ID 核对四源返回、作者及年份、重复 DOI 合并、缓存与限额。此开关不是禁止所有外部流量的网络策略。 |
| `models` | 托管模式需至少一个主模型密钥；角色路由每个候选还须具有对应主密钥或轮询池。单有池不能替代构建基础模型的主密钥。 | 逐个核对部署实际开放的模型、组织策略、流建立前降级和建立后不重放；对照供应商用量和内部账本。实际付费调用须先获授权。 |
| `otlp` | 设置 OTLP 通用端点或 traces 专用端点；`OTEL_SDK_DISABLED=true` 会禁用导出。 | 在测试采集端确认 Web 与 Worker 能串联同一次合成任务，进程退出前刷新；不记录正文、密钥、完整查询串或带签名的地址。 |
| `metrics` | 独立设置 OTEL_EXPORTER_OTLP_METRICS_ENDPOINT，不能只填通用根地址；间隔 5,000–60,000 毫秒。 | 核对实例、队列年龄、响应分桶、标签转换、告警触发与解除，见[值班手册](observability.md)。 |

## 3. 回归和验收记录

```sh
npm test -- src/lib/__tests__/integration- src/lib/__tests__/layout-parser-resilience.test.ts src/app/api/billing/__tests__/
```

新增用例在现有 Vitest 流程内运行。OAuth 提供方注册、支付、存储、KMS、模型、遥测通过 SDK 替身或合成 HTTP 响应校验；四源聚合使用本地 JSON 和 Atom 样本。它们不产生真实登录、交易、对象、推理或遥测事件。

**真实服务状态：尚未联调。** 仅在取得目标环境、测试身份、供应商权限和相应预算后逐项执行，留存以下不含密钥和个人信息的独立记录。不要用预检输出代替实测结果，也不要为通过检查而提交占位凭据。

| 提交 SHA / 环境 | 服务与场景 | UTC 时间 | 预期与实际结果 | 费用与清理确认 | 脱敏证据位置 / 复核人 |
| --- | --- | --- | --- | --- | --- |
| 待填 | 待填 | 待填 | 未执行 | 待核对 | 待填 |
