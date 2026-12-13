import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstatSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { planSchema } from "./gates"

export function currentPlan() {
  const text = execFileSync(process.execPath, ["scripts/ops/release.mjs"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000,
  })
  return planSchema.parse(JSON.parse(text))
}

export function readEvidence(directory: string, file: string) {
  const path = join(directory, file)
  try {
    const info = lstatSync(path)
    if (!info.isFile() || info.size > 64 * 1024) return { value: null, sha256: "" }
    const bytes = readFileSync(path)
    return { value: JSON.parse(bytes.toString("utf8")) as unknown,
      sha256: "sha256:" + createHash("sha256").update(bytes).digest("hex") }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return { value: null, sha256: "" }
  }
}
