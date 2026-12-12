import {
  PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN,
  PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
} from '@allrice/contracts';
import { expect, it, vi } from 'vitest';
import type { PersonVmBinding } from './contract.ts';
import {
  createLinuxEmployeeIsolation,
  type LinuxEmployeeRequest,
  type LinuxEmployeeViewFile,
} from './linux-employee-isolation.ts';
import {
  employeeGuestDirectory,
  LINUX_EMPLOYEE_INDUSTRY_ARTIFACT_ID_PATTERN,
  LINUX_EMPLOYEE_INDUSTRY_VOLUME_ROOTS,
  linuxEmployeeIndustryVolumeMounts,
  noLinuxEmployeeMountsBelow,
  parseLinuxEmployeeMounts,
  type LinuxEmployeeMount,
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

const baseMounts = (): LinuxEmployeeMount[] => [
  {
    target: '/',
    root: '/',
    device: '254:0',
    ro: false,
    format: 'ext4',
    source: '/dev/vda',
    superRo: false,
    noexec: false,
    nosuid: false,
    nodev: false,
    superNoexec: false,
  },
  {
    target: '/work',
    root: '/',
    device: '254:16',
    ro: false,
    format: 'ext4',
    source: '/dev/vdb',
    superRo: false,
    noexec: false,
    nosuid: true,
    nodev: true,
    superNoexec: false,
  },
  {
    target: '/opt/allrice/dsh/' + 'a'.repeat(64),
    root: '/',
    device: '254:32',
    ro: true,
    format: 'ext4',
    source: '/dev/vdc',
    superRo: true,
    noexec: false,
    nosuid: true,
    nodev: true,
    superNoexec: false,
  },
];

const sealedIndustryMount = (
  target: string,
  overrides: Partial<LinuxEmployeeMount> = {},
): LinuxEmployeeMount => ({
  target,
  root: '/',
  device: target.startsWith('/opt/science/') ? '254:48' : '254:64',
  ro: true,
  format: 'ext4',
  source: target.startsWith('/opt/science/') ? '/dev/vdd' : '/dev/vde',
  superRo: true,
  noexec: target.startsWith('/opt/refdata/'),
  nosuid: true,
  nodev: true,
  superNoexec: false,
  ...overrides,
});

it('projects sealed /opt/science and /opt/refdata mounts into sorted bwrap --ro-bind args and hides /opt/allrice', () => {
  expect(LINUX_EMPLOYEE_INDUSTRY_VOLUME_ROOTS).toEqual(
    PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
  );
  expect(LINUX_EMPLOYEE_INDUSTRY_ARTIFACT_ID_PATTERN.source).toBe(
    PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN.source,
  );
  const checkedDirs: string[] = [];
  const check = (dir: string) => {
    checkedDirs.push(dir);
  };
  expect(linuxEmployeeIndustryVolumeMounts(baseMounts(), check)).toEqual([]);
  expect(checkedDirs).toEqual([]);

  const args = linuxEmployeeIndustryVolumeMounts(
    [
      ...baseMounts(),
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:48',
        source: '/dev/vdd',
      }),
      sealedIndustryMount('/opt/science/chem-qe', {
        device: '254:64',
        source: '/dev/disk/by-id/virtio-opt_science_1234abcd',
      }),
      sealedIndustryMount('/opt/refdata/materials-cod', {
        device: '254:80',
        source: '/dev/vdf',
      }),
    ],
    check,
  );
  expect(args).toEqual([
    '--ro-bind',
    '/opt/refdata/materials-cod',
    '/opt/refdata/materials-cod',
    '--ro-bind',
    '/opt/science/chem-qe',
    '/opt/science/chem-qe',
    '--ro-bind',
    '/opt/science/materials-crystal',
    '/opt/science/materials-crystal',
  ]);
  expect(args.join(' ')).not.toContain('/opt/allrice');
  expect(checkedDirs).toEqual([
    '/opt/science',
    '/opt',
    '/opt/science/materials-crystal',
    '/opt/science/chem-qe',
    '/opt/refdata',
    '/opt/refdata/materials-cod',
  ]);
});

it.each([
  [
    'writable env volume',
    [sealedIndustryMount('/opt/science/materials-crystal', { ro: false })],
  ],
  [
    'writable superblock',
    [sealedIndustryMount('/opt/science/materials-crystal', { superRo: false })],
  ],
  [
    'missing nosuid on env volume',
    [sealedIndustryMount('/opt/science/materials-crystal', { nosuid: false })],
  ],
  [
    'missing nodev on data volume',
    [sealedIndustryMount('/opt/refdata/materials-cod', { nodev: false })],
  ],
  [
    'executable refdata volume (missing noexec)',
    [sealedIndustryMount('/opt/refdata/materials-cod', { noexec: false })],
  ],
  [
    'non-executable science env volume (noexec)',
    [sealedIndustryMount('/opt/science/materials-crystal', { noexec: true })],
  ],
  [
    'non-executable science env superblock (superNoexec)',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        superNoexec: true,
      }),
    ],
  ],
  [
    'non-ext4 virtiofs mount under /opt/science',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        format: 'virtiofs',
        source: 'host_share',
      }),
    ],
  ],
  [
    'bind mount with non-root subtree',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        root: '/.allrice-host-private',
      }),
    ],
  ],
  [
    'device aliasing /work',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:16',
      }),
    ],
  ],
  [
    'device aliasing /opt/allrice/dsh runtime disk',
    [
      sealedIndustryMount('/opt/science/aliased-dsh', {
        device: '254:32',
        source: '/dev/vdc',
      }),
    ],
  ],
  [
    'device aliasing another non-industry mount under /opt/allrice',
    [
      {
        target: '/opt/allrice/readonly-volume-probe',
        root: '/',
        device: '254:40',
        ro: true,
        format: 'ext4',
        source: '/dev/vdd',
        superRo: true,
        noexec: true,
        nosuid: true,
        nodev: true,
        superNoexec: false,
      },
      sealedIndustryMount('/opt/science/aliased-probe', {
        device: '254:40',
        source: '/dev/vdd',
      }),
    ],
  ],
  [
    'duplicate mount target',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:48',
      }),
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:96',
        source: '/dev/vdg',
      }),
    ],
  ],
  [
    'duplicate backing device across two targets',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:48',
      }),
      sealedIndustryMount('/opt/refdata/materials-cod', { device: '254:48' }),
    ],
  ],
  [
    'nested submount under /opt/science/<id>',
    [
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:48',
      }),
      sealedIndustryMount('/opt/science/materials-crystal/sub', {
        device: '254:96',
        source: '/dev/vdg',
      }),
    ],
  ],
  [
    'mount directly on /opt/science',
    [sealedIndustryMount('/opt/science', { device: '254:48' })],
  ],
  [
    'mount directly on /opt above /opt/science',
    [
      sealedIndustryMount('/opt', { device: '254:96', source: '/dev/vdg' }),
      sealedIndustryMount('/opt/science/materials-crystal', {
        device: '254:48',
      }),
    ],
  ],
  [
    'invalid artifact id with dot prefix',
    [sealedIndustryMount('/opt/science/.hidden', { device: '254:48' })],
  ],
])('fails closed on tampered industry mount: %s', (_label, tampered) => {
  expect(() =>
    linuxEmployeeIndustryVolumeMounts([...baseMounts(), ...tampered], () => {}),
  ).toThrow('LINUX_EMPLOYEE_ISOLATION_DENIED');
});

it('parses /proc/self/mountinfo flags, superblock flags, octal escapes, and rejects malformed/contradictory lines', () => {
  const parsed = parseLinuxEmployeeMounts(
    [
      '29 1 254:0 / / rw,relatime shared:1 - ext4 /dev/vda rw',
      '31 29 254:48 / /opt/science/materials-crystal ro,nosuid,nodev shared:2 - ext4 /dev/vdd ro',
      '32 29 254:64 / /opt/refdata/materials-cod ro,nosuid,nodev,noexec shared:3 - ext4 /dev/vde ro,noexec',
      '33 29 254:80 /sub\\040dir /opt/science/space\\040pack ro,rw,nosuid,nodev - ext4 /dev/vdf ro,rw',
    ].join('\n'),
  );
  expect(parsed).toEqual([
    {
      target: '/',
      root: '/',
      device: '254:0',
      ro: false,
      noexec: false,
      nosuid: false,
      nodev: false,
      format: 'ext4',
      source: '/dev/vda',
      superRo: false,
      superNoexec: false,
    },
    {
      target: '/opt/science/materials-crystal',
      root: '/',
      device: '254:48',
      ro: true,
      noexec: false,
      nosuid: true,
      nodev: true,
      format: 'ext4',
      source: '/dev/vdd',
      superRo: true,
      superNoexec: false,
    },
    {
      target: '/opt/refdata/materials-cod',
      root: '/',
      device: '254:64',
      ro: true,
      noexec: true,
      nosuid: true,
      nodev: true,
      format: 'ext4',
      source: '/dev/vde',
      superRo: true,
      superNoexec: true,
    },
    {
      target: '/opt/science/space pack',
      root: '/sub dir',
      device: '254:80',
      ro: false,
      noexec: false,
      nosuid: true,
      nodev: true,
      format: 'ext4',
      source: '/dev/vdf',
      superRo: false,
      superNoexec: false,
    },
  ]);

  expect(() => parseLinuxEmployeeMounts('')).toThrow(
    'LINUX_EMPLOYEE_ISOLATION_DENIED',
  );
  expect(() =>
    parseLinuxEmployeeMounts('29 1 254:0 / / ro,nosuid,nodev'),
  ).toThrow('LINUX_EMPLOYEE_ISOLATION_DENIED');
  expect(() => parseLinuxEmployeeMounts('malformed - ext4 /dev/vda')).toThrow(
    'LINUX_EMPLOYEE_ISOLATION_DENIED',
  );
  expect(() =>
    parseLinuxEmployeeMounts(
      '29 1 254:0 / / ro,nosuid,nodev - ext4 /dev/vda ro - extra',
    ),
  ).toThrow('LINUX_EMPLOYEE_ISOLATION_DENIED');
});
