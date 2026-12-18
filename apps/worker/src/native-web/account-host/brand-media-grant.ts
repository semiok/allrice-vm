import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import {
  isAccountBrandMediaAiRoot,
  readAccountBrandMediaGrant,
} from '@allrice/database';
import type { AccountBrandMediaGrantReceipt } from '../account-capabilities/brand-media-wire.js';
import { denied } from './state.js';

export async function readGuestBrandMediaGrant(
  tx: Parameters<typeof readAccountBrandMediaGrant>[0],
  binding: DEntryEmployeeSessionBinding,
  occurrence?: { ordinaryRoot: true },
): Promise<AccountBrandMediaGrantReceipt> {
  if (binding.parentNativeSessionId !== null) throw denied();
  const grant = await readAccountBrandMediaGrant(tx, binding);
  const aiRoot =
    !occurrence?.ordinaryRoot && (await isAccountBrandMediaAiRoot(tx, binding));
  return { grant, ...(aiRoot && { aiRoot: true }) };
}
