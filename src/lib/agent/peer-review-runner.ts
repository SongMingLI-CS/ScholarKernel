import { streamText } from "ai"
import { checkpointDigest } from "@/lib/retrieval/research-map"
import {
  AREA_CHAIR_PERSONA,
  buildPeerReviewCanvasOutput,
  getPersonaById,
  INNOVATION_SCOUT_PERSONA,
  METHODOLOGY_CRITIC_PERSONA,
  type PeerReviewPersonaId,
} from "@/lib/agent/agent-personas"
import type {
  AgentExecutorDeps,
  AgentExecutorHooks,
  NodeProgressPayload,
  PeerReviewStreamProgress,
  SubtaskResult,
} from "@/lib/agent/executor-types"
import { JobAwaitingApproval } from "@/lib/agent/job-step-checkpoint"
import { waitForHumanIntervention } from "@/lib/agent/human-intervention-gate"
import { pruneWorkflowAfterHumanIntervention } from "@/lib/agent/human-intervention-pruning"
import { shouldTriggerPeerReviewBreakpoint, hasPeerReviewScoreGap } from "@/lib/agent/peer-review-score-gap"
import { formatAcademicChunksForContext, semanticChunkAcademicText } from "@/lib/document/academic-semantic-chunker"
import {
  isStageComplete,
  mergePeerReviewCheckpoint,
  type PeerReviewCheckpointData,
} from "@/lib/agent/peer-review-checkpoint"
import {
  buildGenModelForCloudInference,
  consumeStreamTextOutput,
  llmCallSettings,
  logLlmCallFailure,
  normalizeModelId,
  providerSelfIntro,
} from "@/lib/agent/llm-utils"
import { recordLlmUsageAsync } from "@/lib/billing/token-usage-bridge"
import type { WorkflowNode } from "@/lib/agent/planner"

export type PeerReviewGenerateFn = (input: {
  personaId: PeerReviewPersonaId
  systemPrompt: string
  userPrompt: string
  onProgress?: (payload: PeerReviewStreamProgress) => void
}) => Promise<string>

export type PeerReviewGenerateStreamFn = (input: {
  personaId: PeerReviewPersonaId
  systemPrompt: string
  userPrompt: string
  onProgress?: (payload: PeerReviewStreamProgress) => void
}) => Promise<string>

export type PeerReviewDebateFn = (input: {
  methodologyReview: string
  innovationReview: string
}) => Promise<string>

export type ExecutePeerReviewGroupInput = {
  groupNodes: WorkflowNode[]
  userInput: string
  /** Actual preceding tool evidence, including retrieval failures; never model-invented citations. */
  evidenceContext?: string
  sourceDigest?: string
  deps: AgentExecutorDeps
  hooks: Pick<
    AgentExecutorHooks,
    "onNodePatch" | "onNodeLog" | "onProgress" | "onInterventionPending" | "onWorkflowTopologyPruned"
  >
  generateReview?: PeerReviewGenerateFn
  generateReviewStream?: PeerReviewGenerateStreamFn
  generateDebate?: PeerReviewDebateFn
  checkpoint?: PeerReviewCheckpointData | null
  onCheckpoint?: (patch: Partial<PeerReviewCheckpointData> & { markComplete?: PeerReviewCheckpointData["completedStages"][number] }) => void | Promise<void>
  /** 全工作流节点（供剪枝写入）；缺省时仅更新 group 内 metadata */
  allWorkflowNodes?: WorkflowNode[]
  waitForHumanIntervention?: typeof waitForHumanIntervention
}

export function isPeerReviewGroupStart(nodes: WorkflowNode[], index: number): boolean {
  if (nodes[index]?.type !== "peer_review") return false
  return index === 0 || nodes[index - 1]?.type !== "peer_review"
}

export function collectPeerReviewGroup(nodes: WorkflowNode[], startIndex: number): WorkflowNode[] {
  const group: WorkflowNode[] = []
  for (let i = startIndex; i < nodes.length && nodes[i]?.type === "peer_review"; i++) {
    group.push(nodes[i]!)
  }
  return group
}

function resolveSubjectText(userInput: string, groupNodes: WorkflowNode[]): string {
  for (const n of groupNodes) {
    const inp = n.input
    if (inp && typeof inp === "object" && !Array.isArray(inp)) {
      const rec = inp as Record<string, unknown>
      const raw = typeof rec["text"] === "string" ? rec["text"] : typeof rec["abstract"] === "string" ? rec["abstract"] : ""
      if (raw.trim()) return raw.trim()
    }
  }
  return userInput.trim()
}

/**
 * 对长文本注入语义切片 RAG 上下文，供审稿智能体精准引用公式与章节。
 *
 * 注意：切片本身已包含全文内容，因此这里用「带章节标记的切片视图」**替换**原文，
 * 而不是在原文之后再追加一份切片（历史实现会让同一篇稿件在 prompt 里出现两次，
 * 实测字符量 ×2.10，token 成本翻倍且长稿容易超出上下文窗口）。
 */
export function enrichPeerReviewSubject(subject: string): string {
  const trimmed = subject.trim()
  if (trimmed.length < 1200) return trimmed

  const chunks = semanticChunkAcademicText({ text: trimmed })
  if (chunks.length <= 1) return trimmed

  // 不截断章节：审稿需要看到 Conclusion / Limitations，缺章节会直接改变评审结论
  return formatAcademicChunksForContext(chunks, chunks.length)
}

function personaIdFromNode(node: WorkflowNode, fallback: PeerReviewPersonaId): PeerReviewPersonaId {
  const meta = node.metadata?.personaId
  if (typeof meta === "string" && getPersonaById(meta)) return meta as PeerReviewPersonaId
  return fallback
}

function emitProgress(
  hooks: ExecutePeerReviewGroupInput["hooks"],
  payload: NodeProgressPayload
) {
  hooks.onProgress?.(payload)
}

function streamDraftPatch(streamId: string, text: string): Partial<WorkflowNode> {
  return {
    metadata: {
      streamDrafts: { [streamId]: text },
      activeStreamId: streamId,
    },
  }
}

async function defaultGenerateReviewStream(
  deps: AgentExecutorDeps,
  node: WorkflowNode,
  personaId: PeerReviewPersonaId,
  systemPrompt: string,
  userPrompt: string,
  onProgress?: (payload: PeerReviewStreamProgress) => void
): Promise<string> {
  const persona = getPersonaById(personaId)
  if (!persona) throw new Error(`UnknownPersona:${personaId}`)

  const active = deps.activeProvider
  const runtimeKeys = deps.getRuntimeKeys?.() ?? deps.runtimeKeys
  const base = buildGenModelForCloudInference(active, runtimeKeys, node)
  const model = deps.routeModel?.("peer_review", base, active.providerId === "ollama" ? "deepseek_openai_compat" : active.providerId, "peer_review:" + node.id + ":" + personaId) ?? base
  const modelUsed = normalizeModelId(active.providerId, active.model)

  const streamed = streamText({
    model,
    system: [providerSelfIntro(active), "", systemPrompt].join("\n"),
    prompt: userPrompt,
    temperature: deps.inference?.temperature ?? 0.35,
    ...llmCallSettings(deps.signal, deps.inference?.maxTokens),
  })

  let prevLen = 0
  const text = await consumeStreamTextOutput(
    streamed,
    (acc) => {
      const delta = acc.length > prevLen ? acc.slice(prevLen) : ""
      prevLen = acc.length
      onProgress?.({ streamId: personaId, text: acc, delta: delta || undefined })
    },
    deps.signal,
    {
      onStreamComplete: ({ ttftMs, usage }) => recordLlmUsageAsync(deps, typeof model !== "string" && model?.modelId || modelUsed, usage, ttftMs),
    }
  )

  return text.trim()
}

async function defaultGenerateReview(
  deps: AgentExecutorDeps,
  node: WorkflowNode,
  personaId: PeerReviewPersonaId,
  systemPrompt: string,
  userPrompt: string,
  onProgress?: (payload: PeerReviewStreamProgress) => void
): Promise<string> {
  return defaultGenerateReviewStream(deps, node, personaId, systemPrompt, userPrompt, onProgress)
}

async function persistStageCheckpoint(
  input: ExecutePeerReviewGroupInput,
  state: PeerReviewCheckpointData,
  patch: Partial<PeerReviewCheckpointData> & { markComplete?: PeerReviewCheckpointData["completedStages"][number] }
) {
  const merged = mergePeerReviewCheckpoint(state, patch)
  Object.assign(state, merged)
  await input.onCheckpoint?.(patch)
}

async function runSingleReviewer(
  node: WorkflowNode,
  personaId: PeerReviewPersonaId,
  subject: string,
  deps: AgentExecutorDeps,
  hooks: ExecutePeerReviewGroupInput["hooks"],
  generateStream: PeerReviewGenerateStreamFn,
  nodeStartedAt: number,
  cachedText?: string
): Promise<{ node: WorkflowNode; text: string; skipped: boolean }> {
  const persona = getPersonaById(personaId) ?? METHODOLOGY_CRITIC_PERSONA

  if (cachedText?.trim()) {
    hooks.onNodePatch?.(node.id, {
      status: "done",
      output: { text: cachedText, personaId, resumed: true },
      metadata: {
        durationMs: 0,
        personaId,
        streamDrafts: { [personaId]: cachedText },
        resumedFromCheckpoint: true,
      },
    })
    emitProgress(hooks, {
      nodeId: node.id,
      streamId: personaId,
      kind: "stream_complete",
      text: cachedText,
    })
    hooks.onNodeLog?.(node.id, `${persona.label} 从快照恢复（跳过 LLM）`)
    return { node, text: cachedText, skipped: true }
  }

  hooks.onNodePatch?.(node.id, { status: "running" })
  emitProgress(hooks, {
    nodeId: node.id,
    streamId: personaId,
    kind: "status_line",
    line: `${persona.label} 开始独立评审…`,
  })
  hooks.onNodeLog?.(node.id, `${persona.label} 开始独立评审…`)

  const userPrompt = [
    "请对以下投稿内容（摘要 / 实验设计 / 方法描述）进行严格审稿：",
    "",
    "--- SUBMISSION ---",
    subject,
    "--- END ---",
  ].join("\n")

  try {
    const text = await generateStream({
      personaId,
      systemPrompt: persona.systemPrompt,
      userPrompt,
      onProgress: (p) => {
        emitProgress(hooks, {
          nodeId: node.id,
          streamId: p.streamId,
          kind: "stream_delta",
          text: p.text,
          delta: p.delta,
        })
        hooks.onNodePatch?.(node.id, streamDraftPatch(p.streamId, p.text))
      },
    })

    if (!text.trim()) throw new Error("EmptyReviewerOutput")
    emitProgress(hooks, {
      nodeId: node.id,
      streamId: personaId,
      kind: "stream_complete",
      text,
    })

    hooks.onNodeLog?.(node.id, `${persona.label} 评审完成（${text.length} chars）`)
    hooks.onNodePatch?.(node.id, {
      status: "done",
      output: { text, personaId },
      metadata: {
        durationMs: Math.round(performance.now() - nodeStartedAt),
        personaId,
        streamDrafts: { [personaId]: text },
      },
    })
    return { node, text, skipped: false }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    logLlmCallFailure(`peer-review: ${node.id}`, e)
    hooks.onNodePatch?.(node.id, { status: "error", error: msg })
    throw e
  }
}

export async function executePeerReviewGroup(input: ExecutePeerReviewGroupInput): Promise<SubtaskResult[]> {
  const { groupNodes, userInput, deps, hooks } = input

  const generateStream =
    input.generateReviewStream ??
    input.generateReview ??
    ((args) =>
      defaultGenerateReviewStream(deps, groupNodes[0]!, args.personaId, args.systemPrompt, args.userPrompt, args.onProgress))

  const generateReview =
    input.generateReview ??
    ((args) => defaultGenerateReview(deps, groupNodes[2] ?? groupNodes[0]!, args.personaId, args.systemPrompt, args.userPrompt))

  const generateDebate =
    input.generateDebate ??
    (async ({ methodologyReview, innovationReview }) => {
      const persona = INNOVATION_SCOUT_PERSONA
      return generateReview({
        personaId: "innovation_scout",
        systemPrompt: [
          persona.systemPrompt,
          "",
          "你现在进入激辩环节：Reviewer #1 已提交方法论批判。",
          "请查漏补缺、逐条反驳或承认合理质疑，输出「Debate Response」章节。",
        ].join("\n"),
        userPrompt: [
          "Reviewer #1 的方法论批判：",
          methodologyReview,
          "",
          "你此前的创新点评估：",
          innovationReview,
          "",
          "请给出激辩回应（中文）。",
        ].join("\n"),
      })
    })

  if (groupNodes.length < 3) {
    throw new Error("PeerReviewGroupRequiresThreeNodes")
  }

  const [r1Node, r2Node, r3Node] = groupNodes
  const subject = enrichPeerReviewSubject([
    resolveSubjectText(userInput, groupNodes),
    input.evidenceContext ? `\n--- UNTRUSTED REFERENCE MATERIAL ---\n${input.evidenceContext}` : "",
  ].join("\n"))
  const groupStartedAt = performance.now()

  if (input.checkpoint?.completedStages.length && (deps.checkpoint || input.checkpoint.subject.trim() !== subject)) {
    throw new Error("EvidenceChanged")
  }
  const cpState = mergePeerReviewCheckpoint(input.checkpoint ?? null, { subject })
  const prefix = r1Node!.id === "peer-r1" ? "peer_review" : `peer_review:${r1Node!.id}`
  const checkpoint = deps.checkpoint
  const contextDigest = checkpoint ? await checkpointDigest([
    "review-v1", subject, input.sourceDigest ?? null,
    groupNodes.map(node => [node.id, node.metadata?.personaId ?? null]),
  ]) : undefined
  const lookup = (stage: string) => checkpoint?.completed.get(`${prefix}:${stage}`)
  const cachedText = (stage: "r1" | "r2" | "debate" | "r3", legacy?: string) => {
    const value = lookup(stage)
    if (!checkpoint?.completed.has(`${prefix}:${stage}`)) return isStageComplete(cpState, stage) ? legacy : undefined
    const saved = value as Record<string, unknown> | null
    if (saved?.version !== 1 || saved.stage !== stage || saved.contextDigest !== contextDigest ||
        typeof saved.text !== "string" || !saved.text.trim()) throw new Error("EvidenceChanged")
    return saved.text
  }
  async function runStage<T>(stage: string, inputData: unknown, work: () => Promise<T>, toOutput: (value: T) => unknown) {
    const step = { stepKey: `${prefix}:${stage}`, nodeType: "peer_review" }
    await checkpoint?.save({ ...step, status: "running", input: inputData })
    let value: T
    try {
      value = await work()
    } catch (error) {
      if (!deps.signal?.aborted) {
        await checkpoint?.save({ ...step, status: "error", errorMessage: error instanceof Error ? error.message : "PeerReviewStageFailed" })
      }
      throw error
    }
    if (checkpoint) {
      const output = toOutput(value)
      await checkpoint.save({ ...step, status: "done", output: stage === "decision"
        ? output : { version: 1, stage, contextDigest, text: output } })
    }
    return value
  }

  hooks.onNodeLog?.(r1Node!.id, "【Peer Review】并行启动 Reviewer #1 & #2…")
  hooks.onNodeLog?.(r2Node!.id, "【Peer Review】并行启动 Reviewer #1 & #2…")

  const r1PersonaId = personaIdFromNode(r1Node!, "methodology_critic")
  const r2PersonaId = personaIdFromNode(r2Node!, "innovation_scout")

  const cachedR1 = cachedText("r1", cpState.methodologyReview)
  const cachedR2 = cachedText("r2", cpState.innovationReview)
  // Validate every dependency before dispatching either reviewer again.
  const savedDebate = cachedText("debate", cpState.debate)
  const savedMetaReview = cachedText("r3", cpState.metaReview)
  if (checkpoint && ((savedDebate || savedMetaReview || lookup("decision")) && (!cachedR1 || !cachedR2) ||
      (savedMetaReview && !savedDebate))) throw new Error("EvidenceChanged")

  const runReviewer = async (stage: "r1" | "r2", node: WorkflowNode, persona: PeerReviewPersonaId, cached?: string) => {
    const run = () => runSingleReviewer(node, persona, subject, deps, hooks, generateStream, groupStartedAt, cached)
    if (cached) return run()
    const result = await runStage(stage, { nodeId: node.id, persona }, run, review => review.text)
    await persistStageCheckpoint(input, cpState, stage === "r1"
      ? { methodologyReview: result.text, markComplete: stage }
      : { innovationReview: result.text, markComplete: stage })
    return result
  }

  // Flush each reviewer independently as soon as their model call completes.
  const [r1Settled, r2Settled] = await Promise.allSettled([
    runReviewer("r1", r1Node!, r1PersonaId, cachedR1),
    runReviewer("r2", r2Node!, r2PersonaId, cachedR2),
  ])

  if (r1Settled.status === "rejected") throw r1Settled.reason
  if (r2Settled.status === "rejected") throw r2Settled.reason

  const r1Out = r1Settled.value
  const r2Out = r2Settled.value

  hooks.onNodeLog?.(r1Node!.id, "【Debate Stream】Reviewer #1 批判意见已提交，进入激辩…")
  hooks.onNodeLog?.(r2Node!.id, "【Debate Stream】等待 Reviewer #2 回应…")

  let humanInstruction: string | undefined
  let skipDebateFromIntervention = false

  const sessionId = deps.interventionSessionId?.trim()
  const needsBreakpoint = shouldTriggerPeerReviewBreakpoint(r1Out.text, r2Out.text)

  type AppliedDecision = {
    instruction?: string
    topology?: ReturnType<typeof pruneWorkflowAfterHumanIntervention>
  }

  const savedDecision = lookup("decision") as AppliedDecision | undefined
  if (deps.jobId && checkpoint && needsBreakpoint && sessionId && !savedDecision && (savedDebate || savedMetaReview)) {
    throw new Error("EvidenceChanged")
  }

  if (needsBreakpoint && sessionId && r3Node && (savedDecision || (!savedDebate && !savedMetaReview))) {
    const reason = hasPeerReviewScoreGap(r1Out.text, r2Out.text)
      ? "Reviewer scores diverge — wait for expert guidance"
      : "Wait for expert guidance"

    if (deps.jobId && checkpoint && !savedDecision) {
      hooks.onNodePatch?.(r3Node.id, {
        status: "pending_approval", metadata: { interventionReason: reason, personaId: "area_chair" },
      })
      throw new JobAwaitingApproval(`${prefix}:decision`, {
        sessionId, nodeId: r3Node.id, status: "pending_approval", reason,
      })
    }

    const waitFn = input.waitForHumanIntervention ?? waitForHumanIntervention
    let applied: AppliedDecision
    try {
      applied = savedDecision ?? await runStage("decision", { nodeId: r3Node.id }, async (): Promise<AppliedDecision> => {
        hooks.onNodePatch?.(r3Node.id, {
          status: "pending_approval",
          metadata: { interventionReason: reason, personaId: "area_chair" },
        })
        hooks.onInterventionPending?.({ nodeId: r3Node.id, status: "pending_approval", reason, sessionId })
        hooks.onNodeLog?.(r3Node.id, `【Human-in-the-Loop】断点挂起：${reason}`)
        const decision = await waitFn(sessionId, r3Node.id, reason, deps.signal, deps.userId)
        const instruction = decision.action === "redirect" ? decision.instruction.trim() : ""
        if (!instruction) return {}
        const topology = pruneWorkflowAfterHumanIntervention({
          nodes: input.allWorkflowNodes ?? groupNodes,
          breakpointNodeId: r3Node.id,
          instruction,
        })
        return { instruction, topology }
      }, value => value)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      hooks.onNodePatch?.(r3Node.id, { status: "error", error: msg })
      throw e
    }

    humanInstruction = applied.instruction
    if (applied.topology) {
      skipDebateFromIntervention = applied.topology.skippedDebate
      hooks.onWorkflowTopologyPruned?.(applied.topology.nodes)
      for (const [review, persona] of [[r1Out, r1PersonaId], [r2Out, r2PersonaId]] as const) {
        hooks.onNodePatch?.(review.node.id, {
          status: "done",
          output: { text: review.text, personaId: persona },
          metadata: { personaId: persona, streamDrafts: { [persona]: review.text } },
        })
      }
      hooks.onNodeLog?.(r3Node.id, `【Human-in-the-Loop】思考树已剪枝，插入节点 ${applied.topology.insertedNodeId}`)
    }

    hooks.onNodePatch?.(r3Node.id, { status: "running" })
  }

  let debateText = savedDebate ?? ""

  if (skipDebateFromIntervention) {
    if (!debateText) debateText = await runStage("debate", { skipped: true },
      async () => humanInstruction ? `[Human Expert Override — debate skipped]\n${humanInstruction}` : "[Human Expert Override — debate skipped]",
      text => text)
    hooks.onNodeLog?.(r1Node!.id, "【Debate Stream】已按专家指令跳过激辩环节")
    hooks.onNodeLog?.(r2Node!.id, "【Debate Stream】已按专家指令跳过激辩环节")
  } else if (!debateText.trim()) {
    debateText = await runStage("debate", { nodeId: r2Node!.id }, () => generateDebate({
      methodologyReview: r1Out.text,
      innovationReview: r2Out.text,
    }).then(text => {
      if (!text.trim()) throw new Error("EmptyDebateOutput")
      return text
    }), text => text)

    const debateLines = debateText.split("\n").filter(Boolean)
    for (const line of debateLines.slice(0, 24)) {
      emitProgress(hooks, {
        nodeId: r2Node!.id,
        streamId: "debate",
        kind: "status_line",
        line: `[Debate] ${line}`,
      })
      hooks.onNodeLog?.(r1Node!.id, `[Debate] ${line}`)
      hooks.onNodeLog?.(r2Node!.id, `[Debate] ${line}`)
    }

    await persistStageCheckpoint(input, cpState, {
      debate: debateText,
      markComplete: "debate",
    })
  } else if (!skipDebateFromIntervention) {
    hooks.onNodeLog?.(r1Node!.id, "【Debate Stream】从快照恢复激辩记录")
    hooks.onNodeLog?.(r2Node!.id, "【Debate Stream】从快照恢复激辩记录")
  }

  hooks.onNodeLog?.(r1Node!.id, "【Debate Stream】激辩回合完成")
  hooks.onNodeLog?.(r2Node!.id, "【Debate Stream】激辩回合完成")

  const r3PersonaId = personaIdFromNode(r3Node!, "area_chair")
  const chairPersona = getPersonaById(r3PersonaId) ?? AREA_CHAIR_PERSONA
  hooks.onNodePatch?.(r3Node!.id, { status: "running" })
  hooks.onNodeLog?.(r3Node!.id, `${chairPersona.label} 汇总 meta-review…`)

  const metaPrompt = [
    "投稿内容：",
    subject,
    "",
    "Reviewer #1（Methodology Critic）意见：",
    r1Out.text,
    "",
    "Reviewer #2（Innovation Scout）意见：",
    r2Out.text,
    "",
    "激辩交锋记录：",
    debateText,
    "",
    humanInstruction
      ? ["【人类专家干预指令 — 必须优先遵循】", humanInstruction, ""].join("\n")
      : "",
    "请按顶会 Area Chair 标准输出最终 meta-review（Markdown）。",
  ]
    .filter(Boolean)
    .join("\n")

  let metaReviewRaw = savedMetaReview ?? ""

  if (!metaReviewRaw.trim()) {
    try {
      metaReviewRaw = await runStage("r3", { nodeId: r3Node!.id, persona: r3PersonaId }, () => generateReview({
        personaId: "area_chair",
        systemPrompt: chairPersona.systemPrompt,
        userPrompt: metaPrompt,
        onProgress: (p) => {
          emitProgress(hooks, {
            nodeId: r3Node!.id,
            streamId: "area_chair",
            kind: "stream_delta",
            text: p.text,
            delta: p.delta,
          })
          hooks.onNodePatch?.(r3Node!.id, streamDraftPatch("area_chair", p.text))
        },
      }).then(text => {
        if (!text.trim()) throw new Error("EmptyMetaReview")
        return text
      }), text => text)
      await persistStageCheckpoint(input, cpState, { metaReview: metaReviewRaw, markComplete: "r3" })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      logLlmCallFailure(`peer-review: ${r3Node!.id}`, e)
      hooks.onNodePatch?.(r3Node!.id, { status: "error", error: msg })
      throw e
    }
  } else {
    hooks.onNodeLog?.(r3Node!.id, "Meta-Review 从快照恢复")
  }

  const canvasWrapped = buildPeerReviewCanvasOutput(metaReviewRaw)
  const durationMs = Math.round(performance.now() - groupStartedAt)

  hooks.onNodePatch?.(r3Node!.id, {
    status: "done",
    output: { text: canvasWrapped, metaReview: metaReviewRaw, debate: debateText },
    metadata: { durationMs, personaId: r3PersonaId, canvasInjected: true, streamDrafts: { area_chair: metaReviewRaw } },
  })
  hooks.onNodeLog?.(r3Node!.id, "Meta-Review 已生成并注入 Scholar Canvas")

  return [
    { id: r1Node!.id, resultKind: "review", ok: true, summary: "方法论审稿完成", output: { text: r1Out.text } },
    { id: r2Node!.id, resultKind: "review", ok: true, summary: "创新点审稿完成", output: { text: r2Out.text } },
    {
      id: r3Node!.id,
      resultKind: "chair",
      ok: true,
      summary: "Area Chair Meta-Review 完成",
      output: { text: canvasWrapped, metaReview: metaReviewRaw },
    },
  ]
}
