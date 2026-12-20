import { beforeEach, describe, expect, it, vi } from "vitest"

const tx = vi.hoisted(() => ({
  $queryRaw: vi.fn(),
  humanIntervention: { findFirst: vi.fn(), update: vi.fn() },
  agentJob: { updateManyAndReturn: vi.fn() },
  agentJobStep: { findUnique: vi.fn(), upsert: vi.fn() },
}))

vi.mock("@/lib/auth-user", () => ({
  resolveUserIdFromRequest: vi.fn(async () => "user-alice"),
}))
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: (work: (db: typeof tx) => unknown) => work(tx) } }))
vi.mock("next/server", async original => ({ ...await original<typeof import("next/server")>(), after: vi.fn() }))
const { POST } = await import("@/app/api/agent/intervention/route")
const { buildPeerReviewWorkflowNodes } = await import("@/lib/agent/planner")

function post(body: unknown) {
  return POST(
    new Request("http://localhost/api/agent/intervention", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  )
}

const LEGIT = buildPeerReviewWorkflowNodes()

function redirectBody(overrides: Record<string, unknown>) {
  return {
    sessionId: "job-1",
    jobId: "job-1",
    nodeId: LEGIT[0]!.id,
    approvalId: "question-1",
    attempt: 1,
    action: "redirect",
    instruction: "重点重写第三章",
    workflowNodes: LEGIT,
    ...overrides,
  }
}

describe("干预路由的拓扑入参校验", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    const now = new Date("2026-01-01T00:01:00Z")
    const deadline = new Date("2026-01-01T00:02:00Z")
    tx.$queryRaw.mockImplementation(async (parts: TemplateStringsArray) => {
      const sql = parts.join("?")
      if (sql.includes("set_config(")) return []
      if (sql.includes('FROM "AgentJob"') && sql.includes("FOR UPDATE")) {
        return [{ executionAttempt: 1, executionDeadline: deadline }]
      }
      if (sql.includes('FROM "HumanIntervention"') && sql.includes("FOR UPDATE")) {
        return [{ id: "question-1", attempt: 1, stepKey: "peer_review:decision",
          createdAt: new Date("2026-01-01T00:00:00Z"), expiresAt: deadline }]
      }
      if (sql.includes("clock_timestamp()")) return [{ now }]
      throw new Error("Unexpected approval query")
    })
    tx.agentJob.updateManyAndReturn.mockResolvedValue([{ id: "job-1", eventSequence: 7, executionAttempt: 1, workerGeneration: 1 }])
    tx.humanIntervention.findFirst.mockResolvedValue({ id: "previous-question" })
    tx.agentJobStep.findUnique.mockResolvedValue({ output: LEGIT })
  })

  it("空对象节点被拒（缺 id/type/provider/status）", async () => {
    const res = await post(redirectBody({ workflowNodes: [{}] }))
    expect(res.status).toBe(400)
    expect(tx.agentJobStep.upsert).not.toHaveBeenCalled()
  })

  it("非法枚举值被拒", async () => {
    const bad = [{ ...LEGIT[0], type: "definitely_not_a_task_type" }]
    const res = await post(redirectBody({ workflowNodes: bad }))
    expect(res.status).toBe(400)
  })

  it("节点数超上限被拒", async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ ...LEGIT[0], id: `n-${i}` }))
    const res = await post(redirectBody({ workflowNodes: many }))
    expect(res.status).toBe(400)
  })

  it("redirect 指令超长被拒（指令会进 prompt 与 checkpoint）", async () => {
    const res = await post(redirectBody({ instruction: "改".repeat(4001) }))
    expect(res.status).toBe(400)
  })

  it("workflowNodes 不是数组被拒（不静默回退到 checkpoint）", async () => {
    const res = await post(redirectBody({ workflowNodes: "not-an-array" }))
    expect(res.status).toBe(400)
  })

  it("重复节点 id 被拒（findIndex 只命中第一个，剪枝会插错位置）", async () => {
    const dup = [LEGIT[0], { ...LEGIT[1], id: LEGIT[0]!.id }]
    const res = await post(redirectBody({ workflowNodes: dup }))
    expect(res.status).toBe(400)
  })

  it("拒绝旧问题和跨轮次确认，首轮重复出现同一节点也不能省略身份", async () => {
    for (const body of [{ approvalId: "stale" }, { attempt: 2 }, { attempt: undefined, approvalId: undefined }]) {
      expect((await post(redirectBody(body))).status).toBe(404)
    }
    expect(tx.agentJob.updateManyAndReturn).not.toHaveBeenCalled()
  })

  it("没有同名旧问题的第一轮允许旧客户端确认，并使用锁后的数据库时刻", async () => {
    tx.humanIntervention.findFirst.mockResolvedValueOnce(null)
    expect((await post(redirectBody({ attempt: undefined, approvalId: undefined }))).status).toBe(200)
    expect(tx.humanIntervention.update).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "question-1", status: "pending" },
      data: expect.objectContaining({ resolvedAt: new Date("2026-01-01T00:01:00Z") }),
    }))
    const queries = tx.$queryRaw.mock.calls.map(([q]) => q.join("?"))
    expect(queries).toEqual([expect.stringContaining("set_config("), expect.stringContaining('FROM "AgentJob"'),
      expect.stringContaining('FROM "HumanIntervention"'), expect.stringContaining("clock_timestamp()")])
  })

  it("合法拓扑照常通过，且落库的是归一化后的节点", async () => {
    const res = await post(redirectBody({}))
    expect(res.status).toBe(200)
    const payload = tx.agentJobStep.upsert.mock.calls[0]?.[0] as
      | { create?: { output?: { topology?: { nodes?: unknown[] } } } }
      | undefined
    const persisted = payload?.create?.output?.topology?.nodes ?? []
    expect(persisted.length).toBe(LEGIT.length + 1)
    expect(persisted.every((n) => typeof (n as { id?: unknown }).id === "string")).toBe(true)
  })

  it("归一化不透传 __proto__ 键（下游任何 Object.assign 都不会改写原型）", async () => {
    // JSON.parse 会创建**自有**的 __proto__ 数据属性；对象字面量里的 __proto__
    // 只是设置原型，构造不出这个载荷。
    const polluted = JSON.parse(
      '{"id":"proto-node","type":"reasoning","provider":"cloud","status":"pending","__proto__":{"polluted":"yes"},"metadata":{}}'
    )
    expect(Object.prototype.hasOwnProperty.call(polluted, "__proto__")).toBe(true)

    const res = await post(redirectBody({ workflowNodes: [polluted] }))
    expect(res.status).toBe(200)

    const payload = tx.agentJobStep.upsert.mock.calls[0]?.[0] as
      | { create?: { output?: { topology?: { nodes?: unknown[] } } } }
      | undefined
    const first = (payload?.create?.output?.topology?.nodes ?? [])[0] as Record<string, unknown>
    expect(first.id).toBe(LEGIT[0]!.id)
    expect(Object.prototype.hasOwnProperty.call(first, "__proto__")).toBe(false)
    // 下游拿到这个节点做 Object.assign 时，目标对象原型不能被改写
    const clone = Object.assign({}, first)
    expect(Object.getPrototypeOf(clone)).toBe(Object.prototype)
  })
})
