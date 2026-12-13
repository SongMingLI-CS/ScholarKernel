import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("limits collaboration tickets to the document and explicitly invited editors", async () => {
  const { prisma } = await import("../prisma")
  const { canEditDocument } = await import("../collaboration/access")
  const [a, b] = [randomUUID(), randomUUID()]
  await prisma.user.createMany({ data: [{ id: a }, { id: b }] })
  try {
    const conversation = await prisma.conversation.create({ data: { userId: a } })
    const doc = await prisma.document.create({ data: { conversationId: conversation.id } })
    expect(await canEditDocument(a, doc.id)).toBe(true)
    expect(await canEditDocument(b, doc.id)).toBe(false)
    await prisma.documentEditor.create({ data: { userId: b, documentId: doc.id } })
    expect(await canEditDocument(b, doc.id)).toBe(true)
    expect(await canEditDocument(b, conversation.id)).toBe(false)
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: [a, b] } } })
  }
})
