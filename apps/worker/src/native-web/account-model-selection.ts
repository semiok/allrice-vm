import { z } from 'zod';
import { PLATFORM_MODEL_DEFAULT_EFFORT } from '@allrice/contracts/platform-model-api';
import { readPlatformModelCatalog } from '@allrice/model-gateway/platform-model-catalog';
import {
  ACCOUNT_OPENAI_SOL_HIGH,
  ACCOUNT_SOL_HIGH,
  dEntryTaskModelSelectionKey,
  type DEntryEmployeeSessionBinding,
} from '@allrice/contracts';
import {
  lockDEntryAccountModelSelection,
  DataAccessError,
  DEntryAccountModelChoiceSchema,
  type DEntryTaskClaim,
  getDatabase,
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
  withDatabaseShortRead,
} from '@allrice/database';
import { sameModelRoute, selectScopedModel } from '@allrice/model-gateway';
import { withLinkedAbortSignal } from '@allrice/person-vm';
import {
  accountAuthorityTemporarilyUnavailable,
  accountVmShortReadPoolBusy,
  awaitAccountAuthorityRead,
} from '../person-vm/model-authorization/authority-read.js';
import {
  AccountModelSelectionError,
  accountModelAuthorityReadMs,
} from './account-capabilities/model-wire.js';
import type { NativeWebModelAdapter } from './launch.js';

const unpinned = { provider: '', model: '' };
type SelectionOption = NonNullable<
  NativeWebModelAdapter['accountModelSelection']
>;
type AuthorizedModel = Awaited<
  ReturnType<typeof readDEntryAccountModelPool>
>[number];
type ModelQuery = Parameters<typeof readDEntryAccountModelPool>[1];

/** Older retained Guests can keep using Codex. Enable the additional choice
 * only when the current authenticated control proves its sealed capability. */
export function accountModelAdapterForGuest(
  adapter: NativeWebModelAdapter | undefined,
  evidence: unknown,
) {
  const option = adapter?.accountModelSelection;
  if (!adapter || !option) return adapter;
  const { provider, model, reasoningEffort } = ACCOUNT_OPENAI_SOL_HIGH;
  const proof = z
    .object({
      platformApi: z.literal(true).optional(),
      openAiSolHigh: z
        .strictObject({
          provider: z.literal(provider),
          model: z.literal(model),
          reasoningEffort: z.literal(reasoningEffort),
        })
        .optional(),
    })
    .safeParse(evidence);
  const { platformApi, openAiSolHigh, ...rest } = option;
  return {
    ...adapter,
    accountModelSelection: {
      ...rest,
      ...(platformApi && proof.data?.platformApi && { platformApi }),
      ...(openAiSolHigh && proof.data?.openAiSolHigh && { openAiSolHigh }),
    },
  };
}

export function accountModelSelectionEnabled(
  adapter: NativeWebModelAdapter | undefined,
  sessionId: string,
) {
  return Boolean(
    adapter?.accountModelSelection &&
    !pinnedAccountModelRoute(adapter, sessionId),
  );
}

/** The reverse control read owns its read-only transaction. The inbox
 * writer separately locks model selection before synchronizing the Guest. */
export async function readAccountModelForRoot(
  binding: DEntryEmployeeSessionBinding,
  adapter: NativeWebModelAdapter | undefined,
  sql: Parameters<typeof lockDEntryAccountModelSelection>[0],
  lock = false,
) {
  const option = adapter?.accountModelSelection;
  if (
    !adapter ||
    !option ||
    binding.parentNativeSessionId !== null ||
    !accountModelSelectionEnabled(adapter, binding.nativeSessionId)
  )
    return null;
  if (lock) await lockDEntryAccountModelSelection(sql, binding);
  return resolveAccountModelRoute(
    binding,
    option,
    {
      provider: adapter.provider,
      model: adapter.model,
      reasoningEffort: adapter.modelInfo.reasoning?.defaultEffort,
    },
    false,
    sql,
    lock,
  );
}

export type AccountPreparedModelRoute = NonNullable<
  Awaited<ReturnType<typeof readAccountModelForRoot>>
>;

export function inheritPlatformTitleModel(
  current: AccountPreparedModelRoute | null,
  admitted: AccountPreparedModelRoute | undefined,
) {
  if (
    admitted?.credentialRevision === undefined ||
    current?.credentialRevision !== admitted.credentialRevision ||
    current.connectionId !== admitted.connectionId ||
    !sameModelRoute(current.selected, admitted.selected)
  )
    return null;
  return admitted;
}

const taskModelSelection = z.strictObject({
  attemptId: z.uuid(),
  jobId: z.string().min(1).max(256),
  route: z.strictObject({
    connectionId: z.string().min(1).max(256),
    pickerRevision: z.int().nonnegative().nullable(),
    credentialRevision: z.int().positive().optional(),
    selected: DEntryAccountModelChoiceSchema,
  }),
  synced: z.boolean(),
});

export function readAccountTaskModelSelection(task: DEntryTaskClaim) {
  const saved = task.input[dEntryTaskModelSelectionKey];
  return saved === undefined ? null : taskModelSelection.parse(saved);
}

export async function recordAccountTaskModelSelection(
  sql: NonNullable<ModelQuery>,
  task: DEntryTaskClaim,
  jobId: string,
  route: AccountPreparedModelRoute,
  synced: boolean,
) {
  const fact = taskModelSelection.parse({
    attemptId: task.attempt?.attemptId,
    jobId,
    route,
    synced,
  });
  const [row] = await sql`update allrice_d_entry_task_queue
    set input=jsonb_set(input, array[${dEntryTaskModelSelectionKey}]::text[], ${sql.json(fact)}::jsonb)
    where id=${task.id} and person_id=${task.personId} and organization_id=${task.organizationId}
      and vm_id=${task.vmId} and native_session_id=${task.nativeSessionId}
      and state='dispatching' and native_operation='dispatch' and native_message_id is null
      and claim_id=${task.claimId} and native_attempt_id=${fact.attemptId}
      and native_generation=${task.attempt!.generation} and no_acceptance_retryable is null
    returning id`;
  if (!row) throw new DataAccessError('authorization_denied');
}

/** Recheck only the pinned choice. A preparation cannot authorize resolving
 * a different route after the picker, provider, or employee policy changes. */
export async function assertAccountPreparedModelRoute(
  binding: DEntryEmployeeSessionBinding,
  adapter: NativeWebModelAdapter | undefined,
  tx: Parameters<typeof lockDEntryAccountModelSelection>[0],
  route: AccountPreparedModelRoute,
) {
  const option = adapter?.accountModelSelection;
  if (
    !option ||
    !accountModelSelectionEnabled(adapter, binding.nativeSessionId)
  )
    throw new DataAccessError('authorization_denied');
  await lockDEntryAccountModelSelection(tx, binding);
  const saved = await readDEntryAccountModelSelection(binding, tx, true);
  if (
    (saved?.revision ?? null) !== route.pickerRevision ||
    (saved &&
      (saved.connectionId !== route.connectionId ||
        !sameModelRoute(saved.selected, route.selected) ||
        saved.selected.reasoningEffort !== route.selected.reasoningEffort))
  )
    throw new DataAccessError('authorization_denied');
  const pool = await readAuthorizedAccountModels(
    binding,
    option,
    tx,
    true,
    route.selected,
  );
  if (
    !pool.some(
      (row) =>
        row.connectionId === route.connectionId &&
        row.credentialRevision === route.credentialRevision &&
        (route.pickerRevision !== null ||
          !row.platformDefaultConfigured ||
          row.explicitPolicy ||
          (row.platformDefault &&
            row.defaultEffort === route.selected.reasoningEffort)) &&
        sameModelRoute(row, route.selected) &&
        row.efforts.includes(route.selected.reasoningEffort),
    )
  )
    throw new DataAccessError('authorization_denied');
}

export class AccountModelReadTimeout extends AccountModelSelectionError {
  constructor() {
    super('timeout');
  }
}

export function readAccountModelForGuest(
  ...args: Parameters<typeof readAccountModelChoiceForGuest>
) {
  return (
    readAccountModelChoiceForGuest(...args)?.then(
      (route) => route?.selected ?? null,
    ) ?? null
  );
}

export function readAccountModelChoiceForGuest(
  binding: DEntryEmployeeSessionBinding,
  adapter: NativeWebModelAdapter | undefined,
  signal: AbortSignal,
  verifyRetry: (
    signal: AbortSignal,
    tx: Parameters<typeof lockDEntryAccountModelSelection>[0],
  ) => Promise<void>,
) {
  if (!accountModelSelectionEnabled(adapter, binding.nativeSessionId))
    return null;
  return readAccountModelAuthority(signal, async (tx, checking, retrying) => {
    if (retrying) await verifyRetry(checking, tx);
    return readAccountModelForRoot(binding, adapter, tx);
  });
}

/** The Guest control and the model execution admission share the same
 * transient-read budget. A lost completion after a decision cannot be retried. */
export function readAccountModelAuthority<T>(
  signal: AbortSignal,
  project: (
    tx: Parameters<typeof lockDEntryAccountModelSelection>[0],
    checking: AbortSignal,
    retrying: boolean,
  ) => Promise<T>,
  beforeRetry?: (signal: AbortSignal) => Promise<void>,
) {
  let attempted = false;
  let selected = false;
  let retries = 1;
  return withLinkedAbortSignal(
    [signal],
    (active) =>
      awaitAccountAuthorityRead(
        active,
        async () => {
          const retrying = attempted;
          attempted = true;
          let rejected: { error: unknown } | undefined;
          try {
            return await withLinkedAbortSignal(
              [active],
              async (checking) => {
                if (retrying) await beforeRetry?.(checking);
                return withDatabaseShortRead(
                  checking,
                  async (tx) => {
                    try {
                      const route = await project(tx, checking, retrying);
                      selected = true;
                      return route;
                    } catch (error) {
                      rejected = { error };
                      throw error;
                    }
                  },
                  getDatabase(),
                );
              },
              { timeoutMs: 2_000 },
            );
          } catch (error) {
            signal.throwIfAborted();
            if (selected)
              throw new AccountModelSelectionError('unconfirmed', {
                cause: error,
              });
            active.throwIfAborted();
            // Preserve a decision already made inside SQL if rollback loses
            // the connection before the driver reports the original error.
            throw rejected ? rejected.error : error;
          }
        },
        (error) =>
          !selected &&
          !accountVmShortReadPoolBusy(error) &&
          accountAuthorityTemporarilyUnavailable(error) &&
          retries-- > 0,
      ).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof AccountModelSelectionError) throw error;
        if (accountAuthorityTemporarilyUnavailable(error))
          throw new AccountModelSelectionError('timeout', { cause: error });
        throw error;
      }),
    {
      timeoutMs: accountModelAuthorityReadMs,
      timeoutReason: new AccountModelReadTimeout(),
    },
  );
}

export function pinnedAccountModelRoute(
  adapter: NativeWebModelAdapter | undefined,
  sessionId: string,
) {
  const route = selectScopedModel(
    adapter?.scoped?.rules ?? [],
    { sessionId, parentSessionId: null, attemptKind: 'assistant' },
    unpinned,
  );
  return route.provider ? route : undefined;
}

export async function readAccountModelSelection(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  option: SelectionOption,
  signal: AbortSignal,
) {
  const value = await readDEntryAccountModelSelection(target);
  if (!value) return null;
  const codexAvailable = await option.codexAvailable?.(signal);
  const { choices } = await readAccountModelChoices(
    target,
    option,
    undefined,
    codexAvailable,
  );
  const route = choices.find(
    (model) =>
      model.connectionId === value.connectionId &&
      sameModelRoute(model, value.selected) &&
      model.efforts.includes(value.selected.reasoningEffort),
  );
  return route
    ? { ...value, credentialRevision: route.credentialRevision }
    : null;
}

export async function readAccountModelChoices(
  target: Parameters<typeof readDEntryAccountModelPool>[0],
  option: SelectionOption,
  sql?: ModelQuery,
  codexAvailable = true,
  preferred?: ModelPreference,
) {
  const authorized = await readAuthorizedAccountModels(target, option, sql);
  const usable = authorized.filter(
    ({ provider }) => codexAvailable || provider !== 'openai-codex',
  );
  const choices = selectableModels(usable, option.platformApi);
  const defaultModel = accountDefaultModel(choices, preferred);
  return {
    choices,
    // A retained picker displays High even when its connection has another default.
    modelRoutes: option.platformApi
      ? choices
      : choices.map((choice) => {
          const route = { ...choice };
          delete route.defaultEffort;
          return route;
        }),
    defaultModel,
    defaultReasoningEffort:
      defaultModel && selectedEffort(defaultModel, preferred),
  };
}

function selectableModels(authorized: AuthorizedModel[], platformApi?: true) {
  if (platformApi) return authorized;
  const { model, reasoningEffort } = ACCOUNT_SOL_HIGH;
  // Retained Guests without the platform API capability use their sealed picker.
  return authorized
    .filter(
      (row) => row.model === model && row.efforts.includes(reasoningEffort),
    )
    .map((row) => ({
      ...row,
      efforts: [reasoningEffort],
      defaultEffort: reasoningEffort,
    }));
}

type ModelPreference = {
  provider: string;
  model: string;
  reasoningEffort?: string;
};

function selectedEffort(
  model: AuthorizedModel,
  preferred?: ModelPreference,
  maintenance = false,
) {
  const native =
    preferred &&
    sameModelRoute(model, preferred) &&
    (!model.platformDefault || maintenance)
      ? model.efforts.find((effort) => effort === preferred.reasoningEffort)
      : undefined;
  return native ?? model.defaultEffort;
}

function accountDefaultModel(
  choices: AuthorizedModel[],
  preferred?: ModelPreference,
) {
  return (
    choices.find((row) => row.explicitPolicy) ??
    choices.find((row) => row.platformDefault) ??
    (choices.some((row) => row.platformDefaultConfigured)
      ? undefined
      : (choices.find(
          (row) =>
            row.provider === 'openai-codex' &&
            preferred &&
            sameModelRoute(row, preferred),
        ) ??
        choices.find(
          (row) =>
            row.provider === 'openai-codex' && row.model === 'gpt-6.2-sol',
        ) ??
        choices.find((row) => row.provider === 'openai-codex')))
  );
}

async function readAuthorizedAccountModels(
  target: Parameters<typeof readDEntryAccountModelPool>[0],
  option: SelectionOption,
  sql?: ModelQuery,
  lock = false,
  route?: { provider: string; model: string },
) {
  const official = option.openAiSolHigh?.();
  const pool = await readDEntryAccountModelPool(
    target,
    sql,
    lock,
    official,
    route,
  );
  const directory = option.platformApi
    ? (await readPlatformModelCatalog()).models
    : undefined;
  return pool.flatMap((entry) => {
    if (!entry.efforts.length) return [];
    if (entry.credentialRevision === undefined)
      return entry.connectionId === option.connectionId ||
        (official &&
          entry.connectionId === ACCOUNT_OPENAI_SOL_HIGH.connectionId)
        ? [entry]
        : [];
    const model = directory
      ?.get(entry.provider)
      ?.find((model) => model.id === entry.model);
    if (!model) return [];
    const efforts = entry.efforts.filter((effort) =>
      effort === PLATFORM_MODEL_DEFAULT_EFFORT
        ? !model.reasoning?.defaultEffort
        : model.reasoning?.efforts.some(({ id }) => id === effort),
    );
    return efforts.length
      ? [
          {
            ...entry,
            efforts,
            label: model.name,
            defaultEffort:
              entry.defaultEffort && efforts.includes(entry.defaultEffort)
                ? entry.defaultEffort
                : (efforts.find(
                    (effort) => effort === model.reasoning?.defaultEffort,
                  ) ?? efforts[0]),
          },
        ]
      : [];
  });
}

/** Resolve an employee-authorized route for an owned native root. Native
 * maintenance inherits a recorded request route when no override is pinned. */
export async function resolveAccountModelRoute(
  target: Parameters<typeof readDEntryAccountModelSelection>[0],
  option: SelectionOption,
  preferred: ModelPreference,
  maintenance = false,
  sql?: ModelQuery,
  lock = false,
) {
  const readModels = () =>
    readAuthorizedAccountModels(target, option, sql, lock);
  const readSelection = () =>
    maintenance && preferred.provider !== ACCOUNT_OPENAI_SOL_HIGH.provider
      ? null
      : readDEntryAccountModelSelection(target, sql, lock);
  // Shared SQL connections must retain the originating error instead of
  // observing a sibling query's aborted-transaction error.
  const [saved, authorized] = sql
    ? [await readSelection(), await readModels()]
    : await Promise.all([readSelection(), readModels()]);
  const choices = maintenance
    ? authorized
    : selectableModels(authorized, option.platformApi);
  const pool = choices.length
    ? choices
    : authorized.filter((row) => row.explicitPolicy);
  const picked =
    saved &&
    pool.find(
      (row) =>
        row.connectionId === saved.connectionId &&
        sameModelRoute(row, saved.selected) &&
        row.efforts.includes(saved.selected.reasoningEffort),
    );
  if (
    picked &&
    saved &&
    (!maintenance || sameModelRoute(preferred, saved.selected))
  )
    return {
      selected: saved.selected,
      connectionId: saved.connectionId,
      pickerRevision: saved.revision,
      ...(picked.credentialRevision !== undefined && {
        credentialRevision: picked.credentialRevision,
      }),
    };
  if (saved && !maintenance) throw new DataAccessError('authorization_denied');
  const chosen = maintenance
    ? pool.find(
        (row) =>
          sameModelRoute(row, preferred) &&
          (row.provider === 'openai-codex' ||
            row.credentialRevision !== undefined),
      )
    : accountDefaultModel(pool, preferred);
  if (!chosen?.defaultEffort) return null;
  const reasoningEffort = selectedEffort(chosen, preferred, maintenance);
  return {
    connectionId: chosen.connectionId,
    pickerRevision: saved?.revision ?? null,
    ...(chosen.credentialRevision !== undefined && {
      credentialRevision: chosen.credentialRevision,
    }),
    selected: DEntryAccountModelChoiceSchema.parse({
      provider: chosen.provider,
      model: chosen.model,
      reasoningEffort,
    }),
  };
}
