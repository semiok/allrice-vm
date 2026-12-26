import { randomUUID } from 'node:crypto';
import type { TransactionSql } from 'postgres';
import type { RequestContext } from '@allrice/contracts';
import {
  platformModelApiProviders,
  type PlatformApiModel,
  type PlatformModelApiProvider,
  type PlatformModelApiWrite,
  type PlatformModelRoute,
} from '@allrice/contracts/platform-model-api';
import { getDatabase } from '../core/client.ts';
import { DataAccessError } from '../data.ts';
import { encryptionKey, seal, unseal } from '../mcp-credentials.ts';
import { requireCurrentPlatformAdmin } from '../platform-authority.ts';

const settingsKey = 'platform-model-api:v1';
const credentialRef = (connection: string) =>
  `${settingsKey}:key:${connection}`;
const credentialContext = (connection: string, revision: number) =>
  Buffer.from(`${credentialRef(connection)}:${revision}`);
export const platformModelApiKey = () =>
  encryptionKey(process.env.ALLRICE_MCP_CREDENTIAL_KEY);

type Sql = ReturnType<typeof getDatabase> | TransactionSql;
export interface PlatformApiConnection {
  kind: 'builtin';
  id: PlatformModelApiProvider;
  connectionId: string;
  revision: number;
  keyRevision: number;
  mask: string;
  modelIds: string[] | null;
  models: readonly PlatformApiModel[];
}
interface Settings {
  revision: number;
  providers: PlatformApiConnection[];
  /** Missing is the pre-PR platform default. Null is an explicit cleared default. */
  defaultModel?: PlatformModelRoute | null;
}
interface CredentialRow {
  id: string;
  provider_key?: string;
  secret: { revision: number; envelope: unknown };
}
export type PlatformApiCredential = PlatformApiConnection & { apiKey: string };

export class PlatformModelApiConflict extends Error {}
export class PlatformModelApiInvalid extends Error {
  constructor(
    readonly reason:
      'key' | 'models' | 'default' | 'inactive' | 'credential-unavailable',
  ) {
    super('PLATFORM_MODEL_API_INVALID');
  }
}

export async function readPlatformModelApiSettings(
  sql: Sql = getDatabase(),
): Promise<Settings> {
  const [row] = await sql<{ value: Settings }[]>`
    select value from allrice_runtime_metadata where key=${settingsKey}`;
  return row?.value ?? { revision: 0, providers: [] };
}

/** Lock order after the owning account/employee scope is pinned: settings, then connection. */
export function lockPlatformModelApiSettingsForWrite(sql: TransactionSql) {
  return sql`select pg_advisory_xact_lock(hashtextextended('allrice_runtime_metadata'::regclass::oid::text || ${settingsKey},0))`;
}

export async function lockPlatformModelApiSettings(sql: Sql) {
  const [row] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended('allrice_runtime_metadata'::regclass::oid::text || ${settingsKey},0)) as locked`;
  if (!row?.locked) throw new PlatformModelApiConflict();
}

function decrypt(row: CredentialRow) {
  try {
    return unseal(
      row.secret.envelope,
      platformModelApiKey(),
      credentialContext(row.id, row.secret.revision),
      true,
    );
  } catch {
    return undefined;
  }
}

/** One indexed query for the bounded platform pool. Credentials stay in the host. */
export async function readPlatformApiCredentials(
  settings: Settings,
  sql: Sql = getDatabase(),
  lock = false,
): Promise<PlatformApiCredential[]> {
  if (!settings.providers.length) return [];
  const rows = await sql<CredentialRow[]>`
    select c.id,p.provider_key,s.value as secret
    from allrice_model_connections c
    join allrice_model_providers p on p.id=c.provider_id
    join allrice_runtime_metadata s on s.key=c.credential_reference and s.key=${settingsKey + ':key:'} || c.id::text
    where c.id=any(${settings.providers.map(({ connectionId }) => connectionId)}::uuid[])
      and c.scope='platform' and c.status='ready' and c.base_url is null and p.enabled and p.auth_mode='api_key'
      and not exists (select 1 from allrice_provider_circuit_breakers b where b.connection_id=c.id and b.kill_switch)
    ${lock ? sql`order by c.id for share of c,p,s nowait` : sql``}`;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return settings.providers.flatMap((connection) => {
    const row = byId.get(connection.connectionId);
    const apiKey =
      row?.provider_key === `platform-api-${connection.id}` &&
      row.secret.revision === connection.keyRevision
        ? decrypt(row)
        : undefined;
    return apiKey ? [{ ...connection, apiKey }] : [];
  });
}

export async function readPlatformApiCredentialForProbe(
  context: RequestContext,
  provider: PlatformModelApiProvider,
  sql: Sql = getDatabase(),
) {
  await requireCurrentPlatformAdmin(context, sql, false);
  const settings = await readPlatformModelApiSettings(sql);
  const connection = settings.providers.find(({ id }) => id === provider);
  if (!connection) return;
  const [row] = await sql<CredentialRow[]>`
    select ${connection.connectionId}::uuid as id,value as secret
    from allrice_runtime_metadata where key=${credentialRef(connection.connectionId)}`;
  return row?.secret.revision === connection.keyRevision
    ? decrypt(row)
    : undefined;
}

export const platformApiModelsInScope = ({
  models,
  modelIds,
}: PlatformApiConnection) =>
  modelIds === null ? models : models.filter(({ id }) => modelIds.includes(id));

export function platformModelSupportsEffort(
  model: PlatformApiModel,
  effort: string | undefined,
) {
  return (
    effort === undefined ||
    model.reasoning?.efforts.some(({ id }) => id === effort) === true
  );
}

async function createConnection(
  tx: TransactionSql,
  id: PlatformModelApiProvider,
) {
  const providerKey = `platform-api-${id}`;
  const label = platformModelApiProviders[id];
  let [provider] = await tx<{ id: string }[]>`
    select id from allrice_model_providers where provider_key=${providerKey}`;
  if (!provider) {
    [provider] = await tx<{ id: string }[]>`
      insert into allrice_model_providers(id,provider_key,name,harness,auth_mode)
      values (${randomUUID()},${providerKey},${label},'dsh','api_key') returning id`;
  }
  if (!provider) throw new PlatformModelApiConflict();
  const idForConnection = randomUUID();
  await tx`insert into allrice_model_connections(id,provider_id,scope,name,credential_reference)
    values (${idForConnection},${provider.id},'platform',${`${label} · ${idForConnection}`},${credentialRef(idForConnection)})`;
  return idForConnection;
}

async function saveProvider(
  tx: TransactionSql,
  state: Settings,
  input: Extract<PlatformModelApiWrite, { action: 'save' }>,
  models: readonly PlatformApiModel[],
) {
  const previous = state.providers.find((row) => row.id === input.provider);
  if (
    !models.length ||
    (input.modelIds &&
      (new Set(input.modelIds).size !== input.modelIds.length ||
        input.modelIds.some((id) => !models.some((model) => model.id === id))))
  )
    throw new PlatformModelApiInvalid('models');
  if (state.defaultModel?.provider === input.provider) {
    const selected = models.find(({ id }) => id === state.defaultModel?.model);
    if (
      !selected ||
      (input.modelIds && !input.modelIds.includes(selected.id)) ||
      !platformModelSupportsEffort(selected, state.defaultModel.reasoningEffort)
    )
      throw new PlatformModelApiInvalid('default');
  }
  if (!previous && !input.apiKey) throw new PlatformModelApiInvalid('key');
  const connectionId =
    previous?.connectionId ?? (await createConnection(tx, input.provider));
  if (previous && !input.apiKey) {
    const [stored] = await tx<CredentialRow[]>`
      select ${connectionId}::uuid as id,value as secret
      from allrice_runtime_metadata where key=${credentialRef(connectionId)} for share`;
    if (
      !stored ||
      stored.secret.revision !== previous.keyRevision ||
      !decrypt(stored)
    )
      throw new PlatformModelApiInvalid('key');
  }
  let mask = previous?.mask ?? '••••';
  if (input.apiKey) {
    const revision = state.revision + 1;
    let envelope;
    try {
      envelope = seal(
        input.apiKey,
        platformModelApiKey(),
        credentialContext(connectionId, revision),
        true,
      );
    } catch {
      throw new PlatformModelApiInvalid('credential-unavailable');
    }
    const secret = { revision, envelope };
    await tx`insert into allrice_runtime_metadata(key,value) values (${credentialRef(connectionId)},${tx.json(secret)})
      on conflict (key) do update set value=excluded.value,updated_at=clock_timestamp()`;
    mask = input.apiKey.length > 8 ? `••••${input.apiKey.slice(-4)}` : '••••';
  }
  const next: PlatformApiConnection = {
    kind: 'builtin',
    id: input.provider,
    connectionId,
    revision: state.revision + 1,
    keyRevision: input.apiKey ? state.revision + 1 : previous!.keyRevision,
    mask,
    modelIds: input.modelIds,
    models,
  };
  state.providers = previous
    ? state.providers.map((row) => (row === previous ? next : row))
    : [...state.providers, next];
}

async function deleteProvider(
  tx: TransactionSql,
  state: Settings,
  provider: PlatformModelApiProvider,
) {
  const previous = state.providers.find((row) => row.id === provider);
  if (!previous) throw new DataAccessError('not_found');
  await tx`update allrice_model_connections set status='disabled',credential_reference=null,updated_at=now()
    where id=${previous.connectionId}`;
  await tx`delete from allrice_runtime_metadata where key=${credentialRef(previous.connectionId)}`;
  state.providers = state.providers.filter((row) => row !== previous);
  if (state.defaultModel?.provider === provider) state.defaultModel = null;
}

export async function readPlatformCodexWorkModelIds(
  sql: Sql = getDatabase(),
  lock = false,
) {
  const models = await sql<{ model: string }[]>`
    select m.model from allrice_platform_model_settings s
    join allrice_model_connections c on c.id::text=s.configuration->>'connectionId'
    join allrice_model_providers p on p.id=c.provider_id
    join allrice_model_catalog_entries m on m.provider_id=p.id and m.enabled
    join allrice_codex_subscriptions sub on sub.enabled
    join allrice_provider_status auth on auth.provider='codex' and auth.subscription_slot=sub.slot
    where s.singleton and c.scope='platform' and c.status='ready' and p.enabled and p.auth_mode='chatgpt_subscription'
      and p.provider_key in ('codex','openai-codex') and c.credential_reference='deployment:codex-default'
      and c.base_url is null and auth.status='connected'
      and not exists (select 1 from allrice_provider_circuit_breakers b where b.connection_id=c.id and b.kill_switch)
    ${lock ? sql`for share of s,c,p,m,sub,auth nowait` : sql``}`;
  return models.map(({ model }) => model);
}

async function saveDefault(
  tx: TransactionSql,
  state: Settings,
  selected: PlatformModelRoute,
  models: readonly PlatformApiModel[],
) {
  const model = models.find((row) => row.id === selected.model);
  if (!model || !platformModelSupportsEffort(model, selected.reasoningEffort))
    throw new PlatformModelApiInvalid('models');
  if (selected.provider === 'openai-codex') {
    const allowed = await readPlatformCodexWorkModelIds(tx, true);
    if (!allowed.includes(model.id))
      throw new PlatformModelApiInvalid('inactive');
  } else {
    const provider = state.providers.find(
      (row) => row.id === selected.provider,
    );
    if (
      !provider ||
      (provider.modelIds && !provider.modelIds.includes(model.id))
    )
      throw new PlatformModelApiInvalid('inactive');
    const ready = await readPlatformApiCredentials(
      { ...state, providers: [provider] },
      tx,
      true,
    );
    if (!ready.length) throw new PlatformModelApiInvalid('inactive');
  }
  state.defaultModel = selected;
}

/** Model capabilities passed here were resolved by the server's DSH adapter.
 * Probe requests never enter this transaction. Any stale form loses the write. */
export async function writePlatformModelApiSettings(
  context: RequestContext,
  input: PlatformModelApiWrite,
  models: readonly PlatformApiModel[],
  db = getDatabase(),
) {
  await db.begin(async (tx) => {
    const actor = await requireCurrentPlatformAdmin(context, tx);
    await lockPlatformModelApiSettingsForWrite(tx);
    const state = await readPlatformModelApiSettings(tx);
    if (state.revision !== input.revision) throw new PlatformModelApiConflict();
    switch (input.action) {
      case 'save':
        await saveProvider(tx, state, input, models);
        break;
      case 'delete':
        await deleteProvider(tx, state, input.provider);
        break;
      case 'default':
        await saveDefault(tx, state, input.selection, models);
        break;
    }
    const revision = state.revision + 1;
    await tx`insert into allrice_runtime_metadata(key,value) values (${settingsKey},${JSON.stringify({ ...state, revision })}::text::jsonb)
      on conflict (key) do update set value=excluded.value,updated_at=clock_timestamp()`;
    await tx`insert into allrice_audit_events(organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values (${context.organizationId},${context.workspaceId},${actor},${`platform_model_api.${input.action}`},'platform_model_api',${context.workspaceId},'recorded','platform_admin',${context.requestId},${tx.json({ revision, provider: input.action === 'default' ? input.selection.provider : input.provider })})`;
  });
}
