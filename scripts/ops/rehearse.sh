#!/usr/bin/env bash
# No user .env, external host, persistent project name or published DB/Redis ports.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
if [[ "$#" -gt 1 || ( "$#" == 1 && "$1" != --config-only ) ]]; then
  echo 'Usage: npm run ops:rehearse [-- --config-only]' >&2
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
  rm -f "$fixture" "$tmp/rehearsal.dump"
  rmdir "$tmp"
  exit "$result"
}
trap cleanup EXIT
owner=$(openssl rand -hex 24)
web=$(openssl rand -hex 24)
worker=$(openssl rand -hex 24)
cat > "$fixture" <<ENV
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
dc up --no-deps --wait --wait-timeout 200 -d --scale worker=2 --scale scholarkernel-web=2 worker scholarkernel-web
db pg_dump -U scholarkernel -Fc -d scholarkernel > "$tmp/rehearsal.dump"
db createdb -U scholarkernel sk_restore
db pg_restore -U scholarkernel -d sk_restore --exit-on-error < "$tmp/rehearsal.dump"
[[ "$(db psql -XAtq -U scholarkernel -d sk_restore -c 'SELECT id FROM sk_restore_marker')" == "$project" ]]
[[ "$(db psql -XAtq -U scholarkernel -d sk_restore -c "SELECT count(*) FROM pg_indexes WHERE indexname='DocumentChunk_embedding_idx' AND indexdef LIKE '%hnsw%vector_cosine_ops%'")" == 1 ]]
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
[[ "$(dc ps -q --status running worker | wc -l)" -eq 2 ]]
echo 'PASS: 2 Web / 2 Worker, loopback readiness, Web restart, consumer outage/recovery and restore to sibling database.'
