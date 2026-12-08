import { getDatabase, withDatabaseShortRead } from '@allrice/database';
import { ModelGatewayError } from '@allrice/model-gateway';
import type { BusinessTransaction } from '../production-dentry-business.js';

export type ReadModelRouteSnapshot = <T>(
  signal: AbortSignal,
  read: (tx: BusinessTransaction, signal: AbortSignal) => Promise<T>,
) => Promise<T>;

export function readSubscription(
  tx: BusinessTransaction,
  connectionId: string,
) {
  return tx<{ slot: 1 | 2; revision: string }[]>`
    select slot, extract(epoch from updated_at)::text as revision
    from allrice_codex_subscriptions
    where enabled and exists (
      select 1
      from allrice_model_connections c
      join allrice_model_providers p on p.id=c.provider_id
      where c.id=${connectionId} and c.scope='platform'
        and c.credential_reference='deployment:codex-default' and c.base_url is null
        and c.status='ready' and p.enabled
        and p.provider_key in ('codex','openai-codex') and p.auth_mode='chatgpt_subscription'
    )
  `;
}

export async function readSelectedSubscription(
  connectionId: string,
  signal: AbortSignal,
  database?: ReturnType<typeof getDatabase>,
) {
  signal.throwIfAborted();
  const [selected] = await withDatabaseShortRead(
    signal,
    (tx) => readSubscription(tx, connectionId),
    database ?? getDatabase(),
  );
  if (!selected) throw new ModelGatewayError('AUTHORIZATION_DENIED');
  return selected;
}
