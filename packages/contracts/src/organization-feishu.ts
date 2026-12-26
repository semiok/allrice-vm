import { z } from 'zod';

const revision = z.int().nonnegative().max(2_147_483_647);
export const OrganizationFeishuAppSchema = z.strictObject({
  appId: z.string().nullable(),
  enabled: z.boolean(),
  revision,
});
export type OrganizationFeishuApp = z.infer<typeof OrganizationFeishuAppSchema>;

export const OrganizationFeishuChangeSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('credentials'),
    expectedRevision: revision,
    appId: z
      .string()
      .trim()
      .max(128)
      .regex(/^cli_[A-Za-z0-9]+$/),
    appSecret: z.string().trim().min(1).max(512).regex(/^\S+$/),
  }),
  z.strictObject({
    action: z.literal('enabled'),
    expectedRevision: revision,
    enabled: z.boolean(),
  }),
]);
export type OrganizationFeishuChange = z.infer<
  typeof OrganizationFeishuChangeSchema
>;
