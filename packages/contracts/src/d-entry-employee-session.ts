import { z } from 'zod';
import { UuidSchema } from './common.ts';

const nativeId = z.string().min(1).max(256);

export const DEntryEmployeeWorkspaceSchema = z.strictObject({
  organizationId: UuidSchema,
  personId: UuidSchema,
  workspaceId: UuidSchema,
  employeeInstanceId: UuidSchema,
  vmId: UuidSchema,
  nativeWorkspaceId: nativeId,
  cwd: z.string().min(1),
});

export type DEntryEmployeeWorkspace = Readonly<
  z.infer<typeof DEntryEmployeeWorkspaceSchema>
>;

export type DEntryEmployeeSessionAddress = Readonly<
  Pick<DEntryEmployeeWorkspace, 'organizationId' | 'personId' | 'vmId'> & {
    nativeSessionId: string;
  }
>;

export type DEntryEmployeeSessionTarget = DEntryEmployeeWorkspace &
  Readonly<{ threadId: string }>;

export function sameDEntryEmployeeSessionTarget(
  expected: DEntryEmployeeSessionTarget,
  actual: DEntryEmployeeSessionTarget,
): boolean {
  return (
    expected.organizationId === actual.organizationId &&
    expected.personId === actual.personId &&
    expected.vmId === actual.vmId &&
    expected.workspaceId === actual.workspaceId &&
    expected.employeeInstanceId === actual.employeeInstanceId &&
    expected.nativeWorkspaceId === actual.nativeWorkspaceId &&
    expected.cwd === actual.cwd &&
    expected.threadId === actual.threadId
  );
}

export const DEntryEmployeePresetRevisionSchema = z.strictObject({
  employeeRevision: z.number().int().positive(),
  employeeVersionId: UuidSchema,
  agentPreset: nativeId,
});
export type DEntryEmployeePresetRevision = Readonly<
  z.infer<typeof DEntryEmployeePresetRevisionSchema>
>;

/** Private Host material. Never project the instructions into a browser grant. */
export type DEntryEmployeePresetSnapshot = DEntryEmployeePresetRevision &
  Readonly<{ instructions: string }>;

export const DEntryEmployeeSessionBindingSchema =
  DEntryEmployeeWorkspaceSchema.extend({
    threadId: UuidSchema,
    nativeSessionId: nativeId,
    parentNativeSessionId: nativeId.nullable(),
    preset: DEntryEmployeePresetRevisionSchema,
  });
/** Durable origin; current actor, lease and dispatch permission are separate. */
export type DEntryEmployeeSessionBinding = Readonly<
  z.infer<typeof DEntryEmployeeSessionBindingSchema>
>;

/** Trusted Web bootstrap address. This is neither a native grant nor a
 * browser-supplied selector. Never include presets, paths or Host credentials. */
export const DEntryAccountWorkbenchRootSchema =
  DEntryEmployeeWorkspaceSchema.omit({ cwd: true }).extend({
    threadId: UuidSchema,
    nativeSessionId: nativeId,
  });
export type DEntryAccountWorkbenchRoot = Readonly<
  z.infer<typeof DEntryAccountWorkbenchRootSchema>
>;

export function dEntryEmployeeAgentPresetId(
  employeeInstanceId: string,
  employeeRevision: number,
  employeeVersionId: string,
) {
  return `allrice-employee-${employeeInstanceId}-r${employeeRevision}-${employeeVersionId}`;
}
