# R4 测试与环境结果

## 环境

Windows 11 build 26100；Node 24.11.1、npm、Vitest 3.2.6、Next 16.2.4、TypeScript、Python 3.12.10；隔离 PostgreSQL `127.0.0.1:55447/scholar_upgrade`。测试数据库与历史 Phase 7 数据库分离。Node modules 在此 worktree 是指向另一个 worktree 的 Windows junction。

## 通过项

| 命令 / 验证 | 结果 |
|---|---|
| `npm test`（R4 脚本设为 `vitest run --no-file-parallelism`，数据库开关指向隔离库） | 78 files / 381 tests passed |
| `npm run test:quality` | 25 files / 142 tests passed |
| `npm run test:workflow` | 8 passed / 1 按脚本筛掉 |
| `npm run test:upgrade` | 12 files / 30 tests passed |
| `npx vitest run src/lib/__tests__/r4-rag-evidence.integration.test.ts src/lib/__tests__/r3-rag-e2e.integration.test.ts src/lib/__tests__/r2-retrieval-db.integration.test.ts --no-file-parallelism` | 3/3 passed |
| `npx vitest run src/lib/__tests__/budgeted-model.test.ts src/lib/__tests__/task-budget.test.ts src/lib/__tests__/rag-evidence.test.ts src/lib/tools/__tests__/search-tool-budget.test.ts src/lib/__tests__/retrieval-depth.test.ts` | 35/35 passed |
| Python Acceptance Tests：`python -m unittest discover -s . -p 'test_*.py' -v`（`scripts/acceptance`） | 24/24 passed |
| Python Research Tests：同命令（`scripts/research`） | 41/41 passed |
| `node --import tsx --test scripts/research/r4_retrieval.test.ts` | 3/3 passed |
| R4 reviewer browser suite：`npx playwright test -c scripts/research/playwright.r4.config.ts e2e-r4/blind-review.spec.ts`，以本机 Chrome 为 browser | 14/14 passed |
| `npx tsc --noEmit` | passed |
| `npm run lint` | passed，0 error / warning |
| `npm run build -- --webpack` | passed；有 jose Edge Runtime API 和 Next middleware deprecation 警告 |
| `git diff --check` | passed |

R4 reviewer tests 使用内存中的测试草稿，不写入正式人工标签。`npm test` 默认串行文件，是因为共享升级测试数据库包含全局 Worker/Job claim；并行全量曾观察到两个集成文件超时和跨文件 Job 竞争，而 `test:upgrade` 原本已串行。关闭文件并行后全量可重复通过且没有跳过测试。

## 浏览器 E2E 与构建限制

- 裸 `npm run build` 和 `npm run test:e2e` 的内建 Turbo server 在此 worktree 失败，Turbopack 报 `node_modules` junction 指向 project root 外。没有改动产品构建配置绕开它；`npm run build -- --webpack` 编译、类型检查和静态生成全部通过。
- 使用手动 `next dev --webpack` server、`PLAYWRIGHT_BASE_URL` 与本机 Chrome 运行产品 Playwright 后，普通模式 2 passed、3 skipped（现有 durable UI tests 需要 opt-in）。首次冷启动曾超时，预热后通过。
- 开启 durable opt-in 的浏览器套件中，local Mock OpenAI Worker runtime 单项通过；完整运行 2 passed、3 failed：两个既有浏览器 Job 恢复/合成结果显示用例未恢复页面答案，一个用例停留在 onboarding/session UI。数据库层 worker recovery、cancel、lease fencing 与预算测试均通过；因此不能声称生产 UI E2E 全面通过。

没有运行 GitHub Actions，也没有推送。原先四个测试失败先复现并修复：proxy `next/server` 测试隔离、Settings GET/PATCH 认证与数据库 Mock、Agent Run 缺失的 Prisma `userBilling.createMany` Mock；历史失败测试没有删除或 skip。
