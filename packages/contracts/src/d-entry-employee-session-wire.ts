import type { z as Zod } from 'zod';

/** The Host and sealed Guest validate their binding with the same contract. */
export function dEntryEmployeeSessionSchemas(z: typeof Zod) {
  const id = z.string().uuid();
  const nativeId = z.string().min(1).max(256);
  const workspace = z.strictObject({
    organizationId: id,
    personId: id,
    workspaceId: id,
    employeeInstanceId: id,
    vmId: id,
    nativeWorkspaceId: nativeId,
    cwd: z.string().min(1),
  });
  const preset = z.strictObject({
    employeeRevision: z.number().int().positive(),
    employeeVersionId: id,
    agentPreset: nativeId,
  });
  return {
    workspace,
    preset,
    binding: workspace.extend({
      threadId: id,
      nativeSessionId: nativeId,
      parentNativeSessionId: nativeId.nullable(),
      preset,
    }),
  };
}
