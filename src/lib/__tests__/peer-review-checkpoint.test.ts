import { describe, expect, it, vi } from "vitest"

import {
  isStageComplete,
  mergePeerReviewCheckpoint,
  parsePeerReviewCheckpoint,
} from "@/lib/agent/peer-review-checkpoint"
import { executePeerReviewGroup } from "@/lib/agent/peer-review-runner"
import { buildPeerReviewWorkflowNodes } from "@/lib/agent/planner"
import type { NodeProgressPayload } from "@/lib/agent/executor-types"

describe("peer review checkpoint", () => {
  it("parsePeerReviewCheckpoint extracts peerReview from AgentJob checkpoint", () => {
    const cp = parsePeerReviewCheckpoint({
      phase: "running",
      peerReview: {
        version: 1,
        subject: "Abstract: test",
        methodologyReview: "R1 draft",
        completedStages: ["r1"],
      },
    })
    expect(cp?.methodologyReview).toBe("R1 draft")
    expect(isStageComplete(cp, "r1")).toBe(true)
    expect(isStageComplete(cp, "r2")).toBe(false)
  })

  it("mergePeerReviewCheckpoint marks stages without dropping prior drafts", () => {
    const base = mergePeerReviewCheckpoint(null, {
      subject: "Abstract",
      methodologyReview: "critique",
      markComplete: "r1",
    })
    const next = mergePeerReviewCheckpoint(base, {
      innovationReview: "novelty",
      markComplete: "r2",
    })
    expect(next.methodologyReview).toBe("critique")
    expect(next.innovationReview).toBe("novelty")
    expect(next.completedStages).toEqual(expect.arrayContaining(["r1", "r2"]))
  })
})

it("checks reviewer input and evidence before replay even after a paid sibling failed", async () => {
  const completed = new Map<string, unknown>()
  const deps = {
    activeProvider: { providerId: "openai" as const, model: "fixture" },
    checkpoint: { completed, save: async (step: import("@/lib/agent/job-step-checkpoint").JobStepUpdate) => {
      if (step.status === "done") completed.set(step.stepKey, step.output)
    } },
  }
  const generateReview = vi.fn(async ({ personaId }: { personaId: string }) => {
    if (personaId === "innovation_scout") throw new Error("sibling failed")
    return "review complete"
  })
  const input = {
    deps, userInput: "fixture subject", groupNodes: buildPeerReviewWorkflowNodes(),
    hooks: {}, generateReview, evidenceContext: "[1] paper A",
  }
  await expect(executePeerReviewGroup(input)).rejects.toThrow("sibling failed")
  expect(completed.has("peer_review:r1")).toBe(true)
  generateReview.mockClear()
  await expect(executePeerReviewGroup({ ...input, evidenceContext: "[1] paper B" })).rejects.toThrow("EvidenceChanged")
  await expect(executePeerReviewGroup({ ...input, userInput: "replaced" })).rejects.toThrow("EvidenceChanged")
  expect(generateReview).not.toHaveBeenCalled()
  expect(JSON.stringify([...completed.values()])).not.toContain("paper A")
})

it.each(["methodology_critic", "area_chair"])("never completes a blank %s output", async persona => {
  const nodes = buildPeerReviewWorkflowNodes()
  const patch = vi.fn()
  await expect(executePeerReviewGroup({
    groupNodes: nodes, userInput: "fixture", deps: { activeProvider: { providerId: "openai", model: "fixture" } },
    hooks: { onNodePatch: patch }, generateDebate: async () => "debate",
    generateReview: async ({ personaId }) => persona === personaId ? " " : "review",
  })).rejects.toThrow(/Empty|IncompleteOutput/)
  const failedId = persona === "area_chair" ? nodes[2].id : nodes[0].id
  expect(patch.mock.calls.some(([id, update]) => id === failedId && update.status === "done")).toBe(false)
})

describe("executePeerReviewGroup checkpoint resume", () => {
  it("skips R1 LLM when methodologyReview already checkpointed", async () => {
    const nodes = buildPeerReviewWorkflowNodes()
    const generateReview = vi.fn(async ({ personaId }) => {
      if (personaId === "methodology_critic") return "should-not-run"
      if (personaId === "innovation_scout") return "R2 fresh"
      return "## Summary\nok"
    })

    const checkpoints: unknown[] = []
    await executePeerReviewGroup({
      groupNodes: nodes,
      userInput: "Abstract: resume test",
      deps: { activeProvider: { providerId: "deepseek_openai_compat", model: "deepseek-chat" } },
      hooks: { onNodeLog: () => {}, onNodePatch: () => {} },
      checkpoint: {
        version: 1,
        subject: "Abstract: resume test",
        methodologyReview: "R1 from DB",
        completedStages: ["r1"],
      },
      onCheckpoint: (cp) => {
        checkpoints.push(cp)
      },
      generateReview,
      generateDebate: async () => "debate ok",
    })

    expect(generateReview).not.toHaveBeenCalledWith(
      expect.objectContaining({ personaId: "methodology_critic" })
    )
    expect(generateReview).toHaveBeenCalledWith(expect.objectContaining({ personaId: "innovation_scout" }))
    expect(checkpoints.some((c) => (c as { markComplete?: string }).markComplete === "r2")).toBe(true)
  })
})

describe("executePeerReviewGroup partial failure", () => {
  it("persists the reviewer that already finished when the sibling reviewer fails", async () => {
    const nodes = buildPeerReviewWorkflowNodes()
    const checkpoints: Array<{ markComplete?: string; methodologyReview?: string }> = []

    const generateReview = vi.fn(async ({ personaId }: { personaId: string }) => {
      if (personaId === "methodology_critic") return "R1 finished critique"
      if (personaId === "innovation_scout") throw new Error("RateLimitExceeded")
      return "## Summary\nok"
    })

    await expect(
      executePeerReviewGroup({
        groupNodes: nodes,
        userInput: "Abstract: partial failure",
        deps: { activeProvider: { providerId: "deepseek_openai_compat", model: "deepseek-chat" } },
        hooks: { onNodeLog: () => {}, onNodePatch: () => {} },
        onCheckpoint: (cp) => {
          checkpoints.push(cp as { markComplete?: string; methodologyReview?: string })
        },
        generateReview,
        generateDebate: async () => "debate ok",
      })
    ).rejects.toThrow(/RateLimitExceeded/)

    // R1 的 token 已经花掉了；如果不落盘，恢复时必然重跑一次 LLM。
    const r1Checkpoint = checkpoints.find((c) => c.markComplete === "r1")
    expect(r1Checkpoint).toBeDefined()
    expect(r1Checkpoint?.methodologyReview).toBe("R1 finished critique")
  })

  it("still surfaces the first failure when both reviewers fail", async () => {
    const nodes = buildPeerReviewWorkflowNodes()
    const generateReview = vi.fn(async ({ personaId }: { personaId: string }) => {
      if (personaId === "methodology_critic") throw new Error("R1 boom")
      if (personaId === "innovation_scout") throw new Error("R2 boom")
      return "## Summary\nok"
    })

    await expect(
      executePeerReviewGroup({
        groupNodes: nodes,
        userInput: "Abstract: both fail",
        deps: { activeProvider: { providerId: "deepseek_openai_compat", model: "deepseek-chat" } },
        hooks: { onNodeLog: () => {}, onNodePatch: () => {} },
        onCheckpoint: () => {},
        generateReview,
        generateDebate: async () => "debate ok",
      })
    ).rejects.toThrow(/R1 boom|R2 boom/)
  })
})

describe("executePeerReviewGroup stream isolation", () => {
  it("emits onProgress with distinct streamId for parallel reviewers", async () => {
    const nodes = buildPeerReviewWorkflowNodes()
    const progress: NodeProgressPayload[] = []

    await executePeerReviewGroup({
      groupNodes: nodes,
      userInput: "Abstract: stream test",
      deps: { activeProvider: { providerId: "deepseek_openai_compat", model: "deepseek-chat" } },
      hooks: {
        onNodeLog: () => {},
        onNodePatch: () => {},
        onProgress: (p) => progress.push(p),
      },
      generateReviewStream: async ({ personaId, onProgress }) => {
        const chunks = personaId === "methodology_critic" ? ["M1", " M2"] : ["I1", " I2"]
        let acc = ""
        for (const ch of chunks) {
          acc += ch
          onProgress?.({ streamId: personaId, text: acc, delta: ch })
        }
        return acc.trim()
      },
      generateReview: async ({ personaId }) => (personaId === "area_chair" ? "## Summary\nok" : "fallback"),
      generateDebate: async () => "debate",
    })

    const r1Deltas = progress.filter((p) => p.streamId === "methodology_critic" && p.kind === "stream_delta")
    const r2Deltas = progress.filter((p) => p.streamId === "innovation_scout" && p.kind === "stream_delta")
    expect(r1Deltas.length).toBeGreaterThan(0)
    expect(r2Deltas.length).toBeGreaterThan(0)
    expect(r1Deltas.every((p) => !String(p.text).includes("I1"))).toBe(true)
    expect(r2Deltas.every((p) => !String(p.text).includes("M1"))).toBe(true)
  })
})
