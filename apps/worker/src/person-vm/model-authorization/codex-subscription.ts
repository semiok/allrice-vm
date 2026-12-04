import { createDedicatedDatabase, getDatabase } from '@allrice/database';
import { ModelGatewayError } from '@allrice/model-gateway';
import type { BusinessTransaction } from '../production-dentry-business.js';

function readSubscription(tx: BusinessTransaction, connectionId: string) {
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
  const source = database ?? getDatabase();
  if (source.shortRead) {
    const [selected] = await source.shortRead(signal, (tx) =>
      readSubscription(tx, connectionId),
    );
    if (!selected) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    return selected;
  }

  // An independently supplied client may have no reader port. Its
  // dedicated lookup still owns its cancellation and disposal.
  const active = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const sql = createDedicatedDatabase(source);
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= sql.end({ timeout: 0 }));
  const cancel = () => void close().catch(() => {});
  active.addEventListener('abort', cancel, { once: true });
  try {
    active.throwIfAborted();
    const [selected] = await sql.begin('read only', async (tx) => {
      active.throwIfAborted();
      await tx`set local statement_timeout = '3000ms'`;
      active.throwIfAborted();
      return readSubscription(tx, connectionId);
    });
    active.throwIfAborted();
    if (!selected) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    return selected;
  } catch (error) {
    active.throwIfAborted();
    throw error;
  } finally {
    active.removeEventListener('abort', cancel);
    await close();
  }
}
