export function executionCapabilities(localOnly: boolean) {
  return {
    model: localOnly ? "loopback" : "application",
    persistence: localOnly ? "memory" : "server",
    externalSearch: !localOnly, projectRetrieval: !localOnly, tools: !localOnly,
  } as const
}

export function isLoopbackModel(baseUrl: string | undefined) {
  try {
    const url = new URL(baseUrl || "http://localhost:11434")
    return ["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !url.username && !url.password && !url.search && !url.hash && url.pathname === "/"
  } catch { return false }
}

export function localTextIssue(input: string, baseUrl?: string, limit?: number) {
  if (!isLoopbackModel(baseUrl)) return "endpoint"
  if (limit && input.length > limit) return "context"
  if (/(?:联网|上网|外部|在线|全球|项目库|文献库|论文库|多[人位]评审|同行评审|交叉评审|查找论文|搜[索寻]论文|检索文献|检索论文|peer[- ]review|search (?:for )?(?:papers|online|the web)|project library)/i.test(input)) return "tools"
  return null
}
