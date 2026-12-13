# PostgreSQL 租户隔离与运行角色

个人组织的 ID 与用户 ID 一致。团队成员身份不会自动共享个人会话、知识库、模型密钥或账单。对于个人文档，除属主之外只有明确邀请的协作者可以编辑指定文档，不能因此读取整个会话。

## 部署顺序

使用带 pgvector 的独立数据库和默认 `public` schema。数据库管理员预先创建两个全新的独立 LOGIN，例如 `sk_web` 和 `sk_worker`，凭据由部署平台保管。要求均为非表所有者、无其他角色成员关系、无数据库或 schema 创建权限、无超级用户权限、无 BYPASSRLS。不要对 PUBLIC 或运行角色配置「所有表」的默认授权。在允许 PUBLIC 创建对象的旧数据库上，先由 DBA 审核和收紧 schema 权限。

1. 首次启用时，先排空旧 Worker，暂停旧版 Web 写入。由**同一迁移所有者**依次部署所有迁移（包括文献租约、向量检查点与协作权限通知），随后授予运行角色权限。不要用 `db push` 代替 SQL 迁移。示例在受控发布环境中执行，`MIGRATION_DATABASE_URL` 是直接连接：
   ```sh
   DIRECT_URL="$MIGRATION_DATABASE_URL" npm run db:migrate
   psql -X "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 \
     -v app_role=sk_web -v worker_role=sk_worker \
     -f scripts/provision-roles.sql
   ```
   Compose 自带数据库也需先执行独立迁移与授权，再启动运行进程。授权脚本可重复执行，不创建登录或分发密码。新增表、视图、列或新的访问路径后要审核权限并重新执行。脚本拒绝明显冲突的已有权限，不负责清理旧账号的所有历史授权。
2. Web 和协作进程仅使用 `sk_web`，Worker、保留期清理和密钥轮换仅使用 `sk_worker`。直接启进程时，将对应的连接串设为该进程的 `DATABASE_URL`。Compose 分别使用 `DATABASE_URL` 和 `WORKER_DATABASE_URL`，迁移使用 `MIGRATION_DATABASE_URL`。分权部署必须明确配置三者，不得依赖兼容旧环境的 URL 回退；不要把所有者的直连地址注入运行进程。
3. 配置独立 Worker 和 Redis；禁用开发用的 `AGENT_INLINE_EXECUTION`。队列发现视图只授予 Worker，Web 不能在进程内代替 Worker 执行。若发布校验失败，暂停流量、核对迁移顺序及授权，不要给运行角色增加 BYPASSRLS 或切换到所有者账号。

## 权限与代码约束

- 登录、会话令牌及账号身份由 Web 处理。注册触发器在函数内为新用户初始化个人组织、成员和工作区，然后恢复原事务上下文。待删对象队列和支付事件去重键是服务级数据，不属于可下发给租户的业务查询结果。
- 个人路径使用 `withPersonalOrganization`，用户 ID 必须取自已认证会话、经过验证的服务输入或数据库中的任务。团队路径用 `withOrganization`，只有成员行加锁且权限通过后才调用业务逻辑。保留路由层的属主校验。历史无属主会话只有在默认个人上下文下兼容，启用身份认证后仍按用户 ID 筛选。
- 每次读取、写入、事件流轮询和后台处理都在短事务中用参数化 `set_config(..., true)` 写入当前作用域，通过同一个 `tx` 访问数据。不要使用会话级 SET、把连接交回连接池后再查询，或在事务内等待模型、对象存储、KMS 响应。
- 协作事务通过 `withDocumentAccess` 验证单个文档。数据库函数 `sk_can_edit_document` 使用固定搜索路径，仅返回布尔值；文档和版本记录依赖当前文档和用户再次校验权限。
- Worker 仅通过 `sk_agent_queue`、`sk_document_queue`、`sk_retention_queue` 和 `sk_rotation_queue` 发现任务、组织或用户标识及必要状态。视图不暴露正文、密钥、检查点或支付数据。读取任务内容前从持久记录恢复作用域，不能直接把队列提供的租户 ID 当作授权。
- RLS 约束缺少过滤条件或未设置上下文的普通查询，不替代身份认证、服务端授权和参数化查询。应用负责设置可信的事务上下文；不能把数据库登录交给终端用户。迁移所有者会绕开其所拥有表的 RLS，不能用它来验收租户边界。

## 验收

在**一次性的本机回环测试库**执行上述迁移和授权，再将 `DATABASE_URL`、`WORKER_DATABASE_URL` 指向该库的两个真实非特权登录。不得在业务数据库运行：用例创建测试用户、团队及不可变账本和审计记录，运行后应销毁整个测试库。

```sh
SCHOLAR_TEST_RLS=1 npx vitest run --maxWorkers=1 --minWorkers=1 \
  src/lib/auth/__tests__/tenant-roles-postgres.test.ts \
  src/lib/ops/__tests__/runtime-role-postgres.test.ts \
  src/lib/__tests__/collaboration-authorization-postgres.test.ts
```

用例检查两个角色的 RLS 生效状态及队列/身份表权限差异，验证个人账务、连接池复用与回滚、会话和共享文档、团队权限、知识库片段，以及 Web 提交、Worker 认领与完成、Web 回放事件。其他需要直接装载测试夹具的数据库用例使用单独的迁移所有者连接，不与本验收混跑。
