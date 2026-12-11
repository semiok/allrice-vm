import { z } from 'zod';

const minuteMs = 60 * 1000;
export const PLATFORM_PERSON_VM_MEMORY_MAX_MIB = 4096;
export const PERSON_VM_LAUNCH_MEMORY_MAX_MIB = 16 * 1024;
export const PersonVmLaunchMemoryMiBSchema = z
  .number()
  .int()
  .min(1024)
  .max(PERSON_VM_LAUNCH_MEMORY_MAX_MIB);
export const PersonVmIndustryVolumeRoleSchema = z.enum(['env', 'data']);
export type PersonVmIndustryVolumeRole = z.infer<
  typeof PersonVmIndustryVolumeRoleSchema
>;
export const PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const PersonVmIndustryArtifactIdSchema = z
  .string()
  .regex(PERSON_VM_INDUSTRY_ARTIFACT_ID_PATTERN);
export const PERSON_VM_ARTIFACT_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
export const PersonVmArtifactDigestSchema = z
  .string()
  .regex(PERSON_VM_ARTIFACT_DIGEST_PATTERN);
export const PERSON_VM_INDUSTRY_VOLUME_MOUNT_ROOTS: Readonly<
  Record<PersonVmIndustryVolumeRole, string>
> = Object.freeze({
  env: '/opt/science',
  data: '/opt/refdata',
});

export const PlatformPersonVmPolicySchema = z.strictObject({
  memoryMiB: PersonVmLaunchMemoryMiBSchema.max(
    PLATFORM_PERSON_VM_MEMORY_MAX_MIB,
  ),
  idleMs: z
    .number()
    .int()
    .min(5 * minuteMs)
    .max(60 * minuteMs),
});

export const MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS = 20;

/** Application-versioned platform configuration. Operators change this file
 * and release the application to adjust these defaults for every person.
 * No request, environment, enterprise or employee override is read here. */
export type PlatformPersonVmConfiguration = Readonly<{
  memoryMiB: number;
  idleMs: number;
  /** New or converted pools only. A verified existing pool keeps its width. */
  employeePortSlots: number;
  commandHighBytes: number;
  commandMaxBytes: number;
  commandSwapMaxBytes: number;
}>;
const configuration: PlatformPersonVmConfiguration = Object.freeze({
  ...PlatformPersonVmPolicySchema.parse({
    memoryMiB: 2 * 1024,
    idleMs: 20 * minuteMs,
  }),
  employeePortSlots: MAX_PERSON_VM_EMPLOYEE_PORT_SLOTS,
  commandHighBytes: 1280 * 1024 ** 2,
  commandMaxBytes: 1280 * 1024 ** 2,
  commandSwapMaxBytes: 512 * 1024 ** 2,
});

export function readPlatformPersonVmConfiguration(): PlatformPersonVmConfiguration {
  return configuration;
}
