import { expect, it } from "vitest"
import { checkAcceptedTerms, reservationFor, reservationHeader, reservationText } from "../billing/reservation"

const provider = { providerId: "openai" as const, model: "gpt-4o-mini" }

it("separates the per-call limit from the workflow hold and binds confirmation to the quote", () => {
  const quote = reservationFor("hello", provider, { inference: { maxTokens: 1 } }, 1)
  expect(quote).toMatchObject({ maxOutputTokens: 1, heldMicroUsd: "34584", attempt: 1, hardCap: false })
  expect(reservationText(quote, "zh")).toContain("0.034584")
  expect(reservationText(quote, "zh")).toContain("负")
  for (const change of [{ attempt: 2 }, { heldMicroUsd: "0" }, { maxOutputTokens: 3 }, { priceVersion: "later" }, { model: "gpt-4o" }]) {
    expect(reservationHeader({ ...quote, ...change })).not.toBe(reservationHeader(quote))
  }
  expect(JSON.stringify(quote)).not.toContain("hello")
  expect(reservationFor("hello", provider, {}, 1).maxOutputTokens).toBe(1024)
  expect(reservationFor("hello", provider, { chatHistory: [{ role: "user", content: "x".repeat(9000) }] }, 1).heldMicroUsd)
    .not.toBe(quote.heldMicroUsd)
})

it("binds paid workers to the exact attempt and quoted terms, preserving the explicit legacy path", () => {
  const reservation = reservationFor("hello", provider, {}, 2)
  const run = { reservation, meteringVersion: 1 }
  expect(() => checkAcceptedTerms("hello", provider, run, 2, true, true)).not.toThrow()
  expect(() => checkAcceptedTerms("hello", provider, {}, 2, true, false)).not.toThrow()
  expect(() => checkAcceptedTerms("hello", provider, { meteringVersion: 1 }, 2, false, false)).not.toThrow()
  for (const change of [{ attempt: 1 }, { heldMicroUsd: "1" }, { priceVersion: "old" }, { maxOutputTokens: 1 },
    { hardCap: true }, { model: "gpt-4o" }, { providerId: "google" as const }]) {
    const saved = { ...run, reservation: { ...reservation, ...change } }
    expect(() => checkAcceptedTerms("hello", provider, saved, 2, true, true)).toThrow("BillingTermsChanged")
  }
  for (const saved of [{ meteringVersion: 1 }, { ...run, meteringVersion: 2 }, { reservation }]) {
    expect(() => checkAcceptedTerms("hello", provider, saved, 2, true, true)).toThrow("BillingTermsChanged")
  }
})
