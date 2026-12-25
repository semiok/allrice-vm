#!/usr/bin/env bash

set -euo pipefail

compose_project="${ALLRICE_COMPOSE_PROJECT:-allrice-met39}"
proxy_port="${ALLRICE_PROXY_PORT:-18080}"
keep_compose="${ALLRICE_KEEP_COMPOSE:-0}"

export ALLRICE_PROXY_PORT="${proxy_port}"
# The disposable bootstrap account manages shared configuration as a platform admin.
export ALLRICE_PLATFORM_ADMIN_EMAILS="${ALLRICE_PLATFORM_ADMIN_EMAILS:+${ALLRICE_PLATFORM_ADMIN_EMAILS},}phase0-smoke@example.com"
export ALLRICE_STORAGE_SIGNING_SECRET="${ALLRICE_STORAGE_SIGNING_SECRET:-allrice-compose-smoke-signing-secret}"
export ALLRICE_WORKER_POLL_INTERVAL_MS="${ALLRICE_WORKER_POLL_INTERVAL_MS:-250}"
export ALLRICE_WORKER_LEASE_MS="${ALLRICE_WORKER_LEASE_MS:-3000}"
export ALLRICE_WORKER_HEARTBEAT_MS="${ALLRICE_WORKER_HEARTBEAT_MS:-1000}"
# This disposable fixture has no dedicated execution socket, runsc/watchdog or
# pinned sandbox images. It verifies Web/DB and office-renderer, not cloud
# execution. Keep compose.yaml's actual deployment default enabled.
export ALLRICE_CLOUD_RUNNER_ENABLED=0

cleanup() {
  exit_code="$?"
  if [[ "${exit_code}" != "0" ]]; then
    docker compose --project-name "${compose_project}" ps --all || true
    docker compose --project-name "${compose_project}" logs --no-color --tail 200 || true
  fi
  if [[ "${keep_compose}" != "1" ]]; then
    docker compose --project-name "${compose_project}" down --volumes --remove-orphans
  fi
  return "${exit_code}"
}

trap cleanup EXIT

# Compose waits for services with healthchecks, but Caddy currently has none.
# Its container can be running before the published port accepts requests.
# Wait only on the read-only readiness endpoint, never retry business writes.
wait_for_proxy_ready() {
  local deadline=$((SECONDS + 60))
  while (( SECONDS < deadline )); do
    if curl --fail --silent --connect-timeout 2 --max-time 5 \
      "http://127.0.0.1:${proxy_port}/api/health/ready" >/dev/null; then
      return 0
    fi
    sleep 1
  done
  echo 'Compose proxy did not become ready within 60 seconds' >&2
  return 1
}

# Raw CDN responses can fail the pinned font checksums during image builds.
# Keep each failure visible and let BuildKit check the same pinned downloads
# again before starting any smoke checks.
build_compose_images() {
  local build_log status attempt
  build_log=$(mktemp)
  for attempt in 1 2 3; do
    if docker compose --progress plain --project-name "${compose_project}" build 2>&1 | tee "${build_log}"; then
      unlink "${build_log}"
      return 0
    else
      status=$?
    fi
    if (( attempt == 3 )) || ! awk '
      /^#[0-9]+ .*ADD --checksum=sha256:.*https:\/\/raw[.]githubusercontent[.]com\/notofonts\/noto-cjk\// {
        pinned[$1] = 1
      }
      /^#[0-9]+ ERROR:/ {
        if ($0 !~ /digest mismatch/) unrelated = 1
        else mismatched[$1] = 1
      }
      END {
        if (unrelated) exit 1
        for (step in mismatched) {
          if (!pinned[step]) exit 1
          found = 1
        }
        exit !found
      }
    ' "${build_log}"; then
      unlink "${build_log}"
      return "${status}"
    fi
    echo "Retrying the checksummed Compose image build after a Noto CDN response mismatch (attempt ${attempt}/3)." >&2
    sleep "$((2 * attempt))"
  done
}

docker compose config --quiet
build_compose_images
# Only this disposable CI project approves its freshly built fixture image.
# Real deployments provide the reviewed image ID through their environment.
ALLRICE_DSH_NATIVE_ARTIFACT_ID="$(
  docker compose --project-name "${compose_project}" run --no-deps --rm \
    --entrypoint node worker --input-type=module -e '
      import assert from "node:assert/strict";
      import {readFile} from "node:fs/promises";
      import {verifyDshNativeArtifact} from "./apps/worker/dist/harness/dsh-native-artifact.js";
      import {nativeSearchToolPatches} from "./apps/worker/dist/native-web/search-tools.js";
      const patches=nativeSearchToolPatches(false);
      assert.ok(patches.some(({id,config})=>id==="preset-standard" && config.plugins.some(
        ({id,config})=>id==="tool-web" && config.search===false && config.fetch===true
      )));
      const manifest=JSON.parse(await readFile(".local/dsh-native-artifact.json","utf8"));
      const verified=await verifyDshNativeArtifact({root:process.cwd(),expectedId:manifest.artifactId});
      process.stdout.write(verified.artifactId);
    '
)"
[[ "${ALLRICE_DSH_NATIVE_ARTIFACT_ID}" =~ ^sha256:[a-f0-9]{64}$ ]]
export ALLRICE_DSH_NATIVE_ARTIFACT_ID
docker compose --project-name "${compose_project}" up --no-build --wait --wait-timeout 300

wait_for_proxy_ready
docker compose --project-name "${compose_project}" exec -T office-renderer python3 -m unittest test_renderer
docker compose --project-name "${compose_project}" exec -T worker node scripts/acceptance/office-renderer.mjs
curl --fail --silent --show-error "http://127.0.0.1:${proxy_port}/api/health/live"
curl --fail --silent --show-error "http://127.0.0.1:${proxy_port}/api/health/ready"

docker compose --project-name "${compose_project}" exec -T worker node -e \
  "fetch('http://127.0.0.1:3101/health/ready').then((response) => { if (!response.ok) process.exit(1); return response.text(); }).then(console.log)"

migration="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -Atqc \
    "select name from allrice_schema_migrations order by name;"
} | tr -d '\r')"

expected_migrations="$(
  for migration_file in packages/database/migrations/*.sql; do
    basename "${migration_file}"
  done
)"

if [[ "${migration}" != "${expected_migrations}" ]]; then
  echo "Unexpected migration state: ${migration}" >&2
  exit 1
fi

vector_version="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -Atqc \
    "select extversion from pg_extension where extname = 'vector';"
} | tr -d '\r')"

if [[ -z "${vector_version}" ]]; then
  echo "pgvector extension is not installed" >&2
  exit 1
fi

bootstrap_json="$(
  docker compose --project-name "${compose_project}" exec -T \
    -e ALLRICE_BOOTSTRAP_ORG_SLUG=phase0-smoke \
    -e ALLRICE_BOOTSTRAP_ORG_NAME='Phase 0 Smoke' \
    -e ALLRICE_BOOTSTRAP_WORKSPACE_SLUG=default \
    -e ALLRICE_BOOTSTRAP_WORKSPACE_NAME=Default \
    -e ALLRICE_BOOTSTRAP_ADMIN_EMAIL=phase0-smoke@example.com \
    -e ALLRICE_BOOTSTRAP_ADMIN_NAME='Phase 0 Smoke' \
    -e ALLRICE_BOOTSTRAP_ADMIN_USERNAME=phase0-smoke \
    -e ALLRICE_BOOTSTRAP_ADMIN_PASSWORD=allrice-smoke-password \
    worker node packages/database/dist/bootstrap-identity.js
)"
bootstrap_organization_id="$(printf '%s' "${bootstrap_json}" | jq -r '.organizationId')"
bootstrap_workspace_id="$(printf '%s' "${bootstrap_json}" | jq -r '.workspaceId')"
if [[ "$(printf '%s' "${bootstrap_json}" | jq -r '.accountCreated')" != "true" ]]; then
  echo "Identity bootstrap did not create the first account" >&2
  exit 1
fi

second_workspace_id="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -Atqc \
    "insert into allrice_workspaces (organization_id, slug, name) values ('${bootstrap_organization_id}', 'restricted-smoke', 'Restricted Smoke') returning id;"
} | tr -d '\r')"
if [[ -z "${second_workspace_id}" ]]; then
  echo "Second workspace setup failed" >&2
  exit 1
fi

# The product no longer creates workspace-scoped memberships, but historical
# rows remain. Keep one (sharing the admin's password) for the HTTP check.
scoped_user_id="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -Atqc \
    "with u as (insert into allrice_users (email, display_name, password_hash, status) select 'phase0-scoped@example.com', 'Phase 0 Scoped', password_hash, 'active' from allrice_users where email = 'phase0-smoke@example.com' returning id) insert into allrice_memberships (organization_id, workspace_id, user_id, role) select '${bootstrap_organization_id}', '${bootstrap_workspace_id}', id, 'member' from u returning user_id;"
} | tr -d '\r')"
if [[ -z "${scoped_user_id}" ]]; then
  echo "Workspace-scoped member setup failed" >&2
  exit 1
fi

identity_output="$(ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
ALLRICE_SMOKE_ORGANIZATION_ID="${bootstrap_organization_id}" \
ALLRICE_SMOKE_WORKSPACE_ID="${bootstrap_workspace_id}" \
ALLRICE_SMOKE_SECOND_WORKSPACE_ID="${second_workspace_id}" \
  node scripts/identity-http-smoke.mjs)"
printf '%s\n' "${identity_output}" | sed '/^ALLRICE_SMOKE_STATE=/d'
smoke_state="$(printf '%s\n' "${identity_output}" | sed -n 's/^ALLRICE_SMOKE_STATE=//p')"
if [[ -z "${smoke_state}" ]]; then
  echo "Storage smoke state was not returned" >&2
  exit 1
fi

# Trusted fixture setup retains coverage of historical file-derived memory.
# The browser smoke above now proves that callers cannot forge this source.
memory_fixture_json="$(node -e "process.stdout.write(Buffer.from(process.argv[1], 'base64url').toString('utf8'))" "${smoke_state}")"
memory_fixture_id="$(printf '%s' "${memory_fixture_json}" | jq -r '.fileMemoryId')"
memory_source_id="$(printf '%s' "${memory_fixture_json}" | jq -r '.fileId')"
memory_instance_id="$(printf '%s' "${memory_fixture_json}" | jq -r '.memoryInstanceId')"
memory_fixture_updated="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -Atq -c \
    "update allrice_memories set source_type='file', source_id='${memory_source_id}' where id='${memory_fixture_id}' and instance_id='${memory_instance_id}' and organization_id='${bootstrap_organization_id}' and workspace_id='${bootstrap_workspace_id}' returning id;"
} | tr -d '\r')"
if [[ "${memory_fixture_updated}" != "${memory_fixture_id}" ]]; then
  echo "File-derived memory fixture setup failed" >&2
  exit 1
fi

capability_output="$(ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
ALLRICE_SMOKE_STATE="${smoke_state}" \
  node scripts/capability-http-smoke.mjs)"
printf '%s\n' "${capability_output}" | sed '/^ALLRICE_CAPABILITY_SMOKE_STATE=/d'
capability_state="$(printf '%s\n' "${capability_output}" | sed -n 's/^ALLRICE_CAPABILITY_SMOKE_STATE=//p')"
if [[ -z "${capability_state}" ]]; then
  echo "Capability smoke state was not returned" >&2
  exit 1
fi
capability_decoded="$(node -e "process.stdout.write(Buffer.from(process.argv[1], 'base64url').toString('utf8'))" "${capability_state}")"
capability_run_id="$(printf '%s' "${capability_decoded}" | jq -r '.runId')"
capability_member_id="$(printf '%s' "${capability_decoded}" | jq -r '.memberUserId')"
capability_snapshot="$({
  docker compose --project-name "${compose_project}" exec -T postgres \
    psql -U "${POSTGRES_USER:-allrice}" -d "${POSTGRES_DB:-allrice}" -AtF '|' -c \
    "select execution_snapshot ->> 'schemaVersion', jsonb_array_length(execution_snapshot -> 'capabilitySnapshot' -> 'workflows'), jsonb_array_length(execution_snapshot -> 'capabilitySnapshot' -> 'knowledge'), execution_snapshot -> 'capabilitySnapshot' ->> 'resolvedForActorId' from allrice_employee_runs where run_id = '${capability_run_id}';"
} | tr -d '\r')"
if [[ "${capability_snapshot}" != "2|0|1|${capability_member_id}" ]]; then
  echo "Unexpected MET-68 capability snapshot: ${capability_snapshot}" >&2
  exit 1
fi

execution_output="$(ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
ALLRICE_SMOKE_STATE="${smoke_state}" \
  node scripts/execution-http-smoke.mjs)"
printf '%s\n' "${execution_output}" | sed '/^ALLRICE_EXECUTION_SMOKE_STATE=/d'
execution_state="$(printf '%s\n' "${execution_output}" | sed -n 's/^ALLRICE_EXECUTION_SMOKE_STATE=//p')"
if [[ -z "${execution_state}" ]]; then
  echo "Execution smoke state was not returned" >&2
  exit 1
fi

# Simulate an ungraceful Worker crash. The expired lease must be recovered by
# the replacement Worker without browser participation.
docker compose --project-name "${compose_project}" kill -s SIGKILL worker
# Explicitly restart the same container before Compose observes readiness;
# up can still see the pre-kill running state and skip starting the Worker.
docker compose --project-name "${compose_project}" restart --no-deps worker
# Recover only the crashed process. Its fixture budget covers this bounded
# cold start and the subsequent 30-second recovery assertion.
docker compose --project-name "${compose_project}" up --no-deps --detach --wait --wait-timeout 120 worker
ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
ALLRICE_SMOKE_STATE="${smoke_state}" \
ALLRICE_EXECUTION_SMOKE_STATE="${execution_state}" \
  node scripts/execution-http-smoke.mjs

# The migrator must be safely repeatable when no new migration is pending.
docker compose --project-name "${compose_project}" run --rm migrate

# Validate that both authoritative stores remain consistent after restart.
docker compose --project-name "${compose_project}" restart postgres web
wait_for_proxy_ready
curl --fail --silent --show-error "http://127.0.0.1:${proxy_port}/api/health/ready" >/dev/null
ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
ALLRICE_SMOKE_STATE="${smoke_state}" \
  node scripts/storage-restart-smoke.mjs

# Restore the default 4.0/4.2 rollout policy before the real Next first-paint
# smoke on /chatflow/4.0.
ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
  node --input-type=module -e '
    const baseUrl = process.env.ALLRICE_SMOKE_BASE_URL;
    const origin = new URL(baseUrl).origin;
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({
        email: "phase0-smoke@example.com",
        password: "allrice-smoke-password",
      }),
    });
    if (loginRes.status !== 200) {
      throw new Error(`restore 4.0 login failed: ${loginRes.status}`);
    }
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0];
    if (!cookie) throw new Error("restore 4.0 login did not set a session");
    const currentRes = await fetch(`${baseUrl}/api/v1/admin/d-entry-release-policy`, {
      headers: { cookie, origin },
    });
    if (currentRes.status !== 200) {
      throw new Error(`read rollout policy failed: ${currentRes.status}`);
    }
    const current = await currentRes.json();
    const putRes = await fetch(`${baseUrl}/api/v1/admin/d-entry-release-policy`, {
      method: "PUT",
      headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({
        revision: current.revision,
        defaultGeneration: "4.0",
        selections: [],
      }),
    });
    if (putRes.status !== 200) {
      throw new Error(`restore 4.0 policy failed: ${putRes.status}: ${await putRes.text()}`);
    }
    const restored = await putRes.json();
    if (restored.defaultGeneration !== "4.0") {
      throw new Error(`unexpected restored rollout policy: ${JSON.stringify(restored)}`);
    }
  '

# MET-214: the real Next page paints a signed-in employee's saved appearance
# before any content.
ALLRICE_SMOKE_BASE_URL="http://127.0.0.1:${proxy_port}" \
  node scripts/appearance-http-smoke.mjs

echo "AllRice Compose smoke passed (migration=${migration}, pgvector=${vector_version})"
