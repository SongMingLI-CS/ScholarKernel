import { checkRelease, stages, type Stage } from "./gates"
import { currentPlan, readEvidence } from "./io"

const [stage, directory, ...rest] = process.argv.slice(2)
if (!stages.includes(stage as Stage) || !directory || rest.length) {
  console.error("Usage: npm run release:check -- candidate|canary|promote EVIDENCE_DIRECTORY")
  process.exitCode = 2
} else {
  try {
    const decision = checkRelease(currentPlan(), stage as Stage, name => readEvidence(directory, name))
    console.log(JSON.stringify(decision, null, 2))
    if (decision.decision === "blocked") process.exitCode = 1
  } catch {
    console.error("Cannot verify the current checkout. Run npm run ops:release in a clean Git worktree.")
    process.exitCode = 2
  }
}
