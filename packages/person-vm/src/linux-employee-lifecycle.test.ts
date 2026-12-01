import type * as ChildProcessModule from 'node:child_process';
import { EventEmitter } from 'node:events';
import { openSync } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createLinuxEmployeeIsolation } from './linux-employee-isolation.ts';
import type * as LayoutModule from './linux-employee-layout.ts';

const launch = vi.hoisted(() => ({
  spawn: vi.fn(),
  check: vi.fn<typeof LayoutModule.checkLinuxEmployeeSources>(),
  openBwrap: vi.fn(),
  pin: vi.fn(),
  runRoot: '',
}));

vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof ChildProcessModule>()),
  spawn: launch.spawn,
}));

vi.mock('./linux-employee-layout.ts', async (original) => {
  const actual = await original<typeof LayoutModule>();
  return {
    ...actual,
    LINUX_EMPLOYEE_GUEST: {
      ...actual.LINUX_EMPLOYEE_GUEST,
      get run() {
        return launch.runRoot;
      },
    },
    checkLinuxEmployeeSources: launch.check,
    openLinuxEmployeeBwrap: launch.openBwrap,
    pinLinuxEmployeeWorkspace: launch.pin,
  };
});

it('blocks a pending dispatch and preserves the failure when a started launcher loses its namespace receipt', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'allrice-a2-lifecycle-'));
  const workspace = await open(dir);
  launch.runRoot = dir;
  launch.check.mockReturnValue({
    cwd: dir,
    peers: [],
    identity: 'dev:ino',
    artifact: '/sealed',
    runtime: [],
  });
  launch.openBwrap.mockImplementation(() => openSync('/dev/null', 'r'));
  launch.pin.mockResolvedValue({ root: workspace, identity: 'dev:ino' });
  const child = Object.assign(new EventEmitter(), {
    pid: 42_001,
    stdio: Array.from({ length: 4 }, () => new PassThrough()),
    kill: vi.fn(),
  });
  launch.spawn.mockReset();
  launch.spawn
    .mockImplementationOnce(() => {
      const failed = new EventEmitter();
      queueMicrotask(() => failed.emit('error', Error('synthetic EMFILE')));
      return failed;
    })
    .mockReturnValue(child);
  let releasePending!: () => void;
  const authorizePending = new Promise<void>((resolve) => {
    releasePending = resolve;
  });
  let admitted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    admitted = resolve;
  });
  const controller = new AbortController();
  const broker = createLinuxEmployeeIsolation(
    {
      binding: {
        vmId: 'vm',
        leaseEpoch: 1,
        personId: 'p',
        instanceId: 'i',
        organizationId: 'o',
      },
      layout: { employeeId: 'employee-a', uid: 200_001 },
      revoked: controller.signal,
      async assertCurrent(request) {
        if (request.entry === 'shell' && request.command === 'pending') {
          admitted();
          await authorizePending;
        }
      },
      async readViews() {
        return [];
      },
    },
    { runtimeDigest: 'a'.repeat(64), bwrapSha256: 'b'.repeat(64) },
  );

  await expect(
    broker.start({ entry: 'shell', command: 'unavailable' }, controller.signal),
  ).rejects.toThrow('LINUX_EMPLOYEE_LAUNCH_FAILED');
  expect(launch.spawn).toHaveBeenCalledOnce();
  launch.spawn.mockClear();
  const failing = broker.start(
    { entry: 'shell', command: 'failing' },
    controller.signal,
  );
  const failed = expect(failing).rejects.toThrow(
    'LINUX_EMPLOYEE_NAMESPACE_JOIN_UNCONFIRMED',
  );
  const pending = broker.start(
    { entry: 'shell', command: 'pending' },
    controller.signal,
  );
  const rejected = expect(pending).rejects.toThrow(
    'LINUX_EMPLOYEE_NAMESPACE_JOIN_UNCONFIRMED',
  );
  try {
    await waiting;
    await vi.waitFor(() => expect(launch.spawn).toHaveBeenCalledOnce());
    child.stdio[3]!.end('invalid receipt');
    child.emit('exit', 1, null);
    child.emit('close', 1, null);
    await failed;
    releasePending();
    await rejected;
    expect(launch.spawn).toHaveBeenCalledOnce();
    await expect(broker.close()).rejects.toThrow(
      'LINUX_EMPLOYEE_NAMESPACE_JOIN_UNCONFIRMED',
    );
  } finally {
    releasePending();
    await broker.close().catch(() => undefined);
    await rm(dir, { recursive: true });
  }
});
