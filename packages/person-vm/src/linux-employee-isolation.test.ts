import { expect, it, vi } from 'vitest';
import type { PersonVmBinding } from './contract.ts';
import {
  createLinuxEmployeeIsolation,
  type LinuxEmployeeRequest,
  type LinuxEmployeeViewFile,
} from './linux-employee-isolation.ts';
import {
  employeeGuestDirectory,
  noLinuxEmployeeMountsBelow,
} from './linux-employee-layout.ts';

const binding: PersonVmBinding = {
  vmId: 'vm',
  personId: 'person',
  organizationId: 'organization',
  instanceId: 'instance',
  leaseEpoch: 2,
};
const layout = { employeeId: 'employee-a', uid: 200_005 };
const signal = () => new AbortController().signal;
const seal = { runtimeDigest: 'a'.repeat(64), bwrapSha256: 'b'.repeat(64) };

function fixture(files: readonly LinuxEmployeeViewFile[] = []) {
  const lease = new AbortController();
  const assertCurrent = vi.fn(
    async (_: LinuxEmployeeRequest, current: AbortSignal) => {
      current.throwIfAborted();
    },
  );
  const readViews = vi.fn(async () => files);
  return {
    lease,
    assertCurrent,
    readViews,
    service: createLinuxEmployeeIsolation(
      {
        binding,
        layout,
        assertCurrent,
        readViews,
        revoked: lease.signal,
      },
      seal,
    ),
  };
}

it('pins the employee directory and treats a nested mount as an alias', () => {
  const root = employeeGuestDirectory('emp-a');
  expect(root).toBe('/work/employees/emp-a');
  expect(() => employeeGuestDirectory('../emp-b')).toThrow('employee identity');
  const mount = { root: '/private-source', device: '8:1', ro: true };
  expect(() =>
    noLinuxEmployeeMountsBelow([{ ...mount, target: root + '/nested' }], root),
  ).toThrow('unexpected mount');
  expect(() =>
    noLinuxEmployeeMountsBelow([{ ...mount, target: root + '-other' }], root),
  ).not.toThrow();
});

it.each([
  { entry: 'shell' },
  { entry: 'attachment', path: 'file' },
  { entry: 'native-search', view: 'shared' },
  { entry: 'shell', command: 'test', executable: '/bin/sh' },
  { entry: 'shell', command: 'test', readOnly: 'false' },
  { entry: 'pty', environment: { DSH_HOME: '/private' } },
  { entry: 'mcp', path: '/usr/bin/test' },
  { entry: 'native-file', view: 'workspace', path: 'a/../b' },
  { entry: 'native-search', view: 'all', text: 'query' },
  { entry: 'attachment', view: 'shared', path: 'a\u0000b' },
  { entry: 'delivery', view: 'shared', path: '/work/employees/b/file' },
  { entry: 'unconfined', path: 'file' },
])(
  'rejects unconfined or malformed $entry before checking authority',
  async (request) => {
    const f = fixture();
    await expect(
      f.service.start(request as LinuxEmployeeRequest, signal()),
    ).rejects.toThrow('LINUX_EMPLOYEE_ISOLATION_DENIED');
    expect(f.assertCurrent).not.toHaveBeenCalled();
  },
);

it.each([
  { employeeId: 'employee-b' },
  { binding: { ...binding, personId: 'other-person' } },
  { binding: { ...binding, organizationId: 'other-organization' } },
  { binding: { ...binding, leaseEpoch: 1 } },
])(
  'refuses an issued view addressed to a different employee or lease',
  async (issue) => {
    const f = fixture([
      {
        binding,
        employeeId: layout.employeeId,
        revoked: signal(),
        view: 'shared',
        path: 'file',
        bytes: Buffer.from('synthetic'),
        ...issue,
      },
    ]);
    await expect(
      f.service.start(
        { entry: 'delivery', view: 'shared', path: 'file' },
        signal(),
      ),
    ).rejects.toThrow('view grant belongs to a different employee or lease');
    expect(f.assertCurrent).toHaveBeenCalledTimes(1);
  },
);

it('propagates grant revocation before filesystem setup', async () => {
  const grant = new AbortController();
  const f = fixture([
    {
      binding,
      employeeId: layout.employeeId,
      revoked: grant.signal,
      view: 'shared',
      path: 'file',
      bytes: Buffer.from('synthetic'),
    },
  ]);
  grant.abort();
  await expect(
    f.service.start(
      { entry: 'native-search', view: 'shared', text: 'x' },
      signal(),
    ),
  ).rejects.toHaveProperty('name', 'AbortError');
  expect(f.assertCurrent).toHaveBeenCalledTimes(1);
  await f.service.close();
});

it('cuts off dispatch after the trusted lease retires or the broker closes', async () => {
  const f = fixture();
  const request = { entry: 'pty' } as const;
  f.lease.abort();
  await expect(f.service.start(request, signal())).rejects.toHaveProperty(
    'name',
    'AbortError',
  );
  expect(f.assertCurrent).not.toHaveBeenCalled();
  const current = fixture();
  await current.service.close();
  await expect(current.service.start(request, signal())).rejects.toHaveProperty(
    'name',
    'AbortError',
  );
  expect(current.readViews).not.toHaveBeenCalled();
});
