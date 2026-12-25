import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { expect, it } from 'vitest';

const source = readFileSync('scripts/compose-smoke.sh', 'utf8');
const helper = source.match(/wait_for_proxy_ready\(\) \{[\s\S]*?\n\}/)![0];

function probe(successAt: number) {
  return spawnSync('/bin/bash', ['-s'], {
    input: `
set -eu
proxy_port=18080
calls=0
curl() {
  calls=$((calls + 1))
  [[ "$*" == *"--connect-timeout 2 --max-time 5 http://127.0.0.1:18080/api/health/ready" ]] || exit 90
  (( calls >= ${successAt} ))
}
sleep() { SECONDS=$((SECONDS + 1)); }
${helper}
if wait_for_proxy_ready; then
  printf '%s' "$calls"
else
  exit 1
fi
`,
    encoding: 'utf8',
    timeout: 3000,
  });
}

it('waits through proxy startup connection failures until readiness succeeds', () => {
  const result = probe(3);
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('3');
});

it('does not delay an already ready proxy', () => {
  expect(probe(1).stdout).toBe('1');
});

it('fails with a bounded diagnostic if readiness never succeeds', () => {
  const result = probe(1000);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('did not become ready within 60 seconds');
});

it('checks readiness after initial startup and restart, before business assertions', () => {
  expect(source).toMatch(
    /up --no-build --wait --wait-timeout 300\n\nwait_for_proxy_ready/,
  );
  expect(source).toMatch(/restart postgres web\nwait_for_proxy_ready/);
});

const startup = source.split(
  '\ndocker compose --project-name "${compose_project}" exec -T office-renderer',
)[0]!;

function probeImageBuild(outcome: 'recovers' | 'unrelated' | 'exhausted') {
  return spawnSync('/bin/bash', ['-s'], {
    input: `
export ALLRICE_COMPOSE_PROJECT=allrice-test ALLRICE_KEEP_COMPOSE=1
outcome=${outcome}
fixture_build_call=1
expected_id=sha256:$(printf '%064d' 0)
sleep() { fixture_build_call=$((fixture_build_call + 1)); }
curl() { echo 'proxy ready' >&2; }
docker() {
  case "$*" in
    'compose config --quiet') ;;
    'compose --progress plain --project-name allrice-test build')
      if [[ "$outcome" == recovers && "$fixture_build_call" == 3 ]]; then return 0; fi
      echo '#8 [runtime 4/14] ADD --checksum=sha256:expected https://raw.githubusercontent.com/notofonts/noto-cjk/revision/LICENSE /font/LICENSE'
      if [[ "$outcome" == unrelated ]]; then
        echo '#9 ERROR: digest mismatch sha256:observed: sha256:expected'
      else
        echo '#8 ERROR: digest mismatch sha256:observed: sha256:expected'
      fi
      return 17
      ;;
    'compose --project-name allrice-test run --no-deps --rm --entrypoint node worker --input-type=module -e '*)
      [[ "$fixture_build_call" == 3 && "$outcome" == recovers ]] || return 91
      echo 'artifact verified' >&2
      echo "$expected_id"
      ;;
    'compose --project-name allrice-test up --no-build --wait --wait-timeout 300')
      [[ "$ALLRICE_DSH_NATIVE_ARTIFACT_ID" == "$expected_id" ]] || return 92
      echo 'services started' >&2
      ;;
    'compose --project-name allrice-test ps --all'|'compose --project-name allrice-test logs --no-color --tail 200') ;;
    *) return 90 ;;
  esac
}
${startup}
`,
    encoding: 'utf8',
    timeout: 3000,
  });
}

it('rebuilds after a checked CDN font download fails and keeps the original output', () => {
  const result = probeImageBuild('recovers');
  expect(result.status).toBe(0);
  expect(result.stdout.match(/#8 ERROR: digest mismatch/g)).toHaveLength(2);
  expect(result.stderr.match(/Retrying/g)).toHaveLength(2);
  expect(result.stderr).toContain(
    'artifact verified\nservices started\nproxy ready',
  );
});

it('returns the failed build status for an unrelated digest mismatch', () => {
  const result = probeImageBuild('unrelated');
  expect(result.status).toBe(17);
  expect(result.stderr).not.toMatch(
    /Retrying|artifact verified|services started/,
  );
});

it('fails when the checked font still fails on the last permitted build', () => {
  const result = probeImageBuild('exhausted');
  expect(result.status).toBe(17);
  expect(result.stdout.match(/#8 ERROR: digest mismatch/g)).toHaveLength(3);
  expect(result.stderr.match(/Retrying/g)).toHaveLength(2);
  expect(result.stderr).not.toMatch(/artifact verified|services started/);
});
