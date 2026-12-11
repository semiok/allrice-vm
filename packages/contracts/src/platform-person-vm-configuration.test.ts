import { expect, it } from 'vitest';
import {
  PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS,
  PERSON_VM_LAUNCH_MEMORY_MAX_MIB,
  PLATFORM_PERSON_VM_MEMORY_MAX_MIB,
  PersonVmArtifactDigestSchema,
  PersonVmIndustryArtifactIdSchema,
  PersonVmIndustryVolumeRoleSchema,
  PersonVmLaunchMemoryMiBSchema,
  PlatformPersonVmPolicySchema,
  readPlatformPersonVmConfiguration,
} from './platform-person-vm-configuration.ts';

it('defaults to 2GiB, twenty minutes and twenty employee port slots', () => {
  expect(readPlatformPersonVmConfiguration()).toEqual({
    memoryMiB: 2 * 1024,
    idleMs: 20 * 60 * 1000,
    employeePortSlots: 20,
    commandHighBytes: 1280 * 1024 ** 2,
    commandMaxBytes: 1280 * 1024 ** 2,
    commandSwapMaxBytes: 512 * 1024 ** 2,
  });
});
it('has no request override and returns an immutable shared platform configuration', () => {
  const configuration = readPlatformPersonVmConfiguration();
  expect(
    Reflect.apply(readPlatformPersonVmConfiguration, undefined, [
      {
        memoryMiB: 1,
        idleMs: 1,
        organizationId: 'untrusted',
      },
    ]),
  ).toBe(configuration);
  expect(Reflect.set(configuration, 'memoryMiB', 1)).toBe(false);
  expect(Reflect.set(configuration, 'idleMs', 1)).toBe(false);
  expect(Reflect.set(configuration, 'employeePortSlots', 1)).toBe(false);
  expect(Reflect.set(configuration, 'commandHighBytes', 1)).toBe(false);
  expect(Reflect.set(configuration, 'commandMaxBytes', 1)).toBe(false);
  expect(Reflect.set(configuration, 'commandSwapMaxBytes', 1)).toBe(false);
  expect(readPlatformPersonVmConfiguration()).toEqual({
    memoryMiB: 2 * 1024,
    idleMs: 20 * 60 * 1000,
    employeePortSlots: 20,
    commandHighBytes: 1280 * 1024 ** 2,
    commandMaxBytes: 1280 * 1024 ** 2,
    commandSwapMaxBytes: 512 * 1024 ** 2,
  });
});

it.each([
  { memoryMiB: 1024, idleMs: 5 * 60_000 },
  { memoryMiB: 4096, idleMs: 60 * 60_000 },
])('accepts a platform policy of $memoryMiB MiB and $idleMs ms', (policy) => {
  expect(PlatformPersonVmPolicySchema.parse(policy)).toEqual(policy);
});

it.each([
  ['memoryMiB', 1023],
  ['memoryMiB', 4097],
  ['memoryMiB', 1024.5],
  ['memoryMiB', '1024'],
  ['idleMs', 5 * 60_000 - 1],
  ['idleMs', 60 * 60_000 + 1],
  ['idleMs', 5 * 60_000 + 0.5],
  ['idleMs', Infinity],
])('rejects invalid platform %s value %s', (field, value) => {
  expect(() =>
    PlatformPersonVmPolicySchema.parse({
      memoryMiB: 2048,
      idleMs: 20 * 60_000,
      [field]: value,
    }),
  ).toThrow();
});

it('allows industry launch memory tiers up to 16 GiB while keeping platform cap at 4 GiB', () => {
  expect(PLATFORM_PERSON_VM_MEMORY_MAX_MIB).toBe(4096);
  expect(PERSON_VM_LAUNCH_MEMORY_MAX_MIB).toBe(16384);
  for (const tier of [1024, 2048, 4096, 8192, 16384]) {
    expect(PersonVmLaunchMemoryMiBSchema.parse(tier)).toBe(tier);
  }
  for (const bad of [1023, 16385, 4096.5, '8192', Infinity]) {
    expect(() => PersonVmLaunchMemoryMiBSchema.parse(bad)).toThrow();
  }
});

it('constrains industry volume roles, artifact IDs, digests and canonical mount roots', () => {
  expect(PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS).toEqual({
    env: '/opt/science',
    data: '/opt/refdata',
  });
  expect(Object.isFrozen(PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS)).toBe(true);
  expect(PersonVmIndustryVolumeRoleSchema.parse('env')).toBe('env');
  expect(PersonVmIndustryVolumeRoleSchema.parse('data')).toBe('data');
  for (const bad of ['runtime', 'work', '', 'ENV']) {
    expect(() => PersonVmIndustryVolumeRoleSchema.parse(bad)).toThrow();
  }
  for (const id of [
    'materials-crystal',
    'chem-qe',
    'chem-mlip-cpu',
    'materials-phase1-models',
    'A_0-9',
    'a'.repeat(128),
  ]) {
    expect(PersonVmIndustryArtifactIdSchema.parse(id)).toBe(id);
  }
  for (const bad of [
    '',
    '.mount-probe',
    '../escape',
    'a/b',
    'a b',
    '-leading-dash',
    '_leading_underscore',
    'a'.repeat(129),
  ]) {
    expect(() => PersonVmIndustryArtifactIdSchema.parse(bad)).toThrow();
  }
  expect(PersonVmArtifactDigestSchema.parse('a'.repeat(64))).toBe(
    'a'.repeat(64),
  );
  for (const bad of [
    'sha256:' + 'a'.repeat(64),
    'A'.repeat(64),
    'a'.repeat(63),
    'g'.repeat(64),
  ]) {
    expect(() => PersonVmArtifactDigestSchema.parse(bad)).toThrow();
  }
});
