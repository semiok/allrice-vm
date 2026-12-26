import {
  ModelEffortIdSchema,
  PLATFORM_MODEL_DEFAULT_EFFORT,
  PlatformModelApiProviderSchema,
} from '@allrice/contracts/platform-model-api';
import {
  lockPlatformModelApiSettings,
  PlatformModelApiConflict,
  platformApiModelsInScope,
  readPlatformApiCredentials,
  readPlatformModelApiSettings,
} from './providers/platform-model-api.ts';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  PLATFORM_WORK_MODELS,
  PlatformModelConfigurationSchema,
  sameDEntryEmployeeSessionTarget,
  type ContentPrincipal,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { lockNativeMemoryCodexDispatch } from './employee-memory-runtime.ts';
import {
  assertDEntryAccountHostWriter,
  capDEntryAccountWriteTransaction,
  withDEntryAccountDispatchPin,
} from './d-entry-account-host.ts';
import { withDedicatedCallerWriter } from './business-runtime/caller-transaction.ts';
import {
  readDEntryEmployeeSessionRoot,
  withDEntryEmployeeSessionAuthority,
} from './d-entry-employee-session.ts';

const effort = PlatformModelConfigurationSchema.shape.reasoningEffort;
const model = z.enum(PLATFORM_WORK_MODELS);
type Sql = ReturnType<typeof getDatabase> | TransactionSql;
type ReadLockedPrincipal = () => Promise<ContentPrincipal | null>;
type ModelThread = Pick<
  DEntryEmployeeSessionBinding,
  | 'threadId'
  | 'organizationId'
  | 'personId'
  | 'workspaceId'
  | 'employeeInstanceId'
>;
type ModelEmployee = Omit<ModelThread, 'threadId'> & {
  employeeVersionId: string;
};
const deny = () => new DataAccessError('authorization_denied');

export const DEntryAccountModelChoiceSchema = z.union([
  z.strictObject({
    provider: z.literal('openai-codex'),
    model,
    reasoningEffort: effort,
  }),
  z.strictObject({
    provider: z.literal(ACCOUNT_OPENAI_SOL_HIGH.provider),
    model: z.literal(ACCOUNT_OPENAI_SOL_HIGH.model),
    reasoningEffort: z.literal(ACCOUNT_OPENAI_SOL_HIGH.reasoningEffort),
  }),
  z.strictObject({
    provider: PlatformModelApiProviderSchema,
    model: z.string().min(1).max(200),
    reasoningEffort: ModelEffortIdSchema,
  }),
]);
export type DEntryAccountModelChoice = z.infer<
  typeof DEntryAccountModelChoiceSchema
>;

export type DEntryAccountModelOption = {
  connectionId: string;
  provider: DEntryAccountModelChoice['provider'];
  model: string;
  label?: string;
  efforts: string[];
  defaultEffort?: string;
  explicitPolicy: boolean;
  platformDefault?: boolean;
  platformDefaultConfigured?: boolean;
  credentialRevision?: number;
};

export class DEntryAccountModelPolicyBusy extends Error {
  constructor() {
    super('D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY');
  }
}

/** Same platform connection as the 4.0 work model. Only ready, enabled pool
 * rows on this connection can be picked. Archive-only models stay excluded. */
export async function readDEntryAccountModelPool(
  target: ModelThread | ModelEmployee,
  sql: Sql = getDatabase(),
  lock = false,
  openAiSolHigh = false,
  route?: { provider: string; model: string },
): Promise<DEntryAccountModelOption[]> {
  const [employee] =
    'threadId' in target
      ? await sql<{ id: string }[]>`
    select a.employee_id as id
    from allrice_chat_sessions t
    join allrice_employee_assignments a on a.id=t.employee_assignment_id
      and a.organization_id=t.organization_id and a.workspace_id=t.workspace_id
    where t.id=${target.threadId} and t.organization_id=${target.organizationId}
      and t.workspace_id=${target.workspaceId} and t.owner_id=${target.personId}
      and t.employee_instance_id=${target.employeeInstanceId} and t.archived_at is null
      and t.visibility='private' and t.execution_generation='4.0'`
      : await sql<{ id: string }[]>`
    select a.employee_id as id
    from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
      and a.user_id=i.owner_id and a.active
    where i.id=${target.employeeInstanceId} and i.organization_id=${target.organizationId}
      and i.workspace_id=${target.workspaceId} and i.owner_id=${target.personId}
      and i.archived_at is null and a.employee_version_id=${target.employeeVersionId}`;
  if (!employee) throw deny();
  if (lock) {
    const [gate] = await sql<{ locked: boolean }[]>`
      select pg_try_advisory_xact_lock_shared(hashtextextended(${'employee-model-policy:' + employee.id},0)) as locked`;
    if (!gate?.locked) throw new DEntryAccountModelPolicyBusy();
  }
  // Default bookkeeping rows created after 0267 have explicit provenance.
  // Existing rows with uncertain provenance retain their restrictions.
  const [grant] = await sql<
    {
      connection_id: string;
      model_catalog_entry_id: string;
      reasoning_effort: string;
    }[]
  >`select p.connection_id,p.model_catalog_entry_id,p.reasoning_effort
    from allrice_employee_model_policies p
    where p.employee_id=${employee.id} and p.organization_id=${target.organizationId}
      and p.workspace_id=${target.workspaceId}
      and not p.implicit_default`;
  if (lock) {
    try {
      await lockPlatformModelApiSettings(sql);
    } catch (error) {
      if (error instanceof PlatformModelApiConflict)
        throw new DEntryAccountModelPolicyBusy();
      throw error;
    }
  }
  const platform = await readPlatformModelApiSettings(sql);
  const sameDefault = (provider: string, modelId: string) =>
    platform.defaultModel?.provider === provider &&
    platform.defaultModel.model === modelId;
  // A fallback target is authorized only after a qualifying failure.
  const rows =
    route && route.provider !== 'openai-codex'
      ? []
      : await sql<
          {
            connection_id: string;
            entry_id: string;
            model: string;
            default_effort: unknown;
            efforts: unknown;
          }[]
        >`
    select c.id as connection_id,m.id as entry_id,m.model,m.reasoning_efforts as efforts,
      m.default_reasoning_effort as default_effort
    from allrice_platform_model_settings p
    join allrice_model_connections c on c.id::text=p.configuration->>'connectionId'
    join allrice_model_providers v on v.id=c.provider_id
    join allrice_model_catalog_entries m on m.provider_id=v.id
    where p.singleton and c.scope='platform' and c.status='ready'
      and c.credential_reference='deployment:codex-default' and c.base_url is null
      and v.enabled and v.provider_key in ('codex','openai-codex')
      and v.auth_mode='chatgpt_subscription' and m.enabled
      and m.model=any(${[...PLATFORM_WORK_MODELS]}::text[])
      ${route ? sql`and m.model=${route.model}` : sql``}
      and not exists (select 1 from allrice_provider_circuit_breakers b where b.connection_id=c.id and b.kill_switch)
      and exists (select 1 from allrice_codex_subscriptions where enabled
        ${lock ? sql`for share nowait` : sql``})
    order by m.model
    ${lock ? sql`for share of p,c,v,m nowait` : sql``}`;
  const choices: DEntryAccountModelOption[] = rows.map((row) => {
    const efforts = z.array(z.string()).parse(row.efforts);
    const available = effort.options.filter(
      (value) =>
        efforts.includes(value) &&
        (!grant ||
          (grant.connection_id === row.connection_id &&
            grant.model_catalog_entry_id === row.entry_id &&
            grant.reasoning_effort === value)),
    );
    const preferred = effort.safeParse(row.default_effort);
    return {
      connectionId: row.connection_id,
      provider: 'openai-codex' as const,
      model: model.parse(row.model),
      efforts: available,
      explicitPolicy: Boolean(grant),
      platformDefault: sameDefault('openai-codex', row.model),
      platformDefaultConfigured: platform.defaultModel !== undefined,
      defaultEffort:
        sameDefault('openai-codex', row.model) &&
        platform.defaultModel?.reasoningEffort &&
        available.some(
          (value) => value === platform.defaultModel?.reasoningEffort,
        )
          ? platform.defaultModel.reasoningEffort
          : preferred.success && available.includes(preferred.data)
            ? preferred.data
            : available[0],
    };
  });
  // Policies with explicit provenance still bound the employee's route.
  if (grant) return choices;
  for (const connection of await readPlatformApiCredentials(
    platform,
    sql,
    lock,
  )) {
    if (route && route.provider !== connection.id) continue;
    for (const entry of platformApiModelsInScope(connection)) {
      if (route && route.model !== entry.id) continue;
      const levels = entry.reasoning?.efforts.map(({ id }) => id) ?? [];
      const defaultEffort =
        entry.reasoning?.defaultEffort ?? PLATFORM_MODEL_DEFAULT_EFFORT;
      const isDefault = sameDefault(connection.id, entry.id);
      choices.push({
        connectionId: connection.connectionId,
        provider: connection.id,
        model: entry.id,
        label: entry.name,
        efforts: [...new Set([...levels, defaultEffort])],
        defaultEffort: isDefault
          ? (platform.defaultModel?.reasoningEffort ?? defaultEffort)
          : defaultEffort,
        explicitPolicy: false,
        platformDefault: isDefault,
        platformDefaultConfigured: platform.defaultModel !== undefined,
        credentialRevision: connection.revision,
      });
    }
  }
  if (!openAiSolHigh || (route && route.provider !== 'openai')) return choices;
  const api = ACCOUNT_OPENAI_SOL_HIGH;
  const [official] = await sql`
    select c.id from allrice_model_connections c
    join allrice_model_providers v on v.id=c.provider_id
    join allrice_model_catalog_entries m on m.provider_id=v.id
    where c.id=${api.connectionId} and c.scope='platform' and c.status='ready'
      and c.credential_reference='deployment:openai-account-responses' and c.base_url is null
      and v.enabled and v.provider_key=${api.providerKey} and v.auth_mode='api_key'
      and m.enabled and m.model=${api.model} and m.reasoning_efforts ? ${api.reasoningEffort}
    ${lock ? sql`for share of c,v,m nowait` : sql``}`;
  return official
    ? [
        ...choices,
        {
          connectionId: api.connectionId,
          provider: api.provider,
          model: api.model,
          efforts: [api.reasoningEffort] as (typeof effort.options)[number][],
          explicitPolicy: false,
          defaultEffort: api.reasoningEffort,
        },
      ]
    : choices;
}

export async function readDEntryAccountModelSelection(
  target: ModelThread | ModelEmployee,
  sql: Sql = getDatabase(),
  lock = false,
) {
  type Row = {
    connection_id: string;
    model: string;
    effort: string;
    revision: number;
    provider_key: string;
  };
  const [row] =
    'threadId' in target
      ? await sql<Row[]>`
    select m.connection_id,m.model,m.effort,m.revision,p.provider_key
    from allrice_d_entry_account_model_selections m
    join allrice_model_connections c on c.id=m.connection_id
    join allrice_model_providers p on p.id=c.provider_id
    join allrice_chat_sessions t on t.employee_instance_id=m.employee_instance_id
      and t.organization_id=m.organization_id and t.workspace_id=m.workspace_id and t.owner_id=m.person_id
    where t.id=${target.threadId} and t.organization_id=${target.organizationId}
      and t.owner_id=${target.personId} and t.workspace_id=${target.workspaceId}
      and t.employee_instance_id=${target.employeeInstanceId} and t.archived_at is null
      and t.visibility='private' and t.execution_generation='4.0'
    ${lock ? sql`for share of m nowait` : sql``}`
      : await sql<Row[]>`
    select m.connection_id,m.model,m.effort,m.revision,p.provider_key
    from allrice_d_entry_account_model_selections m
    join allrice_model_connections c on c.id=m.connection_id
    join allrice_model_providers p on p.id=c.provider_id
    join allrice_employee_instances i on i.id=m.employee_instance_id and i.owner_id=m.person_id
      and i.organization_id=m.organization_id and i.workspace_id=m.workspace_id
    join allrice_employee_assignments a on a.id=i.assignment_id and a.user_id=i.owner_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id and a.active
    where m.employee_instance_id=${target.employeeInstanceId} and m.organization_id=${target.organizationId}
      and m.person_id=${target.personId} and m.workspace_id=${target.workspaceId}
      and i.archived_at is null and a.employee_version_id=${target.employeeVersionId}
    ${lock ? sql`for share of m nowait` : sql``}`;
  if (!row) return null;
  const selected = DEntryAccountModelChoiceSchema.safeParse({
    provider:
      row.connection_id === ACCOUNT_OPENAI_SOL_HIGH.connectionId
        ? 'openai'
        : row.provider_key.startsWith('platform-api-')
          ? row.provider_key.slice('platform-api-'.length)
          : 'openai-codex',
    model: row.model,
    reasoningEffort: row.effort,
  });
  if (!selected.success) throw deny();
  return {
    selected: selected.data,
    connectionId: row.connection_id,
    revision: row.revision,
  };
}

/** A missing picker row also needs to be ordered against its first save. */
export async function lockDEntryAccountModelSelection(
  tx: TransactionSql,
  target: Readonly<{ employeeInstanceId: string }>,
  write = false,
) {
  const key = 'account-model-selection:' + target.employeeInstanceId;
  if (write) await tx`select pg_advisory_xact_lock(hashtextextended(${key},0))`;
  else {
    const [gate] = await tx<{ locked: boolean }[]>`
      select pg_try_advisory_xact_lock_shared(hashtextextended(${key},0)) as locked`;
    if (!gate?.locked) throw new DEntryAccountModelPolicyBusy();
  }
}

export async function saveDEntryAccountModelSelection(
  context: RequestContext,
  host: DEntryAccountHostKey,
  target: DEntryEmployeeSessionBinding,
  connectionId: string,
  requested: { provider: string; model: string; reasoningEffort?: string },
  signal: AbortSignal,
  openAiSolHigh?: () => boolean,
) {
  if (target.parentNativeSessionId !== null) throw deny();
  return withDEntryEmployeeSessionAuthority(
    context,
    host,
    target,
    signal,
    async (tx, _, active) => {
      await assertDEntryAccountHostWriter(tx, host, true);
      const root = await readDEntryEmployeeSessionRoot(tx, target);
      if (
        !root ||
        root.binding.nativeSessionId !== target.nativeSessionId ||
        !sameDEntryEmployeeSessionTarget(root.binding, target)
      )
        throw deny();
      await lockDEntryAccountModelSelection(tx, target, true);
      const route = (
        await readDEntryAccountModelPool(target, tx, true, openAiSolHigh?.())
      ).find(
        (entry) =>
          (entry.connectionId === connectionId ||
            entry.connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId) &&
          entry.provider === requested.provider &&
          entry.model === requested.model,
      );
      const reasoningEffort = requested.reasoningEffort ?? route?.defaultEffort;
      if (
        !route ||
        !reasoningEffort ||
        !route.efforts.includes(reasoningEffort)
      )
        throw deny();
      const selected = DEntryAccountModelChoiceSchema.parse({
        provider: route.provider,
        model: route.model,
        reasoningEffort,
      });
      active.throwIfAborted();
      const [row] = await tx<{ revision: number }[]>`
      insert into allrice_d_entry_account_model_selections
        (organization_id, workspace_id, person_id, employee_instance_id, connection_id,model,effort,revision)
        values (${target.organizationId},${target.workspaceId},${target.personId},${target.employeeInstanceId},
          ${route.connectionId},${selected.model},${selected.reasoningEffort},1)
      on conflict (employee_instance_id) do update set connection_id=excluded.connection_id,model=excluded.model,
        effort=excluded.effort,revision=allrice_d_entry_account_model_selections.revision+1
      returning revision`;
      active.throwIfAborted();
      if (!row) throw deny();
      return {
        selected,
        connectionId: route.connectionId,
        credentialRevision: route.credentialRevision,
        revision: row.revision,
      };
    },
  );
}

/** Keep the active platform/provider/model rows locked until the owned
 * transport acknowledges the first write. A model disable can otherwise
 * commit between the final authorization query and the upstream request. */
export async function withDEntryAccountModelPoolDispatch(
  target: ModelThread,
  route: {
    connectionId: string;
    model: string;
    reasoningEffort?: string;
    pickerRevision?: number | null;
    credentialRevision?: number;
  },
  signal: AbortSignal,
  send: (tx: Sql, active: AbortSignal) => Promise<void>,
  transaction?: Sql,
) {
  async function locked(tx: Sql, active: AbortSignal) {
    const api = route.connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId;
    if (route.pickerRevision !== undefined) {
      // The model issuance already matched the native choice. A picker
      // save between issuance and the provider write must still win.
      await lockDEntryAccountModelSelection(tx as TransactionSql, target);
    }
    const allowed = (
      await readDEntryAccountModelPool(target, tx, true, api)
    ).some(
      (entry) =>
        entry.connectionId === route.connectionId &&
        entry.model === route.model &&
        entry.credentialRevision === route.credentialRevision &&
        (route.pickerRevision !== null ||
          !entry.platformDefaultConfigured ||
          entry.explicitPolicy ||
          (entry.platformDefault &&
            entry.defaultEffort === route.reasoningEffort)) &&
        entry.efforts.length > 0 &&
        (route.reasoningEffort === undefined ||
          entry.efforts.some((effort) => effort === route.reasoningEffort)),
    );
    if (api || route.pickerRevision !== undefined) {
      const saved = await readDEntryAccountModelSelection(target, tx, true);
      if (
        (api && !saved) ||
        (route.pickerRevision !== undefined &&
          (saved?.revision ?? null) !== route.pickerRevision) ||
        (saved &&
          (saved.connectionId !== route.connectionId ||
            saved.selected.model !== route.model ||
            saved.selected.reasoningEffort !== route.reasoningEffort))
      )
        throw deny();
    }
    active.throwIfAborted();
    if (!allowed) throw new DataAccessError('authorization_denied');
    await send(tx, active);
  }
  if (transaction) return locked(transaction, signal);
  return withDedicatedCallerWriter(getDatabase(), signal, (tx, active) =>
    locked(tx as unknown as Sql, active),
  );
}

/** Translate the login deadline into the Worker's monotonic clock without
 * relying on synchronized wall clocks. Anchor before the database round trip. */
export async function readDEntryLoginDispatchDeadline(
  tx: Sql,
  context: RequestContext,
) {
  if (!context.sessionId || context.actor.type !== 'user') throw deny();
  const start = performance.now();
  const [login] = await tx<{ remaining_ms: number }[]>`
    select floor(extract(epoch from (expires_at - clock_timestamp())) * 1000)::float8 as remaining_ms
    from allrice_sessions
    where id=${context.sessionId} and user_id=${context.actor.id} and revoked_at is null
    for share`;
  if (!login || !Number.isFinite(login.remaining_ms)) throw deny();
  const deadline = start + login.remaining_ms;
  if (performance.now() >= deadline) throw deny();
  return deadline;
}

export async function readDEntryLoginDispatchDeadlines(
  tx: TransactionSql,
  personId: string,
  loginIds: readonly string[],
) {
  if (!loginIds.length) return new Map<string, number>();
  const start = performance.now();
  const logins = await tx<{ id: string; remainingMs: number }[]>`
    select id,floor(extract(epoch from (expires_at - clock_timestamp())) * 1000)::float8 as "remainingMs"
    from allrice_sessions
    where id=any(${[...new Set(loginIds)]}::uuid[]) and user_id=${personId} and revoked_at is null
    order by id for share`;
  const now = performance.now();
  return new Map(
    logins.flatMap(({ id, remainingMs }) =>
      Number.isFinite(remainingMs) && start + remainingMs > now
        ? [[id, start + remainingMs] as const]
        : [],
    ),
  );
}

/** Pin first-write grants. A scheduled call brings its own execution fence
 * in place of browser authority, and still pins its selected Codex grant. */
export async function withDEntryAccountFirstModelDispatch(
  context: RequestContext | undefined,
  target: ModelThread & {
    codex?: Parameters<typeof lockNativeMemoryCodexDispatch>[1];
  },
  signal: AbortSignal,
  send: (
    assertLoginCurrent?: () => void,
    active?: AbortSignal,
  ) => Promise<void>,
  transaction?: Sql,
  lockExecution?: (
    tx: Sql,
    active: AbortSignal,
    readLockedPrincipal?: ReadLockedPrincipal,
  ) => Promise<void | (() => void)>,
) {
  function lockBrowserPrincipal(tx: Sql, context: RequestContext) {
    if (
      !context.sessionId ||
      context.actor.type !== 'user' ||
      context.actor.id !== target.personId ||
      context.organizationId !== target.organizationId ||
      context.workspaceId !== target.workspaceId
    )
      throw deny();
    return readContentPrincipal(context, tx, true);
  }
  async function lockBrowser(
    tx: Sql,
    context: RequestContext,
    readLockedPrincipal: ReadLockedPrincipal,
  ) {
    // Allow normal last-seen writes to finish without holding the provider
    // socket through a stalled identity transaction.
    await tx`set local lock_timeout = '250ms'`;
    if (!(await readLockedPrincipal())?.writable) throw deny();
    const deadline = await readDEntryLoginDispatchDeadline(tx, context);
    // Read the operative rows, so archive or unassignment either wins first
    // or waits for the owned write. Refuse a contended gate without blocking.
    const [thread] = await tx`
      select t.id from allrice_chat_sessions t
      join allrice_employee_assignments a on a.id=t.employee_assignment_id
        and a.organization_id=t.organization_id and a.workspace_id=t.workspace_id
        and a.user_id=t.owner_id and a.active
      join allrice_employee_instances i on i.id=t.employee_instance_id
        and i.assignment_id=a.id and i.organization_id=t.organization_id
        and i.workspace_id=t.workspace_id and i.owner_id=t.owner_id
        and i.archived_at is null
      where t.id=${target.threadId} and t.organization_id=${target.organizationId}
        and t.workspace_id=${target.workspaceId} and t.owner_id=${target.personId}
        and t.employee_instance_id=${target.employeeInstanceId} and t.archived_at is null
        and t.visibility='private' and t.execution_generation='4.0'
      for share of t,a,i nowait`;
    if (!thread) throw deny();
    return () => {
      if (performance.now() >= deadline) throw deny();
    };
  }
  async function locked(tx: Sql, active: AbortSignal) {
    active.throwIfAborted();
    if (transaction) await capDEntryAccountWriteTransaction(tx);
    let principal: ReturnType<ReadLockedPrincipal> | undefined;
    const readLockedPrincipal = context
      ? () => {
          active.throwIfAborted();
          // The history gate can acquire the same browser principal before
          // locking its sources. The read is shared only inside this writer.
          return (principal ??= lockBrowserPrincipal(tx, context));
        }
      : undefined;
    let assertExecutionCurrent: void | (() => void) = undefined;
    if (lockExecution) {
      await tx`select set_config('lock_timeout', '500ms', true),
        set_config('statement_timeout', '1500ms', true)`;
      assertExecutionCurrent = await lockExecution(
        tx,
        active,
        readLockedPrincipal,
      );
    }
    const assertLoginCurrent =
      context && readLockedPrincipal
        ? await lockBrowser(tx, context, readLockedPrincipal)
        : undefined;
    if (target.codex) await lockNativeMemoryCodexDispatch(tx, target.codex);
    active.throwIfAborted();
    await withDEntryAccountDispatchPin(tx, async () => {
      function assertCurrent() {
        active.throwIfAborted();
        assertLoginCurrent?.();
        assertExecutionCurrent?.();
      }
      assertCurrent();
      await send(assertCurrent, active);
    });
  }
  if (!transaction && !context && !target.codex && !lockExecution) {
    signal.throwIfAborted();
    return send();
  }
  if (transaction) return locked(transaction, signal);
  return withDedicatedCallerWriter(getDatabase(), signal, (tx, active) =>
    locked(tx as unknown as Sql, active),
  );
}
