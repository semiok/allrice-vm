import type { z as Zod } from 'zod';

export const DEntryDelegationToolName = 'delegate_to_colleague';
export const DEntryDelegationReturnTextLimit = 12_000;

export const dEntryMemberCancelRecord = 'plugin:allrice/member-task-cancel';
export type DEntryMemberCancelRecord = Readonly<{
  attemptId: string;
  messageId: string;
  turnStart: number;
}>;

/** The account Guest supplies the Zod instance from its sealed DSH profile. */
export function createDEntryDelegationToolInput(z: typeof Zod) {
  const omitted = z
    .null()
    .optional()
    .transform(() => undefined);
  return z.discriminatedUnion('operation', [
    z.strictObject({
      operation: z.literal('list'),
      employeeInstanceId: omitted,
      instructions: omitted,
    }),
    z.strictObject({
      operation: z.literal('delegate'),
      employeeInstanceId: z.uuid(),
      instructions: z.string().trim().min(1).max(1000),
    }),
  ]);
}
