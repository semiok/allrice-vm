import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import type { z as Zod } from 'zod';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';

export const accountTurnPrepFallback = 'turn-prep-fallback';
export const accountTurnModelPhaseHeader = 'x-allrice-account-turn-model-phase';

export function accountTurnContextCommands(z: typeof Zod) {
  const id = z.string().min(1).max(256);
  return [
    z.strictObject({
      command: z.literal('read-turn-prep'),
      generation: z.uuid(),
      args: z.strictObject({ id, brandMedia: z.boolean(), model: z.boolean() }),
    }),
    z.strictObject({
      command: z.literal('read-turn-dispatch'),
      generation: z.uuid(),
      args: z.strictObject({ id, model: z.boolean() }),
    }),
  ] as const;
}

export function accountTurnContextReceipts(z: typeof Zod) {
  const nativeId = z.string().min(1).max(256);
  // The wire is also loaded in the sealed Guest, without the Host package.
  const binding = z.strictObject({
    organizationId: z.uuid(),
    personId: z.uuid(),
    workspaceId: z.uuid(),
    employeeInstanceId: z.uuid(),
    vmId: z.uuid(),
    threadId: z.uuid(),
    cwd: z.string().min(1),
    nativeWorkspaceId: nativeId,
    nativeSessionId: nativeId,
    parentNativeSessionId: z.null(),
    preset: z.strictObject({
      employeeRevision: z.int().positive(),
      employeeVersionId: z.uuid(),
      agentPreset: nativeId,
    }),
  }) satisfies Zod.ZodType<DEntryEmployeeSessionBinding>;
  const dispatch = z.strictObject({
    sessionBinding: z.strictObject({
      binding,
      peerEmployeeIds: z.array(z.uuid()),
      vocational: z.array(z.string()).optional(),
    }),
    modelRoute: z
      .strictObject({
        provider: z.enum(['openai-codex', 'openai']),
        model: z.string().min(1),
        reasoningEffort: z.string().min(1),
      })
      .nullable(),
  });
  return {
    dispatch,
    dispatchReply: z.union([
      dispatch,
      z.strictObject({ failure: z.enum(['denied', 'unavailable']) }),
    ]),
    prep: dispatch.extend({
      brandMediaGrant: accountBrandMediaGrantReceipt(z).nullable(),
      modelRoute: dispatch.shape.modelRoute.optional(),
    }),
  };
}

export type AccountTurnDispatch = Zod.infer<
  ReturnType<typeof accountTurnContextReceipts>['dispatch']
>;
export type AccountTurnPrep = Zod.infer<
  ReturnType<typeof accountTurnContextReceipts>['prep']
>;
