import type { z as Zod } from 'zod';

export function accountMetadataSchemas(z: typeof Zod) {
  const address = z.strictObject({
    id: z.string().min(1).max(256),
    operationId: z.uuid(),
  });

  const admitted = address.extend({
    loginExpiresAt: z.int().positive().optional(),
  });
  const write = z.union([
    admitted.extend({ title: z.string() }),
    admitted.extend({
      archived: z.boolean(),
      stopActivity: z.boolean(),
    }),
  ]);

  const receipt = z.discriminatedUnion('state', [
    z.strictObject({
      state: z.literal('written'),
      value: z.union([
        z.strictObject({ title: z.string(), seq: z.int().nonnegative() }),
        z.strictObject({ archived: z.boolean() }),
      ]),
    }),
    z.strictObject({
      state: z.literal('rejected'),
      error: z.object({
        code: z.string(),
        message: z.string(),
        details: z.record(z.string(), z.unknown()),
      }),
    }),
    z.strictObject({ state: z.enum(['missing', 'busy']) }),
    z.strictObject({ state: z.literal('unprojected'), operationId: z.uuid() }),
  ]);

  return { address, write, receipt };
}

type Schemas = ReturnType<typeof accountMetadataSchemas>;
export type AccountMetadataReceipt = Zod.infer<Schemas['receipt']>;
export type AccountMetadataWrite = Zod.infer<Schemas['write']>;
