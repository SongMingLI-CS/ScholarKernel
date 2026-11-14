import { assertEncryptionSecretForProduction } from "@/lib/crypto-server"
import { ensureLogsDir } from "@/lib/logs.node"
import { assertAuthPasswordForProduction } from "@/lib/session-auth"

export function register() {
  assertEncryptionSecretForProduction()
  assertAuthPasswordForProduction()
  ensureLogsDir()
}

