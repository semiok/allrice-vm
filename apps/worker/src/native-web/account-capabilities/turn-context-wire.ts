import type { z as Zod } from 'zod';
import { accountBrandMediaGrantReceipt } from './brand-media-wire.js';
import { accountSelectedModelReceipt } from './model-wire.js';
import { dEntryEmployeeSessionSchemas } from './session-binding-wire.js';

export const accountLegacyTurnProtocol = Symbol('account legacy turn protocol');
export const accountTurnPrepFallback = 'turn-prep-fallback';
export const accountTurnClockHeader = 'x-allrice-account-turn-clock';

export function parseAccountTurnClock(header: string | null) {
  const parts = header?.split(';') ?? [];
  const [clock, received, modelStarted] = parts;
  if (
    (parts.length !== 2 && parts.length !== 3) ||
    !clock ||
    !/^[0-9a-f-]{36}$/u.test(clock) ||
    !received ||
    !/^\d+$/u.test(received) ||
    (modelStarted !== undefined && !/^\d+$/u.test(modelStarted))
  )
    return undefined;
  const receivedAt = Number(received);
  const modelStartedAt =
    modelStarted === undefined ? undefined : Number(modelStarted);
  if (
    !Number.isSafeInteger(receivedAt) ||
    (modelStartedAt !== undefined && !Number.isSafeInteger(modelStartedAt))
  )
    return undefined;
  return { clock, receivedAt, modelStartedAt };
}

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
  return {
    dispatch,
    dispatchReply: z.union([
      dispatch,
      z.strictObject({ failure: z.enum(['denied', 'unavailable']) }),
    ]),
    prep: dispatch.extend({
      sessionBinding: sessionBinding.extend({
        vocational: z.array(z.string()).optional(),
      }),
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
