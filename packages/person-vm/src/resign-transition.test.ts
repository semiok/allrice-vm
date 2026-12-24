import { describe, expect, it } from 'vitest';
import {
  assertResignTransition,
  rebindRestoredReadonlyReference,
} from './readonly-artifact.ts';

const work = {
  hostPath: '/accounts/mounts/vm/work-4.1.ext4',
  inode: '100',
  accountImage: {
    volumeUuid: '550e8400-e29b-41d4-a716-446655440000',
    inode: '200',
  },
};
const before = {
  version: 3,
  vmId: 'vm',
  personId: 'person',
  organizationId: 'organization',
  launch: {
    memoryMiB: 2048,
    readOnlyVolumes: [],
    mountProbe: {
      hostPath: '/artifacts/.mount-probe/hash/volume.ext4',
      sha256: 'a'.repeat(64),
    },
    imageRef: 'example@sha256:' + 'a'.repeat(64),
    platform: 'linux/arm64',
    workDisk: work,
  },
};
const withIndustry = {
  ...before,
  version: 4,
  launch: {
    ...before.launch,
    memoryMiB: 4096,
    readOnlyVolumes: [{ artifactId: 'science', role: 'data' }],
  },
};

describe('stopped artifact transitions', () => {
  it('permits both industry directions and a 2048 MiB industry selection', () => {
    expect(() =>
      assertResignTransition('industry-enable', before, withIndustry),
    ).not.toThrow();
    expect(() =>
      assertResignTransition('industry-disable', withIndustry, before),
    ).not.toThrow();
    expect(() =>
      assertResignTransition('industry-enable', before, {
        ...withIndustry,
        launch: { ...withIndustry.launch, memoryMiB: 2048 },
      }),
    ).not.toThrow();
  });

  it('rejects swapped tenant, work disk and image references', () => {
    expect(() =>
      assertResignTransition('industry-enable', before, {
        ...withIndustry,
        organizationId: 'wrong',
      }),
    ).toThrow();
    for (const candidate of [
      { ...withIndustry.launch, workDisk: { ...work, inode: '756' } },
      { ...withIndustry.launch, imageRef: 'replacement' },
    ])
      expect(() =>
        assertResignTransition('industry-enable', before, {
          ...withIndustry,
          launch: candidate,
        }),
      ).toThrow();
  });

  it('permits a v4 memory-tier change only with the same approved volumes', () => {
    const resized = {
      ...withIndustry,
      launch: { ...withIndustry.launch, memoryMiB: 8192 },
    };
    expect(() =>
      assertResignTransition('industry-enable', withIndustry, resized),
    ).not.toThrow();
    expect(() =>
      assertResignTransition('industry-enable', withIndustry, {
        ...resized,
        launch: {
          ...resized.launch,
          readOnlyVolumes: [{ artifactId: 'other', role: 'data' }],
        },
      }),
    ).toThrow();
  });

  it('applies only the exact old-to-new restore work identity', () => {
    const restored = {
      ...work,
      inode: '999',
      accountImage: { ...work.accountImage, inode: '123' },
    };
    expect(
      rebindRestoredReadonlyReference(before, { original: work, restored }),
    ).toEqual({ ...before, launch: { ...before.launch, workDisk: restored } });
    expect(() =>
      rebindRestoredReadonlyReference(before, {
        original: { ...work, inode: 'missing' },
        restored,
      }),
    ).toThrow();
    expect(() =>
      assertResignTransition('restore-rebind', before, withIndustry),
    ).toThrow();
  });
});
