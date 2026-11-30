import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import process from 'node:process';

export function parseM1Process(line, expected) {
  const fields =
    /^(\d+)\s+(\w{3} \w{3}\s+\d{1,2} \d{2}:\d{2}:\d{2} \d{4})\s+(\d+)\s+([\d:.]+)$/.exec(
      line.trim(),
    );
  assert.ok(fields, 'unexpected host process readback');
  const [, pid, birth, rss, cpu] = fields;
  assert.equal(Number(pid), expected.pid);
  assert.equal(
    birth.replaceAll(/\s+/g, ' '),
    expected.birth,
    'host process identity changed',
  );
  const parts = cpu.split(':').map(Number);
  assert.ok(
    parts.length >= 2 && parts.length <= 3 && parts.every(Number.isFinite),
    'unexpected host CPU counter',
  );
  const cpuNs = Math.round(
    parts.reduce((total, next) => total * 60 + next, 0) * 1e9,
  );
  return { rssBytes: Number(rss) * 1024, cpuNs };
}

// The QA allocator supplies exact process identities. These reads do not
// discover ownership from the process command line and never signal a PID.
export function measureM1Processes({ vmm, chromium }) {
  assert.equal(process.platform, 'darwin');
  assert.equal(process.arch, 'arm64');
  assert.ok(chromium.length > 0, 'missing isolated Chromium processes');
  const expected = [vmm, ...chromium];
  const pids = expected.map(({ pid }) => {
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    return pid;
  });
  assert.equal(new Set(pids).size, pids.length, 'duplicate host process');
  const lines = execFileSync(
    '/bin/ps',
    [
      '-p',
      pids.join(','),
      '-o',
      'pid=',
      '-o',
      'lstart=',
      '-o',
      'rss=',
      '-o',
      'time=',
    ],
    {
      encoding: 'utf8',
      env: { LC_ALL: 'C' },
      timeout: 3000,
    },
  )
    .trim()
    .split('\n');
  const byPid = new Map(
    lines.map((line) => [Number(line.trim().split(/\s+/)[0]), line]),
  );
  assert.equal(byPid.size, expected.length, 'owned host process is missing');
  const [vm, ...browser] = expected.map((target) =>
    parseM1Process(byPid.get(target.pid), target),
  );
  return {
    vmmRssBytes: vm.rssBytes,
    vmmCpuNs: vm.cpuNs,
    chromiumRssBytes: browser.reduce((total, item) => total + item.rssBytes, 0),
    chromiumCpuNs: browser.reduce((total, item) => total + item.cpuNs, 0),
  };
}
