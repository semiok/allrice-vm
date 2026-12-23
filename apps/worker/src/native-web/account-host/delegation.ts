import { isDeepStrictEqual } from 'node:util';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import type { AccountTeamToolHistory } from '../account-capabilities/team-lease-wire.js';
import {
  matchesDEntryTeamAuthorization,
  readTeamTaskEmployeeVersion,
  TeamTaskPluginConflict,
  lockTeamTaskEmployee,
} from '@allrice/database/team-task-plugin';
import {
  DEntryDelegationOriginSchema,
  dEntryDelegatedFileRequestId,
  readDEntryAdmittedTeamIntent,
  readBuiltInDelegationEvidence,
  DEntryDelegationStatusSchema,
  type DEntryDelegationToolInputSchema,
  DEntryTeamReturnAuthorizationSchema,
  type DEntryDelegationStatus,
  type DelegatedArtifactReference,
  type DEntryTeamReturnAuthorization,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionBinding,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  DEntryA2WriteFrozenError,
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostWriter,
  databaseErrorCode,
  dEntryDelegationDeliveryIds,
  currentDEntryDelegationEvidence,
  dEntryTeamReturnContext,
  getDatabase,
  getEmployeeInstance,
  lockDEntryTeamEmployees,
  nativePromptAccepted,
  openDEntryAccountThread,
  readContentPrincipal,
  readCurrentPersonVmWakeEmployee,
  readCurrentWorkspaceWriteContext,
  readDEntryActiveDelegationSessions,
  readDEntryDelegationRoots,
  readDEntryDelegatedArtifacts,
  pinDEntryReturnFileProofValidity,
  readDEntryReturnFileProofBatch,
  readDEntryReturnFileProofValidity,
  recordDEntryDelegatedArtifactReferences,
  recordDEntryDelegationFileProofs,
  readDEntryEmployeeSessionOrigin,
  readPersonAutomationRoster,
  requireDEntryNativeIdentity,
  requireDEntryDelegationIssuer,
  withDatabaseShortRead,
  type DEntryTeamReturn,
  type DEntryDelegationReadRoot,
} from '@allrice/database';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import { z } from 'zod';
import { DEntryDelegationReturnTextLimit } from '../account-delegation-wire.js';
import type { createAccountTaskRuntime } from '../account-task-runtime.js';
import {
  lockAccountTeamHistory,
  teamReturnInstruction,
  teamReturnPreferenceMatches,
} from '../account-team-return-authority.js';
import {
  createEmployeeSessionAuthority,
  type EmployeeInboxTransaction,
  type EmployeeSessionNativePort,
} from '../employee-session-authority.js';
import type { AccountHostInbox } from './inbox.js';
import { denied, unavailable, type Entry } from './state.js';
import { noteAccountTeamRosterVerified } from './team-lease.js';
import { accountDelegationBatchLimit } from './wire.js';

export class AccountDelegationAdmissionRetry extends Error {
  constructor(cause: unknown) {
    super('Delegation admission rolled back before enqueue', {
      cause,
    });
  }
}

function admissionLockRolledBack(error: unknown): boolean {
  const seen = new Set<object>();
  while (error && typeof error === 'object' && !seen.has(error)) {
    if (
      error instanceof DataAccessError ||
      error instanceof TeamTaskPluginConflict
    )
      return false;
    if ('code' in error && typeof error.code === 'string')
      return ['40P01', '55P03', '40001', '57014'].includes(
        databaseErrorCode(error) ?? '',
      );
    seen.add(error);
    error = 'cause' in error ? error.cause : undefined;
  }
  return false;
}

function rethrowDelegationAdmission(
  error: unknown,
  signal: AbortSignal,
): never {
  signal.throwIfAborted();
  if (admissionLockRolledBack(error))
    throw new AccountDelegationAdmissionRetry(error);
  throw error;
}

export function lockAccountTeamDelegationSender(
  tx: EmployeeInboxTransaction,
  host: DEntryAccountHostKey,
  binding: DEntryEmployeeSessionBinding,
  authorization: DEntryTeamReturnAuthorization,
  verifiedPreferenceVersion?: number,
) {
  return lockTeamDelegationGrant(
    tx,
    binding,
    authorization,
    verifiedPreferenceVersion,
    () => assertDEntryAccountHostWriter(tx, host, true),
  );
}

async function lockTeamDelegationGrant(
  tx: EmployeeInboxTransaction,
  binding: DEntryEmployeeSessionBinding,
  authorization: DEntryTeamReturnAuthorization,
  verifiedPreferenceVersion?: number,
  lockHost?: () => Promise<unknown>,
) {
  // Hold the sender fence in the transaction that writes or sends the task.
  // A lost database connection rolls back both the fence and the write.
  if (
    authorization.kind !== 'built-in' &&
    !(await lockTeamTaskEmployee(tx, binding))
  )
    throw new TeamTaskPluginConflict();
  // Guest preference was verified outside PG against this monotonic seqlock
  // version. Any committed in-process Team toggle invalidates preferenceRevision.
  if (
    verifiedPreferenceVersion !== undefined &&
    ((verifiedPreferenceVersion & 1) !== 0 ||
      readTeamTaskEmployeeVersion(binding) !== verifiedPreferenceVersion)
  )
    throw denied();
  if (lockHost) await lockHost();
  await assertDEntryA2WriteOpen(tx, binding, {
    pinRoot: true,
    publication: 'dispatch',
  });
  if (!(await matchesDEntryTeamAuthorization(tx, binding, authorization, true)))
    throw denied();
}

type DelegationGrantAuthority = (
  tx: EmployeeInboxTransaction,
  binding: DEntryEmployeeSessionBinding,
  pinnedHost?: { signal: AbortSignal },
) => Promise<(() => void) & { fileProofIds: readonly string[] }>;

export function withAccountTeamDelegationAuthority<T>(
  input: {
    host: DEntryAccountHostKey;
    id: string;
    callId: string;
    messageId: string;
    grantEpoch: string;
    preferenceRevision?: number;
    history?: AccountTeamToolHistory;
    request?: z.infer<typeof DEntryDelegationToolInputSchema>;
  },
  signal: AbortSignal,
  readPreference: ((signal: AbortSignal) => Promise<unknown>) | undefined,
  issue: (
    issuer: Awaited<ReturnType<typeof requireDEntryDelegationIssuer>> & {
      proof: z.infer<typeof DEntryDelegationOriginSchema>;
      fileProofIds: readonly string[];
    },
    requireGrant: DelegationGrantAuthority,
  ) => Promise<T>,
) {
  const { host, id, callId, messageId, grantEpoch, preferenceRevision } = input;
  const authorization: DEntryTeamReturnAuthorization =
    preferenceRevision === undefined
      ? { kind: 'built-in', grantEpoch }
      : { grantEpoch, preferenceRevision };

  const requireGrant = async (
    tx: EmployeeInboxTransaction,
    binding: DEntryEmployeeSessionBinding,
    issuerLoginId: string,
    verifiedPreferenceVersion: number | undefined,
    pinnedHost?: { signal: AbortSignal },
    derivedProofs: readonly string[] = [],
  ) => {
    const active = pinnedHost?.signal ?? signal;
    active.throwIfAborted();
    await lockTeamDelegationGrant(
      tx,
      binding,
      authorization,
      verifiedPreferenceVersion,
      pinnedHost
        ? undefined
        : () => assertDEntryAccountHostWriter(tx, host, true),
    );
    const history = input.history;
    if (
      history?.subagentEpoch &&
      (await readSubagentPluginGrant(tx, binding, true)) !==
        history.subagentEpoch
    )
      throw denied();
    const assertHistoryCurrent = await lockAccountTeamHistory(
      tx,
      host,
      binding,
      grantEpoch,
      { subjects: history?.teamSubjects, returns: history?.teamReturns },
      active,
      {
        transactionLoginId: issuerLoginId,
        currentLoginSessionId: issuerLoginId,
      },
    );
    const supplied = [...(history?.returnFileProofIds ?? []), ...derivedProofs];
    const files = supplied.length
      ? await pinDEntryReturnFileProofValidity(tx, binding, supplied, () => {
          throw denied();
        })
      : undefined;
    const assertCurrent = () => {
      active.throwIfAborted();
      assertHistoryCurrent();
      files?.assertCurrent();
    };
    assertCurrent();
    return Object.assign(assertCurrent, {
      fileProofIds: [
        ...new Set([...assertHistoryCurrent.fileProofIds, ...supplied]),
      ].sort(),
    });
  };
  return getDatabase()
    .begin(async (tx) => {
      await tx`set local lock_timeout = '500ms'`;
      await tx`set local statement_timeout = '1500ms'`;
      await assertDEntryAccountHostWriter(tx, host, true);
      const [located] = await tx<{ id: string }[]>`
        select id from allrice_d_entry_task_queue
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and native_session_id=${id} and source='prompt'
          and native_message_id=${messageId}
          and state='running' and claim_generation=${host.generation}`;
      if (!located) throw denied();
      const proof = { runId: located.id, nativeSessionId: id, callId };
      const current = await requireDEntryDelegationIssuer(tx, host, proof);
      const [running] = await tx<
        {
          id: string;
          requestId: string;
          loginSessionId: string | null;
          input: Record<string, unknown>;
        }[]
      >`
        select id,input,request_id as "requestId",login_session_id as "loginSessionId" from allrice_d_entry_task_queue
        where id=${located.id} and native_message_id=${messageId}`;
      if (!running) throw denied();
      const intent = readDEntryAdmittedTeamIntent(running.input, id);
      if (
        intent &&
        (!intent.enabled ||
          intent.grantEpoch !== grantEpoch ||
          intent.preferenceRevision !== preferenceRevision)
      )
        throw denied();
      const issuerLoginId = current.context.sessionId;
      if (!issuerLoginId || issuerLoginId !== running.loginSessionId)
        throw denied();
      const builtIn =
        authorization.kind === 'built-in' &&
        readBuiltInDelegationEvidence(running.input, current.binding, running);
      if (authorization.kind === 'built-in' && !builtIn) throw denied();
      const quotes = input.history?.derivedFileMentions?.map((encoded) => ({
        kind: 'quote' as const,
        encoded,
        derived: true as const,
      }));
      let derivedProofs: readonly string[] = [];
      if (quotes?.length) {
        if (input.request?.operation !== 'delegate') throw denied();
        const delivery = dEntryDelegationDeliveryIds(
          located.id,
          input.request.employeeInstanceId,
          input.request.instructions,
        );
        derivedProofs = await recordDEntryDelegationFileProofs(
          tx,
          {
            context: current.context,
            session: current.binding,
            runId: located.id,
            witnessId: 'team-delegation:' + delivery.operationId,
            quotes,
          },
          () => {
            throw denied();
          },
        );
      }
      const grant = await requireGrant(
        tx,
        current.binding,
        issuerLoginId,
        undefined,
        {
          signal,
        },
        derivedProofs,
      );
      return {
        ...current,
        proof,
        issuerLoginId,
        intent,
        builtIn,
        derivedProofs,
        fileProofIds: grant.fileProofIds,
      };
    })
    .catch((error: unknown) => rethrowDelegationAdmission(error, signal))
    .then(async (issuer) => {
      if (issuer.builtIn || issuer.intent)
        return issue(issuer, (tx, binding, pinnedHost) =>
          requireGrant(
            tx,
            binding,
            issuer.issuerLoginId,
            undefined,
            pinnedHost,
            issuer.derivedProofs,
          ),
        );
      if (!readPreference || preferenceRevision === undefined) throw denied();
      // Legacy authority adapter for callers that already issued the original
      // delegation. The account Guest entry requires a Host-admitted intent.
      // Read the Guest preference strictly outside PostgreSQL so no PG tx or
      // Quotas/Host/Queue row lock ever waits on remote Guest RPC I/O.
      const verifiedPreferenceVersion = readTeamTaskEmployeeVersion(
        issuer.binding,
      );
      if ((verifiedPreferenceVersion & 1) !== 0)
        throw new TeamTaskPluginConflict();
      const preference = z
        .strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() })
        .parse(await readPreference(signal));
      signal.throwIfAborted();
      if (!preference.enabled || preference.revision !== preferenceRevision)
        throw denied();
      if (
        readTeamTaskEmployeeVersion(issuer.binding) !==
        verifiedPreferenceVersion
      )
        throw new TeamTaskPluginConflict();
      return issue(issuer, (tx, binding, pinnedHost) =>
        requireGrant(
          tx,
          binding,
          issuer.issuerLoginId,
          verifiedPreferenceVersion,
          pinnedHost,
          issuer.derivedProofs,
        ),
      );
    });
}

export async function readAccountDelegationStatus(
  host: DEntryAccountHostKey,
  context: RequestContext,
  id: string,
  signal: AbortSignal,
  ports: {
    forTeamReturn: boolean;
    assertCurrent(signal: AbortSignal): Promise<void>;
    readResult(
      request: {
        id: string;
        messageId: string;
        requestId: string;
        forTeamReturn?: true;
      },
      signal: AbortSignal,
    ): Promise<unknown>;
    cache?: Entry['delegationResults'];
  },
) {
  const { forTeamReturn } = ports;
  async function readStatus(tx: EmployeeInboxTransaction) {
    await tx`set local lock_timeout = '500ms'`;
    await tx`set local statement_timeout = '1500ms'`;
    if (!forTeamReturn) await assertDEntryAccountHostWriter(tx, host, true);
    const [row] = await tx<
      {
        id: string;
        state: string;
        native_session_id: string;
        workspace_id: string;
        employee_instance_id: string;
        thread_id: string;
        request_id: string;
        native_message_id: string | null;
        acceptanceCommitted: boolean;
        input: { delegation: unknown; returnFileProofIds?: unknown };
      }[]
    >`
        select q.id,q.state,q.native_session_id,q.workspace_id,q.employee_instance_id,
          q.thread_id,q.request_id,q.native_message_id,q.input,
          ${nativePromptAccepted(tx, { matchAcceptance: true })} as "acceptanceCommitted"
        from allrice_d_entry_task_queue q
        where q.id=${id} and q.source='delegation' and q.vm_id=${host.vmId}
          and q.organization_id=${host.organizationId} and q.person_id=${host.personId}
          and ${currentDEntryDelegationEvidence(tx, host)}
        ${forTeamReturn ? tx`` : tx`for share`}`;
    if (!row) throw denied();
    const proof = DEntryDelegationOriginSchema.parse(row.input.delegation);
    const issuer = await readDEntryEmployeeSessionOrigin(
      { ...host, nativeSessionId: proof.nativeSessionId },
      tx,
    );
    if (!issuer || issuer.binding.workspaceId !== context.workspaceId)
      throw denied();
    const recipient = await readDEntryEmployeeSessionOrigin(
      { ...host, nativeSessionId: row.native_session_id },
      tx,
    );
    if (
      !recipient ||
      recipient.binding.workspaceId !== row.workspace_id ||
      recipient.binding.employeeInstanceId !== row.employee_instance_id ||
      recipient.binding.threadId !== row.thread_id ||
      recipient.binding.parentNativeSessionId !== null
    )
      throw denied();
    for (const target of [issuer.binding, recipient.binding]) {
      signal.throwIfAborted();
      await assertDEntryA2WriteOpen(tx, target);
      const current = { ...context, workspaceId: target.workspaceId };
      if (!(await readContentPrincipal(current, tx, !forTeamReturn))?.writable)
        throw denied();
      await getEmployeeInstance(current, target.employeeInstanceId, tx);
      const [thread] = await tx`select id from allrice_chat_sessions
          where id=${target.threadId} and organization_id=${host.organizationId}
            and workspace_id=${target.workspaceId} and owner_id=${host.personId}
            and employee_instance_id=${target.employeeInstanceId}
            and visibility='private' and archived_at is null
          ${forTeamReturn ? tx`` : tx`for share`}`;
      if (!thread) throw denied();
    }
    const files = z
      .array(z.uuid())
      .optional()
      .parse(row.input.returnFileProofIds);
    if (files?.length)
      await pinDEntryReturnFileProofValidity(
        tx,
        issuer.binding,
        files,
        () => {
          throw denied();
        },
        !forTeamReturn,
      );
    return row;
  }
  async function read() {
    if (!forTeamReturn) return getDatabase().begin(readStatus);
    // This is an internal snapshot for a later authorized write. Leave
    // the Host and member rows unlocked while preparing the report.
    await ports.assertCurrent(signal);
    return getDatabase().begin(
      'isolation level repeatable read read only',
      readStatus,
    );
  }
  const row = await read();
  const cache = forTeamReturn ? undefined : ports.cache;
  let result: string | null = null;
  if (row.state === 'succeeded' && row.native_message_id) {
    const request = delegationResultRequest(
      row,
      row.native_message_id,
      forTeamReturn,
    );
    const cached = cache?.get(id);
    if (
      cached?.messageId === request.messageId &&
      cached.strictNativeRequest === request.forTeamReturn
    )
      result = cached.result;
    else {
      result = delegationResultSchema(request).parse(
        await ports.readResult(request, signal),
      );
      if (!forTeamReturn)
        result = result?.slice(0, delegationCardResultLimit) ?? null;
      await read();
      cacheDelegationResult(cache, id, request, result);
    }
  }
  const status = DEntryDelegationStatusSchema.parse({
    id: row.id,
    state: row.state,
    workspaceId: row.workspace_id,
    employeeInstanceId: row.employee_instance_id,
    threadId: row.thread_id,
    ...(!forTeamReturn && result !== null && { result }),
  });
  return forTeamReturn && result !== null ? { ...status, result } : status;
}

export type AccountDelegationStatusRead =
  string | { threadId: string; statusIds: string[] };

export type AccountDelegationStatuses = {
  statuses: DEntryDelegationStatus[];
  roots: DEntryDelegationReadRoot[];
  retryableIds?: string[];
  fileSources?: ReadonlyMap<string, readonly string[]>;
};

export type AccountDelegationBatchItem = {
  id: string;
  messageId: string;
  requestId: string;
  forTeamReturn?: true;
};

const delegationCardResultLimit = 2048;

function delegationResultRequest(
  task: {
    native_session_id: string;
    request_id: string;
    acceptanceCommitted: boolean;
  },
  messageId: string,
  forTeamReturn = false,
): AccountDelegationBatchItem {
  return {
    id: task.native_session_id,
    messageId,
    requestId: task.request_id,
    // Use the existing strict Guest mode for rows with no committed PG receipt.
    ...((forTeamReturn || !task.acceptanceCommitted) && {
      forTeamReturn: true,
    }),
  };
}

const delegationResultSchema = (request: AccountDelegationBatchItem) =>
  z
    .string()
    .max(
      request.forTeamReturn
        ? DEntryDelegationReturnTextLimit
        : delegationCardResultLimit,
    )
    .nullable();

function cacheDelegationResult(
  cache: Entry['delegationResults'],
  taskId: string,
  request: AccountDelegationBatchItem,
  result: string | null,
) {
  if (!cache) return;
  if (cache.size >= 128) cache.delete(cache.keys().next().value!);
  cache.set(taskId, {
    messageId: request.messageId,
    result,
    ...(request.forTeamReturn && { strictNativeRequest: true }),
  });
}

const batchDelegationResultsSchema = (maxLength: number) =>
  z.strictObject({
    results: z.array(
      z.discriminatedUnion('ok', [
        z.strictObject({
          ok: z.literal(true),
          result: z.string().max(maxLength).nullable(),
        }),
        z.strictObject({
          ok: z.literal(false),
          error: z.enum([
            'D_ENTRY_DELEGATION_DENIED',
            'session/not-found',
            'unavailable',
          ]),
        }),
      ]),
    ),
  });

export async function readAccountDelegationStatuses(
  host: DEntryAccountHostKey,
  context: RequestContext,
  request: AccountDelegationStatusRead,
  signal: AbortSignal,
  ports: Pick<
    Parameters<typeof readAccountDelegationStatus>[4],
    'readResult' | 'cache'
  > & {
    readResults?(
      request: { items: AccountDelegationBatchItem[] },
      signal: AbortSignal,
    ): Promise<unknown>;
  },
): Promise<AccountDelegationStatuses> {
  if (
    context.actor.type !== 'user' ||
    context.actor.id !== host.personId ||
    context.organizationId !== host.organizationId ||
    !context.sessionId
  )
    throw denied();
  const ids = typeof request === 'string' ? [request] : request.statusIds;
  signal.throwIfAborted();
  if (!ids.length) throw denied();
  const rows = await getDatabase().begin(
    'isolation level repeatable read read only',
    async (tx) => {
      signal.throwIfAborted();
      await tx`set local statement_timeout = '1500ms'`;
      const tasks = await tx<
        {
          id: string;
          state: string;
          workspace_id: string;
          employee_instance_id: string;
          thread_id: string;
          native_session_id: string;
          request_id: string;
          native_message_id: string | null;
          acceptanceCommitted: boolean;
          delegation: unknown;
          canHaveArtifacts: boolean;
          returnFileProofIds: string[] | null;
        }[]
      >`select id,state,workspace_id,employee_instance_id,thread_id,native_session_id,
          request_id,native_message_id,input->'delegation' as delegation,
          ${nativePromptAccepted(tx, { matchAcceptance: true })} as "acceptanceCommitted",
          input ? 'teamReturnAuthorization' as "canHaveArtifacts",
          input->'returnFileProofIds' as "returnFileProofIds"
        from allrice_d_entry_task_queue q
        where id=any(${ids}::uuid[]) and source='delegation' and vm_id=${host.vmId}
          and organization_id=${host.organizationId} and person_id=${host.personId}
          and ${currentDEntryDelegationEvidence(tx, host)}`;
      if (!tasks.length) return [];
      const issuers = new Map(
        tasks.map((task) => [
          task.id,
          DEntryDelegationOriginSchema.parse(task.delegation).nativeSessionId,
        ]),
      );
      const roots = await readDEntryDelegationRoots(
        tx,
        host,
        [
          ...new Set([
            ...issuers.values(),
            ...tasks.map((task) => task.native_session_id),
          ]),
        ],
        'status',
      );
      const current = tasks.flatMap((task) => {
        const issuer = roots.get(issuers.get(task.id)!);
        const recipient = roots.get(task.native_session_id);
        if (
          !issuer ||
          issuer.workspaceId !== context.workspaceId ||
          (typeof request !== 'string' &&
            issuer.threadId !== request.threadId) ||
          !recipient ||
          recipient.workspaceId !== task.workspace_id ||
          recipient.employeeInstanceId !== task.employee_instance_id ||
          recipient.threadId !== task.thread_id
        )
          return [];
        return [{ task, issuer, recipient }];
      });
      const protectedRows = current.filter(
        ({ task }) => task.returnFileProofIds?.length,
      );
      if (!protectedRows.length) return current;
      const issuersWithFiles = new Map<DEntryDelegationReadRoot, Set<string>>();
      for (const { issuer, task } of protectedRows) {
        const group = issuersWithFiles.get(issuer) ?? new Set<string>();
        for (const id of task.returnFileProofIds ?? []) group.add(id);
        issuersWithFiles.set(issuer, group);
      }
      const proofs = await readDEntryReturnFileProofBatch(
        tx,
        [...issuersWithFiles].map(([issuer, ids]) => ({
          root: { ...host, ...issuer, parentNativeSessionId: null },
          ids: [...ids],
        })),
        false,
      );
      const now = Date.now();
      return current.filter(
        ({ task, issuer }) =>
          task.returnFileProofIds?.every(
            (id) =>
              (proofs.get(issuer.nativeSessionId)?.get(id)?.deadline ??
                -Infinity) > now,
          ) ?? true,
      );
    },
  );
  signal.throwIfAborted();
  if (!rows.length) throw denied();
  const cache = ports.cache;
  const statuses: DEntryDelegationStatus[] = [];
  const roots = new Map<string, DEntryDelegationReadRoot>();
  const fileSources = new Map<string, string[]>();
  let firstRetry: { reason: unknown } | undefined;
  const retryableIds: string[] = [];
  type Resolved =
    | { kind: 'ok'; result: string | null }
    | { kind: 'dropped' }
    | { kind: 'retryable'; reason: unknown };
  const resolved = new Map<string, Resolved>();
  const cold: { taskId: string; request: AccountDelegationBatchItem }[] = [];
  // Only a succeeded PG receipt supplies the exact session/message pair
  // for the Guest's historical result projection.
  for (const row of rows) {
    const { task } = row;
    const messageId = task.native_message_id;
    if (task.state === 'succeeded' && messageId) {
      const request = delegationResultRequest(task, messageId);
      const cached = cache?.get(task.id);
      if (
        cached?.messageId === messageId &&
        cached.strictNativeRequest === request.forTeamReturn
      )
        resolved.set(task.id, { kind: 'ok', result: cached.result });
      else cold.push({ taskId: task.id, request });
    } else resolved.set(task.id, { kind: 'ok', result: null });
  }
  const isSilentDrop = (error: unknown) =>
    error instanceof ApiSessionNotFound ||
    (error instanceof DataAccessError &&
      (error.code === 'authorization_denied' || error.code === 'not_found')) ||
    (error instanceof Error && error.message === 'D_ENTRY_DELEGATION_DENIED');

  // Keep Guest reads outside PostgreSQL. The Worker and Web both pin the
  // exact source and recipient again before publishing these bytes.
  let fallback: typeof cold = [];
  if (cold.length) {
    if (ports.readResults) {
      let batchSupported = true;
      for (
        let offset = 0;
        offset < cold.length;
        offset += accountDelegationBatchLimit
      ) {
        signal.throwIfAborted();
        const chunk = cold.slice(offset, offset + accountDelegationBatchLimit);
        if (!batchSupported) {
          fallback.push(...chunk);
          continue;
        }
        try {
          const items = chunk.map(({ request }) => request);
          const raw = await ports.readResults({ items }, signal);
          signal.throwIfAborted();
          if (raw === undefined) {
            batchSupported = false;
            fallback.push(...chunk);
            continue;
          }
          const parsed = batchDelegationResultsSchema(
            DEntryDelegationReturnTextLimit,
          ).parse(raw);
          if (
            parsed.results.length !== chunk.length ||
            parsed.results.some(
              (entry, index) =>
                entry.ok &&
                !items[index]!.forTeamReturn &&
                (entry.result?.length ?? 0) > delegationCardResultLimit,
            )
          )
            throw Error('D_ENTRY_DELEGATION_BATCH_MISMATCH');
          for (const [index, entry] of parsed.results.entries()) {
            const { taskId, request } = chunk[index]!;
            if (entry.ok) {
              const result =
                entry.result?.slice(0, delegationCardResultLimit) ?? null;
              cacheDelegationResult(cache, taskId, request, result);
              resolved.set(taskId, { kind: 'ok', result });
            } else if (
              entry.error === 'D_ENTRY_DELEGATION_DENIED' ||
              entry.error === 'session/not-found'
            ) {
              resolved.set(taskId, { kind: 'dropped' });
            } else {
              resolved.set(taskId, {
                kind: 'retryable',
                reason: Error('D_ENTRY_DELEGATION_RESULT_UNAVAILABLE'),
              });
            }
          }
        } catch (error) {
          signal.throwIfAborted();
          if (isSilentDrop(error)) {
            for (const { taskId } of chunk)
              resolved.set(taskId, { kind: 'dropped' });
          } else {
            for (const { taskId } of chunk)
              resolved.set(taskId, { kind: 'retryable', reason: error });
          }
        }
      }
    } else fallback = cold;
  }
  for (let offset = 0; offset < fallback.length; offset += 4) {
    const page = fallback.slice(offset, offset + 4);
    const views = await Promise.allSettled(
      page.map(async ({ taskId, request }) => {
        signal.throwIfAborted();
        const result =
          delegationResultSchema(request)
            .parse(await ports.readResult(request, signal))
            ?.slice(0, delegationCardResultLimit) ?? null;
        signal.throwIfAborted();
        cacheDelegationResult(cache, taskId, request, result);
        return result;
      }),
    );
    signal.throwIfAborted();
    for (const [index, view] of views.entries()) {
      const { taskId } = page[index]!;
      if (view.status === 'rejected') {
        resolved.set(
          taskId,
          isSilentDrop(view.reason)
            ? { kind: 'dropped' }
            : { kind: 'retryable', reason: view.reason },
        );
      } else resolved.set(taskId, { kind: 'ok', result: view.value });
    }
  }
  const crossWorkspace = rows.flatMap(({ task, recipient, issuer }) =>
    typeof request !== 'string' &&
    task.canHaveArtifacts &&
    task.state === 'succeeded' &&
    recipient.workspaceId !== issuer.workspaceId &&
    resolved.get(task.id)?.kind === 'ok'
      ? [task.id]
      : [],
  );
  const delegated = new Map<string, DelegatedArtifactReference[]>();
  if (crossWorkspace.length) {
    const issuer = rows[0]!.issuer;
    const artifacts = await withDatabaseShortRead(
      signal,
      (tx, active) =>
        readDEntryDelegatedArtifacts(
          tx,
          { ...host, ...issuer },
          { memberTaskIds: crossWorkspace },
          { loginSessionId: context.sessionId, signal: active },
        ),
      getDatabase(),
      { repeatableRead: true },
    );
    for (const { reference, evidence } of artifacts) {
      const refs = delegated.get(evidence.memberTaskId);
      if (refs) refs.push(reference);
      else delegated.set(evidence.memberTaskId, [reference]);
    }
  }
  for (const { task, issuer, recipient } of rows) {
    const entry = resolved.get(task.id);
    if (!entry || entry.kind === 'dropped') continue;
    if (entry.kind === 'retryable') {
      firstRetry ??= { reason: entry.reason };
      retryableIds.push(task.id);
      roots.set(issuer.threadId, issuer);
      roots.set(recipient.threadId, recipient);
      continue;
    }
    const status = DEntryDelegationStatusSchema.parse({
      id: task.id,
      state: task.state,
      workspaceId: task.workspace_id,
      employeeInstanceId: task.employee_instance_id,
      threadId: task.thread_id,
      ...(entry.result !== null && { result: entry.result }),
      ...(delegated.has(task.id) && {
        delegatedArtifacts: delegated.get(task.id),
      }),
    });
    roots.set(issuer.threadId, issuer);
    roots.set(recipient.threadId, recipient);
    if (task.returnFileProofIds?.length) {
      const previous = fileSources.get(issuer.threadId) ?? [];
      fileSources.set(issuer.threadId, [
        ...new Set([...previous, ...task.returnFileProofIds]),
      ]);
    }
    statuses.push(status);
  }
  if (!statuses.length) throw firstRetry ? firstRetry.reason : denied();
  return {
    statuses,
    roots: [...roots.values()],
    ...(retryableIds.length && { retryableIds }),
    ...(fileSources.size && { fileSources }),
  };
}

export async function resolveAccountTeamReturn(
  host: DEntryAccountHostKey,
  delivery: DEntryTeamReturn,
  signal: AbortSignal,
  readResults: NonNullable<
    Parameters<typeof readAccountDelegationStatuses>[4]['readResults']
  >,
  readPreference: (signal: AbortSignal) => Promise<unknown>,
  assertHost?: (
    signal: AbortSignal,
    tx: EmployeeInboxTransaction,
  ) => Promise<void>,
) {
  signal.throwIfAborted();
  const authorization = DEntryTeamReturnAuthorizationSchema.parse(
    delivery.authorization,
  );
  const context = dEntryTeamReturnContext(host, delivery);
  const members = delivery.members.filter(
    ({ authorization: proof }) =>
      proof?.grantEpoch === authorization.grantEpoch &&
      proof.kind === authorization.kind &&
      proof.preferenceRevision === authorization.preferenceRevision,
  );
  const ids = [
    delivery.nativeSessionId,
    ...members.map(({ nativeSessionId }) => nativeSessionId),
  ];
  const snapshot = await withDatabaseShortRead(
    signal,
    async (tx, active) => {
      await assertHost?.(active, tx);
      if (!(await readContentPrincipal(context, tx))?.writable) return null;
      if (
        !(await matchesDEntryTeamAuthorization(
          tx,
          { ...host, ...delivery },
          authorization,
        ))
      )
        return null;
      const grantEpoch = authorization.grantEpoch;
      const { allowedIds, frozenIds } =
        await readDEntryActiveDelegationSessions(tx, host, ids, active);
      if (frozenIds.length) throw new DEntryA2WriteFrozenError();
      if (!allowedIds.includes(delivery.nativeSessionId)) return null;
      const roots = await readDEntryDelegationRoots(
        tx,
        host,
        allowedIds,
        'status',
      );
      const files = new Map(
        (
          await readDEntryReturnFileProofValidity(
            tx,
            { ...host, ...delivery, parentNativeSessionId: null },
            [
              ...new Set(
                members.flatMap(
                  ({ returnFileProofIds }) => returnFileProofIds ?? [],
                ),
              ),
            ],
          )
        ).map(({ id, deadline }) => [id, deadline]),
      );
      return { grantEpoch, roots, files };
    },
    getDatabase(),
    { repeatableRead: true },
  );
  const confirmPreference = async (checking: AbortSignal) => {
    checking.throwIfAborted();
    if (authorization.kind === 'built-in') return true;
    const admitted = delivery.admittedTeamIntent;
    return admitted
      ? admitted.enabled &&
          admitted.grantEpoch === authorization.grantEpoch &&
          admitted.preferenceRevision === authorization.preferenceRevision
      : teamReturnPreferenceMatches(
          await readPreference(checking),
          authorization.preferenceRevision,
        );
  };
  if (!snapshot || !(await confirmPreference(signal))) return null;
  const authorized = new Map(
    members.flatMap((member) => {
      const root = snapshot.roots.get(member.nativeSessionId);
      return root &&
        (member.returnFileProofIds ?? []).every(
          (id) => Date.now() < (snapshot.files.get(id) ?? -Infinity),
        ) &&
        root.workspaceId === member.workspaceId &&
        root.employeeInstanceId === member.employeeInstanceId &&
        root.threadId === member.threadId
        ? [[member.id, { member, root }] as const]
        : [];
    }),
  );
  const succeeded = [...authorized.values()].flatMap(({ member }) =>
    member.state === 'succeeded' && member.messageId && member.requestId
      ? [
          {
            memberId: member.id,
            request: {
              id: member.nativeSessionId,
              messageId: member.messageId,
              requestId: member.requestId,
              forTeamReturn: true as const,
            },
          },
        ]
      : [],
  );
  const resultsByMember = new Map<string, string | null>();
  for (
    let offset = 0;
    offset < succeeded.length;
    offset += accountDelegationBatchLimit
  ) {
    signal.throwIfAborted();
    const chunk = succeeded.slice(offset, offset + accountDelegationBatchLimit);
    const value = await readResults(
      { items: chunk.map(({ request }) => request) },
      signal,
    ).catch((error: unknown) => {
      signal.throwIfAborted();
      if (
        !(error instanceof DataAccessError) ||
        error.code !== 'authorization_denied'
      )
        throw error;
      return {
        results: chunk.map(() => ({
          ok: false,
          error: 'D_ENTRY_DELEGATION_DENIED',
        })),
      };
    });
    const { results } = batchDelegationResultsSchema(
      DEntryDelegationReturnTextLimit,
    ).parse(value);
    if (results.length !== chunk.length)
      throw Error('D_ENTRY_DELEGATION_BATCH_MISMATCH');
    for (const [index, result] of results.entries()) {
      const { memberId } = chunk[index]!;
      if (result.ok) resultsByMember.set(memberId, result.result);
      else if (result.error === 'unavailable')
        throw Error('D_ENTRY_DELEGATION_RESULT_UNAVAILABLE');
      else authorized.delete(memberId);
    }
  }
  const crossWorkspace = [...authorized.values()].filter(
    ({ member }) =>
      member.state === 'succeeded' &&
      member.workspaceId !== delivery.workspaceId,
  );
  const references = crossWorkspace.length
    ? await getDatabase().begin(async (tx) => {
        await tx`set local lock_timeout = '500ms'`;
        await tx`set local statement_timeout = '1500ms'`;
        await assertHost?.(signal, tx);
        if (
          !(await readContentPrincipal(context, tx, true))?.writable ||
          !(await matchesDEntryTeamAuthorization(
            tx,
            { ...host, ...delivery },
            authorization,
            true,
          ))
        )
          throw denied();
        const employees = await lockDEntryTeamEmployees(
          tx,
          host,
          crossWorkspace.map(({ member }) => member.employeeInstanceId),
          signal,
          true,
        );
        const { allowedIds } = await readDEntryActiveDelegationSessions(
          tx,
          host,
          crossWorkspace.map(({ member }) => member.nativeSessionId),
          signal,
        );
        const allowed = new Set(allowedIds);
        return recordDEntryDelegatedArtifactReferences(
          tx,
          host,
          delivery,
          crossWorkspace.flatMap(({ member }) =>
            employees.get(member.employeeInstanceId)?.workspaceId ===
              member.workspaceId && allowed.has(member.nativeSessionId)
              ? [member.id]
              : [],
          ),
        );
      })
    : new Map<string, DelegatedArtifactReference[]>();
  const results = delivery.members.map(({ id }) => {
    const value = authorized.get(id);
    if (!value)
      return { memberId: undefined, status: 'unavailable', result: null };
    return {
      memberId: id,
      employee: value.root.employeeName,
      status: value.member.state,
      result: resultsByMember.get(id) ?? null,
      task: value.member.description,
      ...(references.has(id) && {
        delegatedArtifactIds: references.get(id)!.map(({ id }) => id),
      }),
      threadId: value.root.threadId,
    };
  });
  signal.throwIfAborted();
  return {
    grantEpoch: snapshot.grantEpoch,
    confirmPreference,
    disclosedMemberIds: results.flatMap(({ memberId }) =>
      memberId ? [memberId] : [],
    ),
    text:
      teamReturnInstruction +
      '\n' +
      JSON.stringify({
        originatingRunId: delivery.runId,
        reports: results.map(({ memberId, ...result }) => ({
          delegationId: memberId,
          ...result,
        })),
      }),
  };
}

type TeamRosterReply = { colleagues: { id: string; name: string }[] };

export function runAccountTeamDelegation(
  input: Parameters<typeof withAccountTeamDelegationAuthority>[0] & {
    request: z.infer<typeof DEntryDelegationToolInputSchema>;
    history?: AccountTeamToolHistory;
  },
  signal: AbortSignal,
  ports: {
    receiver?: {
      enrollEmployee(
        context: RequestContext,
        identity: DEntryIdentity,
        signal: AbortSignal,
      ): Promise<string>;
      sessions: EmployeeSessionNativePort;
      opening: Set<string>;
    };
    enqueue: ReturnType<typeof createAccountTaskRuntime>['enqueueDelegation'];
    rosterVerified?(subjects: readonly string[]): void;
    publishRoster?(reply: TeamRosterReply, assertCurrent: () => void): void;
    jobId?: string;
  },
) {
  const { host, request } = input;
  return withAccountTeamDelegationAuthority(
    input,
    signal,
    undefined,
    async (issuer, requireGrant) => {
      if (request.operation === 'list') {
        const roster = await readPersonAutomationRoster(issuer.context, signal);
        return getDatabase().begin(async (tx) => {
          await tx`set local lock_timeout = '500ms'`;
          await tx`set local statement_timeout = '1500ms'`;
          // Acquire Host before Queue so list follows canonical VM -> Host -> Queue order.
          await assertDEntryAccountHostWriter(
            tx,
            host,
            true,
            false,
            ports.jobId,
          );
          const current = await requireDEntryDelegationIssuer(
            tx,
            host,
            issuer.proof,
          );
          const assertCurrent = await requireGrant(tx, current.binding);
          // Issuer validation pins the account and login. The batch
          // locks each colleague's writable seat and projects the live name.
          const candidates = roster.filter(
            ({ id }) => id !== current.binding.employeeInstanceId,
          );
          const employees = await lockDEntryTeamEmployees(
            tx,
            host,
            candidates.map(({ id }) => id),
            signal,
            true,
          );
          const colleagues = candidates.flatMap(({ id, workspaceId }) => {
            const employee = employees.get(id);
            return employee?.workspaceId === workspaceId
              ? [{ id, name: employee.name }]
              : [];
          });
          signal.throwIfAborted();
          assertCurrent();
          const reply = { colleagues };
          ports.publishRoster?.(reply, assertCurrent);
          ports.rosterVerified?.(colleagues.map(({ id }) => id));
          return reply;
        });
      }
      const receiver = ports.receiver;
      if (!receiver) throw unavailable();
      const target = await getDatabase().begin((tx) =>
        readCurrentPersonVmWakeEmployee(tx, host, request.employeeInstanceId),
      );
      if (
        !target ||
        target.employeeInstanceId === issuer.binding.employeeInstanceId
      )
        throw denied();
      const context = await readCurrentWorkspaceWriteContext(
        { ...issuer.context, workspaceId: target.workspaceId },
        target.workspaceId,
      );
      const deliveryIds = dEntryDelegationDeliveryIds(
        issuer.proof.runId,
        target.employeeInstanceId,
        request.instructions,
      );
      const { operationId } = deliveryIds;
      const requestId = issuer.fileProofIds.length
        ? dEntryDelegatedFileRequestId(operationId)
        : deliveryIds.requestId;
      // Both callers have pinned the VM and Host before touching the sender's
      // running Queue row. Pin the original grant in the transaction that writes.
      const lockSender = async (
        tx: EmployeeInboxTransaction,
        active: AbortSignal,
      ) => {
        const current = await requireDEntryDelegationIssuer(
          tx,
          host,
          issuer.proof,
        );
        return requireGrant(tx, current.binding, { signal: active });
      };
      const selection = await openDEntryAccountThread(
        context,
        {
          workspaceId: target.workspaceId,
          employeeInstanceId: target.employeeInstanceId,
        },
        operationId,
        signal,
        async (tx) => {
          await assertDEntryAccountHostWriter(tx, host, true);
          await lockSender(tx, signal);
        },
      ).catch((error: unknown) => rethrowDelegationAdmission(error, signal));
      const identity = await requireDEntryNativeIdentity(context, selection);
      const nativeWorkspaceId = await receiver.enrollEmployee(
        context,
        identity,
        signal,
      );
      if (receiver.opening.has(operationId)) throw unavailable();
      receiver.opening.add(operationId);
      const root = await createEmployeeSessionAuthority(
        receiver.sessions,
        host,
        true,
      )
        .open(
          context,
          host,
          {
            ...selection,
            personId: host.personId,
            organizationId: host.organizationId,
            vmId: host.vmId,
            nativeWorkspaceId,
            cwd: '/work/employees/' + selection.employeeInstanceId,
          },
          signal,
          undefined,
          { operationId, lockSender },
        )
        .finally(() => receiver.opening.delete(operationId));
      const task = await ports.enqueue(
        root.nativeSessionId,
        {
          requestId,
          input: {
            delegation: issuer.proof,
            ...(issuer.fileProofIds.length && {
              returnFileProofIds: [...issuer.fileProofIds],
            }),
            teamReturnAuthorization: {
              grantEpoch: input.grantEpoch,
              ...(input.preferenceRevision === undefined
                ? { kind: 'built-in' as const }
                : { preferenceRevision: input.preferenceRevision }),
            },
            request: {
              sessionId: root.nativeSessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text: request.instructions }],
            },
          },
        },
        signal,
        async (tx, binding) => {
          const assertCurrent = await requireGrant(tx, binding);
          if (
            !isDeepStrictEqual(assertCurrent.fileProofIds, issuer.fileProofIds)
          )
            throw denied();
          await assertDEntryA2WriteOpen(tx, root, {
            pinRoot: true,
            publication: 'dispatch',
            signal,
          });
          assertCurrent();
          return assertCurrent;
        },
      );
      return { delegationId: task.id, state: task.state };
    },
  );
}

export function createAccountHostDelegate(
  entries: ReadonlyMap<string, Entry>,
  { taskRuntime }: Pick<AccountHostInbox, 'taskRuntime'>,
) {
  return async function delegate(
    entry: Entry,
    id: string,
    callId: string,
    messageId: string,
    grantEpoch: string,
    preferenceRevision: number | undefined,
    request: z.infer<typeof DEntryDelegationToolInputSchema>,
    signal: AbortSignal,
    history?: AccountTeamToolHistory,
    publishRoster?: (reply: TeamRosterReply, assertCurrent: () => void) => void,
  ) {
    const { host, guest, owner, job } = entry;
    if (entries.get(host.personId) !== entry || !guest || !owner || !job)
      throw unavailable();
    const enrollEmployee = guest.enrollEmployee;
    return runAccountTeamDelegation(
      {
        host,
        id,
        callId,
        messageId,
        grantEpoch,
        preferenceRevision,
        request,
        history,
      },
      signal,
      {
        jobId: job.jobId,
        rosterVerified: (subjects) =>
          noteAccountTeamRosterVerified(entry, id, grantEpoch, subjects),
        publishRoster: publishRoster
          ? (reply, assertCurrent) => {
              signal.throwIfAborted();
              entry.stop.signal.throwIfAborted();
              if (entries.get(host.personId) !== entry || entry.job !== job)
                throw denied();
              publishRoster(reply, assertCurrent);
            }
          : undefined,
        receiver: enrollEmployee && {
          enrollEmployee: (context, identity, signal) =>
            enrollEmployee.call(guest, context, identity, signal),
          sessions: guest.sessions,
          opening: (entry.openingDelegationRoots ??= new Set()),
        },
        enqueue: (...args) =>
          taskRuntime(entry, guest, owner).enqueueDelegation(...args),
      },
    );
  };
}

export type AccountHostDelegate = ReturnType<typeof createAccountHostDelegate>;
