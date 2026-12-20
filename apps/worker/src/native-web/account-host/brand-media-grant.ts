import {
  requestsBrandMedia,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  isAccountBrandMediaAiRoot,
  readAccountBrandMediaGrant,
} from '@allrice/database';
import type { AccountBrandMediaGrantReceipt } from '../account-capabilities/brand-media-wire.js';
import { denied } from './state.js';

export async function readGuestBrandMediaGrant(
  tx: Parameters<typeof readAccountBrandMediaGrant>[0],
  binding: DEntryEmployeeSessionBinding,
  occurrence?: { aiRoot: true } | { ordinaryRoot: true },
): Promise<AccountBrandMediaGrantReceipt> {
  if (binding.parentNativeSessionId !== null) throw denied();
  const grant = await readAccountBrandMediaGrant(tx, binding);
  const aiRoot = occurrence
    ? 'aiRoot' in occurrence
    : await isAccountBrandMediaAiRoot(tx, binding);
  return { grant, ...(aiRoot && { aiRoot: true }) };
}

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
