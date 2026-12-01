import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { runCommand } from './process.ts';

it('retains the caller reason after joining a command killed by that cancellation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'person-vm-command-'));
  const ready = join(directory, 'started');
  const stop = new AbortController();
  const reason = Error('synthetic command cancellation');
  const running = runCommand({
    executable: process.execPath,
    args: [
      '-e',
      'require("node:fs").writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000)',
      ready,
    ],
    env: {},
    signal: stop.signal,
  });
  void running.catch(() => {});
  try {
    await vi.waitFor(() => stat(ready));
    stop.abort(reason);
    await expect(running).rejects.toMatchObject({
      code: 'PROVIDER_FAILED',
      cause: reason,
    });
  } finally {
    stop.abort(reason);
    await running.catch(() => {});
    await rm(directory, { recursive: true });
  }
});
