import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { recordRecoveredDEntryBrowserStops } from '@allrice/database';
import {
  createSidebarBrowserProof,
  recoverSidebarBrowserStops,
  sidebarBrowserProcessGroup,
} from './sidebar-recovery.js';

vi.mock('@allrice/database', () => ({
  recordRecoveredDEntryBrowserStops: vi.fn(
    async (proofs: { workspaceId: string }[]) =>
      proofs.map(({ workspaceId }) => workspaceId),
  ),
}));

it('recovers an exited browser process group after the healthy Worker releases ownership', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sidebar-stop-proof-'));
  vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
  vi.stubEnv('ALLRICE_EXECUTION_ROOT', root);
  const workspaceId = randomUUID();
  const operation = {
    workspaceId,
    workerId: randomUUID(),
    snapshot: {
      binding: {
        attempt: { operationId: randomUUID() },
        task: {
          rootRunId: randomUUID(),
          scope: { organizationId: randomUUID(), workspaceId: randomUUID() },
        },
      },
    },
  } as Parameters<typeof createSidebarBrowserProof>[0];
  const child = spawn('/bin/sleep', ['30'], {
    detached: true,
    stdio: 'ignore',
  });
  const stopped = once(child, 'exit');
  try {
    await once(child, 'spawn');
    const proof = await createSidebarBrowserProof(operation, randomUUID());
    await proof.bind(await sidebarBrowserProcessGroup(child.pid!));
    await recoverSidebarBrowserStops(() => false);
    expect(recordRecoveredDEntryBrowserStops).toHaveBeenLastCalledWith([]);
    child.kill();
    await stopped;

    await recoverSidebarBrowserStops((id) => id === workspaceId);
    expect(recordRecoveredDEntryBrowserStops).toHaveBeenLastCalledWith([]);
    await recoverSidebarBrowserStops(() => false);
    expect(recordRecoveredDEntryBrowserStops).toHaveBeenLastCalledWith([
      expect.objectContaining({ workspaceId, workerId: operation.workerId }),
    ]);
    expect(await readdir(join(root, 'sidebar-browser-stops'))).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await stopped.catch(() => {});
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
