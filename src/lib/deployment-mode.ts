export function isHostedMode() {
  return process.env.SCHOLAR_HOSTED_MODE === "1"
}
