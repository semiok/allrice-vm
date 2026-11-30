/* global AbortController, AbortSignal */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { resolve, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { digest, id, sha256 } from './evidence.mjs';
import { guest } from './guest.mjs';
import { lifecycle } from './lifecycle.mjs';
import { workbench } from './workbench.mjs';

const scenarios = {
  'workbench-4': {
    maxMs: 10 * 60_000,
    run: (context) => workbench(context, 4),
  },
  'workbench-15': {
    maxMs: 10 * 60_000,
    run: (context) => workbench(context, 15),
  },
  lifecycle: { maxMs: 26 * 60_000, run: lifecycle },
  guest: { maxMs: 12 * 60_000, run: guest },
};
export const root = fileURLToPath(new URL('../../', import.meta.url));
const git = (...args) =>
  execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
const canonicalHead = () => git('rev-parse', 'HEAD');

export function preflight() {
  const files = [
    [
      'A0',
      'packages/dsh-web-composition/tests/stage-a-contract.browser.test.ts',
      'stage-a',
    ],
    [
      'A1',
      'packages/database/src/d-entry-employee-session.ts',
      'withDEntryEmployeeSessionAuthority',
    ],
    [
      'A2',
      'scripts/acceptance/runtime/linux-employee-isolation-guest.mjs',
      'createLinuxEmployeeIsolation',
    ],
    [
      'A3',
      'apps/worker/src/native-web/account-host-supervisor.integration.test.ts',
      'SIGKILL',
    ],
    [
      'A6',
      'packages/dsh-web-composition/tests/employee-account-workbench.browser.test.ts',
      'data-composer-input',
    ],
    [
      'A7',
      'packages/person-vm/src/readonly-artifact.ts',
      'assertReadonlyGuestMounts',
    ],
    ['A8-cutover', 'scripts/4.1-cutover/engine.py', 'schedulerRoots'],
  ];
  const interfaces = files.map(([slice, path, anchor]) => {
    const source = readFileSync(join(root, path));
    assert.ok(
      source.includes(Buffer.from(anchor)),
      `missing component seam ${slice}`,
    );
    return { slice, path, sha256: sha256(source) };
  });
  const worker = JSON.parse(
    readFileSync(join(root, 'apps/worker/package.json'), 'utf8'),
  );
  assert.equal(worker.dependencies['@deepseek-ai/dsh-agent'], '0.2.1-rc.2');
  return {
    kind: 'source-preflight',
    head: canonicalHead(),
    interfaces,
    rc: worker.dependencies['@deepseek-ai/dsh-agent'],
  };
}

function privateFile(path) {
  assert.ok(
    path && resolve(path) === path && realpathSync(path) === path,
    'expected an absolute canonical local file',
  );
  const metadata = lstatSync(path);
  assert.ok(
    metadata.isFile() &&
      metadata.uid === process.getuid() &&
      (metadata.mode & 0o077) === 0,
    'expected an owner-only regular file',
  );
  return readFileSync(path);
}

export function checkLease(
  lease,
  candidate,
  scenario,
  maxMs,
  now = Date.now(),
) {
  assert.equal(lease.kind, 'stage-a-disposable');
  assert.equal(lease.repository, 'semiok/allrice-vm');
  assert.equal(lease.candidate, candidate);
  assert.equal(lease.scenario, scenario);
  assert.ok(
    id(lease.vmId) && id(lease.personId) && id(lease.receipt),
    'missing disposable scope identity',
  );
  assert.match(lease.runId, /^qa-a8-[a-z0-9-]{6,64}$/);
  assert.ok(digest(lease.driverSha256), 'unsealed QA driver');
  assert.ok(
    Number.isSafeInteger(lease.expiresAtMs) &&
      lease.expiresAtMs > now + maxMs + 120_000,
    'disposable lease too short',
  );
  const local = new URL(lease.origin);
  assert.ok(
    ['http:', 'https:'].includes(local.protocol) &&
      ['127.0.0.1', '[::1]'].includes(local.hostname),
    'only numeric loopback isolated instances allowed',
  );
  assert.ok(
    Number(local.port) >= 1024 &&
      Number(local.port) <= 65535 &&
      !local.username &&
      !local.password &&
      local.origin === lease.origin,
    'invalid isolated origin',
  );
  assert.ok(!['3311', '3312'].includes(local.port), 'shared 4.0 Dev port');
}

export function verifyOwnership(fact, lease) {
  assert.equal(fact.kind, lease.kind);
  for (const field of [
    'runId',
    'candidate',
    'scenario',
    'vmId',
    'personId',
    'receipt',
    'origin',
  ])
    assert.equal(fact[field], lease[field], 'owned runtime receipt mismatch');
  assert.equal(fact.syntheticAccount, true);
  assert.equal(fact.sharedDev, false);
}

export function verifyCleanup(fact, lease) {
  assert.equal(fact.runId, lease.runId);
  assert.equal(fact.vmId, lease.vmId);
  assert.ok(
    fact.vm === 'stopped' || fact.vm === 'absent',
    'owned VM release unconfirmed',
  );
  assert.equal(fact.diskDetached, true);
  assert.deepEqual(fact.liveJobs, []);
  assert.deepEqual(fact.forwardedPorts, []);
  return {
    runId: fact.runId,
    vmId: fact.vmId,
    vm: fact.vm,
    diskDetached: fact.diskDetached,
    liveJobs: [],
    forwardedPorts: [],
  };
}

async function execute(mode, values) {
  const scenario = scenarios[mode];
  assert.ok(
    scenario && values.live,
    'live mode requires --live after QA allocation',
  );
  assert.ok(
    typeof values.candidate === 'string' &&
      /^[0-9a-f]{40}$/.test(values.candidate),
    'expected a full Git candidate SHA',
  );
  assert.equal(
    canonicalHead(),
    values.candidate,
    'checkout differs from candidate',
  );
  assert.equal(
    git('status', '--porcelain=v1', '--untracked-files=no'),
    '',
    'tracked worktree is dirty',
  );
  const lease = JSON.parse(privateFile(values.lease));
  checkLease(lease, values.candidate, mode, scenario.maxMs);
  assert.equal(
    sha256(privateFile(values.driver)),
    lease.driverSha256,
    'QA driver does not match the private lease',
  );
  assert.ok(
    values.out && resolve(values.out) === values.out,
    'expected an absolute new evidence directory',
  );
  assert.equal(
    realpathSync(resolve(values.out, '..')),
    resolve(values.out, '..'),
    'evidence parent must be canonical',
  );
  mkdirSync(values.out, { mode: 0o700 });
  const log = join(values.out, 'observations.ndjson');
  writeFileSync(log, '', { flag: 'wx', mode: 0o600 });
  const record = (event, data) =>
    appendFileSync(log, JSON.stringify({ event, ...data }) + '\n');
  record('start', {
    kind: 'real-acceptance',
    candidate: values.candidate,
    scenario: mode,
    runId: lease.runId,
    driverSha256: lease.driverSha256,
  });
  const interrupt = new AbortController();
  const cancel = () => interrupt.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  const signal = AbortSignal.any([
    interrupt.signal,
    AbortSignal.timeout(scenario.maxMs),
  ]);
  let driver,
    accepted = false,
    release,
    failedStep;
  let step = 'connect-readonly';
  try {
    const module = await import(pathToFileURL(values.driver).href);
    driver = await module.connect(lease, signal);
    const ownership = await driver.ownership(signal);
    verifyOwnership(ownership, lease);
    accepted = true;
    step = mode;
    await scenario.run({ lease, driver, signal, record });
    signal.throwIfAborted();
  } catch (error) {
    failedStep = step;
    record('first-failure', {
      step,
      classification:
        error instanceof assert.AssertionError
          ? 'assertion'
          : signal.aborted
            ? 'interrupted'
            : 'execution',
    });
  } finally {
    if (accepted) {
      try {
        release = verifyCleanup(
          await driver.cleanup(AbortSignal.timeout(90_000)),
          lease,
        );
        record('cleanup', release);
      } catch {
        failedStep ??= 'cleanup';
        record('cleanup-unconfirmed', { step: 'cleanup' });
      }
    }
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
  const result = {
    candidate: values.candidate,
    scenario: mode,
    runId: lease.runId,
    status: failedStep ? 'failed' : 'passed',
    failedStep,
    release,
    observationsSha256: sha256(readFileSync(log)),
  };
  writeFileSync(
    join(values.out, 'result.json'),
    JSON.stringify(result, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  console.log(JSON.stringify(result));
  if (failedStep) process.exitCode = 1;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      live: { type: 'boolean' },
      candidate: { type: 'string' },
      lease: { type: 'string' },
      driver: { type: 'string' },
      out: { type: 'string' },
    },
  });
  try {
    assert.equal(positionals.length, 1, 'expected exactly one scenario');
    if (positionals[0] === 'preflight') {
      assert.equal(
        Object.keys(values).length,
        0,
        'preflight takes no live inputs',
      );
      console.log(JSON.stringify(preflight(), null, 2));
    } else {
      await execute(positionals[0], values);
    }
  } catch {
    console.error('STAGE_A_PREFLIGHT_REJECTED');
    process.exitCode = 2;
  }
}
