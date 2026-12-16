import type { z as Zod } from 'zod';
import { managedCarrierOffer } from './managed-carrier-wire.js';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';
import {
  accountPickerReceipt,
  accountSelectedModelReceipt,
} from './model-wire.js';
import { dEntryEmployeeSessionSchemas } from './session-binding-wire.js';

export const accountTurnProtocolUnconfirmed = Symbol(
  'account turn protocol unconfirmed',
);
export const accountTurnProtocolHeader = 'x-allrice-account-turn-protocol';
export const accountTurnBindingPending = { status: 'binding_pending' } as const;
export type AccountTurnBindingPending = typeof accountTurnBindingPending;
export const accountTurnPreparationCapability = 'turn-prep-v1';
export const accountTurnPreparationV2 = 'turn-prep-v2';
export const accountStageTurnPreparation = 'stage-turn-prep';
export const accountDiscardTurnPreparation = 'discard-turn-prep-v2';

export function accountTurnContextCommands(z: typeof Zod) {
  const id = z.string().min(1).max(256);
  return [
    z.strictObject({
      command: z.literal('read-turn-prep'),
      generation: z.uuid(),
      args: z.strictObject({
        id,
        brandMedia: z.boolean(),
        model: z.boolean(),
        picker: z.literal(true).optional(),
      }),
    }),
    z.strictObject({
      command: z.literal('read-turn-dispatch'),
      generation: z.uuid(),
      args: z
        .strictObject({
          id,
          model: z.boolean(),
          picker: z.literal(true).optional(),
          claim: z
            .strictObject({ scopeId: z.uuid(), requestId: id })
            .optional(),
        })
        .refine(
          ({ claim, model, picker }) => !claim || (!model && picker === true),
        ),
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
    picker: accountPickerReceipt(z).optional(),
  });
  const team = {
    rootSessionId: z.string().min(1).max(256),
    preferenceRevision: z.int().nonnegative(),
  };
  const prep = dispatch.extend({
    teamIntent: z
      .discriminatedUnion('enabled', [
        z.strictObject({
          ...team,
          enabled: z.literal(true),
          grantEpoch: z.uuid(),
        }),
        z.strictObject({
          ...team,
          enabled: z.literal(false),
          grantEpoch: z.uuid().optional(),
        }),
      ])
      .optional(),
    sessionBinding: sessionBinding.extend({
      vocational: z.array(z.string()).optional(),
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

export function accountTurnPreparationWire(z: typeof Zod) {
  const id = z.string().min(1).max(256);
  const locator = z.strictObject({
    sessionId: id,
    scopeId: z.uuid(),
    requestId: id,
  });
  const preparation = accountTurnContextReceipts(z).prep;
  const fixed = z.strictObject({
    locator,
    preparation: preparation.extend({ modelRoute: z.null() }),
  });
  const selectable = z.strictObject({
    locator,
    preparation,
    authority: z.strictObject({
      carrier: managedCarrierOffer(z),
      taskId: z.uuid(),
      loginSessionId: z.uuid(),
      employeeRevision: z.int().nonnegative(),
      employeeVersionId: z.uuid(),
      route: accountPickerReceipt(z).nullable(),
    }),
  });
  return {
    proof: z.object({
      turnPreparation: z
        .enum([accountTurnPreparationCapability, accountTurnPreparationV2])
        .optional(),
    }),
    candidate: z.union([fixed, selectable]),
    locator,
    staged: z.strictObject({ scopeId: z.uuid(), staged: z.boolean() }),
  };
}

export type AccountTurnCandidate = Zod.infer<
  ReturnType<typeof accountTurnPreparationWire>['candidate']
>;
export type AccountTurnLocator = AccountTurnCandidate['locator'];
export type AccountTurnNativeReceipt = AccountTurnLocator & {
  messageId: string;
  turn: number;
  sequence: number;
};
