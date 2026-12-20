import { requestsBrandMedia } from '@allrice/contracts';
import type { z as Zod } from 'zod';

export function accountBrandMediaGrantReceipt(z: typeof Zod) {
  return z.strictObject({
    grant: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/u)
      .nullable(),
    aiRoot: z.literal(true).optional(),
    unconfirmed: z.literal(true).optional(),
  });
}

export type AccountBrandMediaGrantReceipt = Zod.infer<
  ReturnType<typeof accountBrandMediaGrantReceipt>
>;

/** Nomination only. The Host reads this from the current admitted prompt
 * and still checks the employee's live binding before offering the tools. */
export function brandMediaTurnSource(
  input: Record<string, unknown> | undefined,
) {
  if (!input) return;
  if (input.brandMediaAi !== undefined) return 'page-action';
  const { request } = input;
  if (!request || typeof request !== 'object' || !('content' in request))
    return;
  const { content } = request;
  if (
    Array.isArray(content) &&
    content.some(
      (part) =>
        part?.type === 'text' &&
        typeof part.text === 'string' &&
        requestsBrandMedia(part.text),
    )
  )
    return 'read';
}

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

export { canTransferProtectedReply } from './capability-policy.js';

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
