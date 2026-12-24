import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  mkdir,
  mkdtemp,
  readdir,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  readMissingSidebarBrowserStopWorkspaces,
  recordRecoveredDEntryBrowserStops,
} from '@allrice/database';
import {
  createSidebarBrowserProof,
  recoverSidebarBrowserStops,
  sidebarBrowserProcessGroup,
} from './sidebar-recovery.js';

vi.mock('@allrice/database', () => ({
  readMissingSidebarBrowserStopWorkspaces: vi
    .fn<(ids: string[]) => Promise<string[]>>()
    .mockResolvedValue([]),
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

it('sweeps confirmed missing and expired unusable proofs without dropping recoverable leases', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sidebar-orphan-proof-'));
  const directory = join(root, 'sidebar-browser-stops');
  await mkdir(directory);
  vi.stubEnv('ALLRICE_SIDEBAR_BROWSER_ENABLED', '1');
  vi.stubEnv('ALLRICE_EXECUTION_ROOT', root);
  const missing = randomUUID();
  const expired = randomUUID();
  const recent = randomUUID();
  const recoverable = randomUUID();
  const owned = randomUUID();
  const expiredAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  const write = (id: string, value: string) =>
    writeFile(join(directory, `${id}.json`), value);
  const age = (id: string) =>
    utimes(join(directory, `${id}.json`), expiredAt, expiredAt);
  const oldProof = (workspaceId: string, stopped: boolean) =>
    JSON.stringify({
      workspaceId,
      workerId: randomUUID(),
      operationId: randomUUID(),
      organizationId: randomUUID(),
      tenantWorkspaceId: randomUUID(),
      rootRunId: randomUUID(),
      leaseDigest: 'e'.repeat(64),
      namespace: 'previous-boot',
      ownerPid: process.pid,
      group: null,
      stopped,
    });
  const readMissing = vi.mocked(readMissingSidebarBrowserStopWorkspaces);
  const recover = vi.mocked(recordRecoveredDEntryBrowserStops);
  try {
    await Promise.all([
      write(missing, oldProof(missing, false)),
      write(expired, '{truncated').then(() => age(expired)),
      write(recent, '{truncated'),
      write(recoverable, oldProof(recoverable, true)).then(() =>
        age(recoverable),
      ),
      write(owned, oldProof(owned, false)).then(() => age(owned)),
    ]);
    readMissing.mockImplementation(async (ids) =>
      ids.filter((id) => id === missing),
    );
    recover.mockResolvedValue([]);
    for (let sweep = 0; sweep < 2; sweep++)
      await recoverSidebarBrowserStops((id) => id === owned);
    expect(await readdir(directory)).toEqual(
      [recent, recoverable, owned].map((id) => `${id}.json`).sort(),
    );
    expect(recover).toHaveBeenCalledWith([
      expect.objectContaining({ workspaceId: recoverable }),
    ]);
    expect(
      readMissing.mock.calls.every(
        ([ids]) => !ids.includes(owned) && ids.length <= 64,
      ),
    ).toBe(true);
  } finally {
    readMissing.mockReset().mockResolvedValue([]);
    recover
      .mockReset()
      .mockImplementation(async (proofs) =>
        proofs.map(({ workspaceId }) => workspaceId),
      );
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
