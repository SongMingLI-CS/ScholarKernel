# PostgreSQL 与 Agent 故障恢复验证

## PostgreSQL

本轮新增 `prisma/migrations/20261115150000_local_academic_retrieval/migration.sql`：增加文档 chunk 表、JSONB embedding 与 chunk 元数据，并为 `AgentJob` 加可空 conversation 关联。向量保留在 JSONB，不依赖 pgvector 扩展。chunk 替换与原文变更在同一事务内执行。

已运行 `npx prisma validate` 和 `npx prisma generate`。这两条命令验证 schema/client，不会连接数据库，也不能证明 SQL migration 可在真实 PostgreSQL 部署。

本机检查没有发现可用 PostgreSQL service/listener 或 `psql`；Docker daemon 在前序检查中不可用。因此没有运行 `prisma migrate deploy`、没有向任何数据库写入、没有进行双用户 DB 隔离或故障注入。CI workflow 配置 PostgreSQL 16 并执行迁移，但这次没有触发远端 CI。

## Agent

已有 `AgentJob` 状态与 JSON checkpoint 持久化。本轮继续传递并持久化 `conversationId`，保留原 checkpoint 的 error merge/顺序写入修复。Job 查询和介入路由按用户 ID 查询，启动研究前验证会话归属；本地检索也限制到归属会话。

Agent route 与 checkpoint 写顺序测试通过 mocked Prisma / runner；这能证明程序逻辑被调用，不证明跨进程故障恢复。

## 尚未实现/验证

仓库目前没有可证明的 worker claim token、租约续期/过期、并发领取仲裁或新 worker 接管 checkpoint 流程。本轮不把“持久 checkpoint”表述为“完整恢复”。真实两用户 PostgreSQL 授权、旧 worker 拒绝写入、数据库故障注入都尚未完成。要验证这些项目，先准备隔离测试数据库；不要指向生产库，也不要清空现有卷。
