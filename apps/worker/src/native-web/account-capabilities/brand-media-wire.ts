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

// These identifiers are also stored in existing native journals.
export const brandMediaContextName = 'allrice:brand-media';
export const historicalBrandSkill =
  'allrice-managed-brand-media-read-only-application-instructions-v1';
export const historicalBrandReader = 'workspace_brand_media_read';
export const historicalBrandTools = [
  historicalBrandReader,
  'workspace_brand_media_candidates',
  'workspace_brand_media_article_submit',
  'mcp__allrice__brand_media_complete',
] as const;

export function canTransferProtectedReply(name: string) {
  return (
    name === 'web_search' ||
    name === 'schedule_create' ||
    name === 'schedule_edit' ||
    name === 'schedule_update'
  );
}

export function hasSkillName(args: unknown, skillName: string) {
  return (
    typeof args === 'object' &&
    args !== null &&
    'name' in args &&
    args.name === skillName
  );
}

export function isBrandSkillCall(
  name: string,
  args: string,
  skillName: string,
) {
  if (name !== 'skill') return false;
  try {
    return hasSkillName(JSON.parse(args), skillName);
  } catch {
    return false;
  }
}
