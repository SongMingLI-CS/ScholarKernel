#!/usr/bin/env bash
# No user .env, external host, persistent project name or published DB/Redis ports.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
if [[ "$#" -gt 1 || ( "$#" == 1 && "$1" != --config-only ) ]]; then
  echo 'Usage: npm run ops:rehearse [-- --config-only]' >&2
  exit 2
fi
report=${SK_REHEARSAL_REPORT:-}
if [[ -n "$report" && ( -e "$report" || -L "$report" || "$report" != /* || "${1:-}" == "--config-only" ) ]]; then
  echo 'SK_REHEARSAL_REPORT requires the full drill and an unused absolute output path.' >&2
  exit 2
fi
tmp=$(mktemp -d)
project=skdrill$(openssl rand -hex 10)
fixture="$tmp/fixture.env"
base=(env -i HOME="$HOME" PATH="$PATH" DOCKER_HOST=unix:///var/run/docker.sock SK_ENV_FILE="$fixture")
if command -v docker >/dev/null && "${base[@]}" docker compose version >/dev/null 2>&1; then
  compose=(docker compose)
else
  compose=(docker-compose)
fi
dc() { "${base[@]}" "${compose[@]}" -p "$project" -f docker-compose.yml --env-file "$fixture" "$@"; }
engine() { "${base[@]}" docker "$@"; }
started=0
cleanup() {
  local result=$?
  if (( started )); then
    dc down --volumes --remove-orphans --timeout 20 || result=1
  fi
  # This directory contains only the generated disposable fixture and dump.
  rm -f "$fixture" "$tmp/rehearsal.dump" "$tmp/plan.json" "$tmp/images.json"
  rmdir "$tmp"
  exit "$result"
}
trap cleanup EXIT
revision=development
release=development
if [[ "${1:-}" != --config-only ]]; then
  node scripts/ops/release.mjs > "$tmp/plan.json"
  revision=$(node -p 'require(process.argv[1]).revision' "$tmp/plan.json")
  release=$(node -p 'require(process.argv[1]).releaseId' "$tmp/plan.json")
fi
owner=$(openssl rand -hex 24)
web=$(openssl rand -hex 24)
worker=$(openssl rand -hex 24)
cat > "$fixture" <<ENV
SK_RELEASE_REVISION=$revision
SK_RELEASE_ID=$release
POSTGRES_PASSWORD=$owner
MIGRATION_DATABASE_URL=postgresql://scholarkernel:$owner@scholarkernel-db:5432/scholarkernel
DATABASE_URL=postgresql://sk_web:$web@scholarkernel-db:5432/scholarkernel
WORKER_DATABASE_URL=postgresql://sk_worker:$worker@scholarkernel-db:5432/scholarkernel
REDIS_URL=redis://redis:6379
AUTH_SECRET=$(openssl rand -hex 32)
ENCRYPTION_SECRET=$(openssl rand -hex 32)
AUTH_SINGLE_USER=0
SCHOLARLY_SEARCH=0
TRUSTED_PROXY_HOPS=0
SK_WEB_PORT=
ENV
# Do not print resolved Compose output: it contains generated ephemeral secrets.
dc --profile maintenance --profile collaboration config --format json | node scripts/ops/validate-compose.mjs
if [[ "${1:-}" == "--config-only" ]]; then exit 0; fi
engine info >/dev/null
started=1
dc --profile maintenance build migrate worker maintenance scholarkernel-web
# Check the actual build outputs, not just their proposed Dockerfile targets.
engine image inspect "$project-migrate" "$project-worker" "$project-scholarkernel-web" | \
  node scripts/ops/release.mjs --inspect-images > "$tmp/images.json"
dc up --wait --wait-timeout 160 -d scholarkernel-db redis
dc run --no-deps --rm migrate
db() { dc exec -T scholarkernel-db "$@"; }
sql() { db psql -X -v ON_ERROR_STOP=1 -U scholarkernel -d scholarkernel "$@"; }
# Only the ephemeral cluster gets disposable LOGINs. Never grant access to an existing cluster.
sql <<SQL
CREATE ROLE sk_web LOGIN PASSWORD '$web';
CREATE ROLE sk_worker LOGIN PASSWORD '$worker';
CREATE TABLE sk_restore_marker (id text primary key);
INSERT INTO sk_restore_marker VALUES ('$project');
SQL
sql -v app_role=sk_web -v worker_role=sk_worker < scripts/provision-roles.sql
dc --profile maintenance run --no-deps --rm maintenance
# The only database attached here is this fresh isolated fixture.
dc --profile maintenance run --no-deps --rm maintenance node --import tsx scripts/cleanup-retention.ts --apply
dc up --no-deps --wait --wait-timeout 200 -d --scale worker=2 --scale scholarkernel-web=2 worker scholarkernel-web
# Use the immutable Docker image ID, not a re-tagged name, for every active replica.
check_images() {
  local service key expected id
  local -a running
  for service in worker scholarkernel-web; do
    key=${service#scholarkernel-}
    expected=$(node -p 'require(process.argv[1])[process.argv[2]]' "$tmp/images.json" "$key")
    mapfile -t running < <(dc ps -q --status running "$service")
    [[ "${#running[@]}" -eq 2 ]]
    for id in "${running[@]}"; do
      [[ "$(engine inspect --format '{{.Image}}' "$id")" == "$expected" ]]
    done
  done
}
check_images
db pg_dump -U scholarkernel -Fc -d scholarkernel > "$tmp/rehearsal.dump"
db createdb -U scholarkernel sk_restore
db pg_restore -U scholarkernel -d sk_restore --exit-on-error < "$tmp/rehearsal.dump"
# A separate, read-only gate connects to the restored sibling as each actual LOGIN.
# Pass temporary logins only to this disposable one-shot verifier, never to Web/Worker.
dc run --no-deps --rm \
  -e SK_RESTORE_DATABASE=sk_restore -e SK_RESTORE_MARKER="$project" \
  -e MIGRATION_DATABASE_URL="postgresql://scholarkernel:$owner@scholarkernel-db:5432/sk_restore" \
  -e DATABASE_URL="postgresql://sk_web:$web@scholarkernel-db:5432/sk_restore" \
  -e WORKER_DATABASE_URL="postgresql://sk_worker:$worker@scholarkernel-db:5432/sk_restore" \
  migrate node --import tsx scripts/ops/recovery.ts
port() {
  local addr
  addr=$(dc port --index "$1" scholarkernel-web 3000)
  [[ "$addr" == 127.0.0.1:* ]] || return 1
  echo "${addr##*:}"
}
probe() { NEXT_PUBLIC_BASE_PATH="" node scripts/ops/probe-replicas.mjs "$@"; }
probe "$(port 1)" "$(port 2)"
victim=$(dc ps -q scholarkernel-web | sed -n '1p')
survivor=$(dc ps -q scholarkernel-web | sed -n '2p')
[[ -n "$victim" && -n "$survivor" && "$victim" != "$survivor" ]]
engine stop --time 30 "$victim" >/dev/null
addr=$(engine port "$survivor" 3000/tcp)
[[ "$addr" == 127.0.0.1:* ]]
probe "${addr##*:}"
engine start "$victim" >/dev/null
for _ in {1..80}; do
  [[ "$(engine inspect --format '{{.State.Health.Status}}' "$victim")" == healthy ]] && break
  sleep 2
done
[[ "$(engine inspect --format '{{.State.Health.Status}}' "$victim")" == healthy ]]
probe "$(port 1)" "$(port 2)"
# Exercise only this drill's consumers. Losing a worker must not make Web
# unavailable. After the last heartbeat expires /worker must be non-green.
mapfile -t workers < <(dc ps -q --status running worker)
[[ "${#workers[@]}" -eq 2 && -n "${workers[0]}" && -n "${workers[1]}" && "${workers[0]}" != "${workers[1]}" ]]
consumers() { NEXT_PUBLIC_BASE_PATH="" node scripts/ops/probe-consumers.mjs "$1" "$(port 1)" "$(port 2)"; }
consumers ready
engine stop --time 30 "${workers[0]}" >/dev/null
consumers ready
engine stop --time 30 "${workers[1]}" >/dev/null
consumers unavailable
engine start "${workers[@]}" >/dev/null
consumers ready
check_images
dc down --volumes --remove-orphans --timeout 20
started=0
node --input-type=module - "$tmp/plan.json" "$tmp/images.json" "$report" <<'END_JS'
import { readFileSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { DRILL_CHECKS, releasePlan, verifyDrill } from "./scripts/ops/release-core.mjs"

// Called only at the end of the isolated Docker drill, after successful teardown.
// A local file is not a signature; promotion also requires trusted CI provenance.
try {
  const [planPath, imagesPath, output] = process.argv.slice(2)
  const plan = releasePlan()
  const before = JSON.parse(readFileSync(planPath, "utf8"))
  if (before.releaseId !== plan.releaseId || before.revision !== plan.revision) throw new Error()
  const images = JSON.parse(readFileSync(imagesPath, "utf8"))
  const report = {
    schema: "scholarkernel.rehearsal/v1", status: "passed", revision: plan.revision,
    releaseId: plan.releaseId, completedAt: new Date().toISOString(),
    checks: Object.fromEntries(DRILL_CHECKS.map(key => [key, true])),
    images: { web: images.web, worker: images.worker, migrate: images.migrate },
  }
  verifyDrill(plan, report)
  if (output) {
    if (!isAbsolute(output)) throw new Error()
    writeFileSync(output, JSON.stringify(report) + "\n", { flag: "wx", mode: 0o600 })
  }
  console.log(JSON.stringify(report))
} catch {
  console.error("Cannot finalize rehearsal: check source revision, image IDs and the fresh absolute report path.")
  process.exitCode = 1
}
END_JS
echo 'PASS: 2 Web / 2 Worker, loopback readiness, Web restart, consumer outage/recovery and restore to sibling database.'
