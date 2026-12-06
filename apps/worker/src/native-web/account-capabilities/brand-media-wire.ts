import type { z as Zod } from 'zod';

export function accountBrandMediaGrantReceipt(z: typeof Zod) {
  return z.strictObject({
    grant: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .nullable(),
    aiRoot: z.literal(true).optional(),
  });
}

export type AccountBrandMediaGrantReceipt = Zod.infer<
  ReturnType<typeof accountBrandMediaGrantReceipt>
>;
