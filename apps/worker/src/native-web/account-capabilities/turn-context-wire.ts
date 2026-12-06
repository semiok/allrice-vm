import type { z as Zod } from 'zod';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';
import { accountSelectedModelReceipt } from './model-wire.js';
import { dEntryEmployeeSessionSchemas } from './session-binding-wire.js';

export const accountTurnProtocolUnconfirmed = Symbol(
  'account turn protocol unconfirmed',
);
export const accountTurnProtocolHeader = 'x-allrice-account-turn-protocol';
export const accountTurnBindingPending = { status: 'binding_pending' } as const;
export type AccountTurnBindingPending = typeof accountTurnBindingPending;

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
  const { binding } = dEntryEmployeeSessionSchemas(z);
  const sessionBinding = z.strictObject({
    binding: binding.extend({ parentNativeSessionId: z.null() }),
    peerEmployeeIds: z.array(z.uuid()),
  });
  const dispatch = z.strictObject({
    sessionBinding,
    modelRoute: accountSelectedModelReceipt(z).nullable(),
  });
  const prep = dispatch.extend({
    sessionBinding: sessionBinding.extend({
      vocational: z.array(z.string()).default([]),
    }),
    brandMediaGrant: accountBrandMediaGrantReceipt(z).nullable(),
  });
  const pending = z.strictObject({
    status: z.literal(accountTurnBindingPending.status),
  });
  return {
    dispatch,
    dispatchReply: z.union([dispatch, pending]),
    prep,
    prepReply: z.union([prep, pending]),
  };
}

export type AccountTurnDispatch = Zod.infer<
  ReturnType<typeof accountTurnContextReceipts>['dispatch']
>;
export type AccountTurnPrep = Zod.infer<
  ReturnType<typeof accountTurnContextReceipts>['prep']
>;
