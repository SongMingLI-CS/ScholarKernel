export function retryAfterMs(headers: Headers, now = Date.now()) {
  const raw = headers.get("retry-after")?.trim()
  if (!raw) return undefined
  if (/^\d+$/.test(raw)) return Math.min(Number.MAX_SAFE_INTEGER - now, Number(raw) * 1000)
  if (!/[A-Za-z]{3}/.test(raw)) return undefined
  const stamp = Date.parse(raw)
  const server = Date.parse(headers.get("date") ?? "")
  return Number.isFinite(stamp) ? Math.max(0, stamp - (Number.isFinite(server) ? server : now)) : undefined
}
