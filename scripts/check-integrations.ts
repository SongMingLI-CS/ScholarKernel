import { checkIntegrations, integrations, type Integration } from "../src/lib/integration-preflight"

const args = process.argv.slice(2)
const selected = args[0] === "--all" ? integrations : args[0]?.startsWith("--require=")
  ? args[0].slice("--require=".length).split(",") : []
const valid = (name: string): name is Integration => integrations.some(service => service === name)
if (args.length > 1 || (args.length && !selected.length) || !selected.every(valid)) {
  // Never echo unrecognized arguments; they might contain a secret pasted by mistake.
  console.error("Usage: tsx scripts/check-integrations.ts [--all | --require=" + integrations.join(",") + "]")
  process.exitCode = 2
} else {
  const result = checkIntegrations(process.env, selected)
  console.log(JSON.stringify(result, null, 2))
  if (!result.ok) process.exitCode = 1
}
