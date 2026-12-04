import {
  readTeamTaskPluginGrant,
  TeamTaskPluginConflict,
  lockTeamTaskEmployee,
} from '@allrice/database/team-task-plugin';
import { readSubagentPluginGrant } from '@allrice/database/subagent-plugin';
import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import {
  accountModelAdapterForGuest,
  accountModelSelectionEnabled,
  resolveAccountModelRoute,
} from './account-model-selection.js';
import { setTimeout as delay } from 'node:timers/promises';
import type { ServerResponse } from 'node:http';
import { runAccountTeamTaskControl } from './account-team-task-control.js';
import { deliverAccountBrandMedia } from './account-brand-media-result.js';
import { reconcileAdoptedBrandMediaImage } from './account-brand-media-image-meter.js';
import {
  DEntryDelegationOriginSchema,
  DEntryDelegationStatusSchema,
  DEntryDelegationToolInputSchema,
  DEntryTeamReturnAuthorizationSchema,
  BrandMediaToolReadSchema,
  BrandMediaAiOutputSchema,
  BrandMediaAiTicketSchema,
  DEntryEmployeeSessionBindingSchema,
  DEntryGoalMutationReceiptSchema,
  DEntryGoalMutationSchema,
  DEntryGoalScopeSchema,
  type DEntryGoalMutation,
  type DEntryDelegationStatus,
  type accountAntCollabStateSchema,
  sameDEntryAccountHost,
  sameDEntryAccountVm,
  vocationalManagedTools,
  accountVocationalToolRefs,
  employeeSkillAuthorRef,
  type DEntryAccountHostKey,
  type DEntryAccountHostStop,
  type DEntryEmployeeSessionBinding,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  createDEntryTaskQueue,
  DEntryA2WriteFrozenError,
  DEntryAccountHostFenceError,
  assertDEntryA2WriteOpen,
  assertDEntryAccountHostReader,
  assertDEntryAccountHostWriter,
  assertBrandMediaAiTicket,
  assertDEntryBusinessRunOrigin,
  brandMediaAiScope,
  isAccountBrandMediaAiRoot,
  readBrandMediaAiReceipt,
  dEntryBusinessRootDigest,
  dEntryDelegationDeliveryIds,
  dEntryTeamReturnContext,
  dEntryTeamReturnRequestId,
  finishDEntryA2Write,
  getDatabase,
  getEmployeeInstance,
  hasUnsettledDEntryRootEffects,
  lockDEntryA2AttachmentOperation,
  lockBrandMediaAiSettlement,
  lockDEntryAccountModelSelection,
  openDEntryAccountThread,
  pinDEntryEmployeeSession,
  readAccountBrandMediaGrant,
  readAccountBrandMediaTool,
  readContentPrincipal,
  readActiveOfficialSkills,
  readCurrentPersonVmWakeEmployee,
  readCurrentPersonVmWakeRoster,
  readCurrentWorkspaceWriteContext,
  readDEntryDelegationEmployee,
  readDEntryEmployeeSessionOrigin,
  readPersonVmWakeRoster,
  readPersonAutomationRoster,
  readLockedDEntryTaskModelAdmission,
  recordDEntryA2Write,
  requireDEntryNativeIdentity,
  requireDEntryDelegationIssuer,
  type DEntryAccountHostStore,
  type DEntryTaskClaim,
  type DEntryTeamReturn,
  withDEntryBusinessAuthority,
} from '@allrice/database';
import {
  createDEntryEmployeeSessionGate,
  type DEntryEmployeeSessionNativePort,
} from '@allrice/d-entry-principal/policy';
import { EgressError } from '@allrice/egress-gateway';
import {
  PersonVmAccountAttestationFailed,
  PersonVmError,
  type MicrosandboxPersonVm,
  type PersonVmBinding,
  type PersonVmManagedJob,
  type PersonVmStore,
} from '@allrice/person-vm';
import { ApiSessionNotFound } from '@deepseek-ai/dsh-api-session-controller';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { z } from 'zod';
import { nativeSessionActiveFailure } from '../d-entry/session-change.js';
import {
  AccountAuthorityLeaseBusy,
  accountAuthorityTemporarilyUnavailable,
  awaitAccountAuthorityRead,
} from '../d-entry/account-stream-authority.js';
import { isCertainNativePromptRejection } from '../d-entry/principal-control.js';
import {
  readReleasedGuestProfile,
  readWorkerEmployeeWebSeal,
} from '../d-entry/released-profile.js';
import type {
  ProductionAccountControlService,
  ProductionAccountModelOwner,
} from '../person-vm/production-account-model.js';
import type {
  StageAAccountControlPort,
  StageAAccountGuestControl,
} from './account-runtime.js';
import type { DEntryAccountHostProcessPort } from './account-host-supervisor.js';
import { DEntryDelegationReturnTextLimit } from './account-delegation-wire.js';
import { createAccountTaskRuntime } from './account-task-runtime.js';
import {
  prepareAccountTeamReturn,
  teamReturnInstruction,
  teamReturnPreferenceMatches,
} from './account-team-return-authority.js';
import type {
  NativeDelegationInboxLookup,
  NativeInboxLookup,
} from './account-guest-control.js';
import { createAccountTaskObserver } from './account-task-observer.js';
import { createAccountGoalRuntime } from './account-goal-runtime.js';
import {
  joinFailedAccountPrompt,
  withAccountPromptScope,
} from './account-prompt-scope.js';
import { accountControlDiagnostic } from './startup-diagnostic.js';
import {
  createAccountRecoveryAuthority,
  readAccountRecoveryDecision,
  readAccountRecoveryPrompt,
} from './production-account-recovery.js';
import {
  createEmployeeSessionAuthority,
  nativePromptPreparationMs,
  type EmployeeInboxTransaction,
} from './employee-session-authority.js';
import {
  retryAccountPromptPreparation,
  type DEntryTaskNativeInbox,
} from './employee-task-queue.js';
import {
  nativeWebLaunchOnGuest,
  prepareNativeWebLaunch,
  type NativeWebLaunch,
  type NativeWebModelAdapter,
} from './launch.js';
import {
  accountPreviewPath,
  assertAccountPreviewBaseFile,
  type AccountPreviewRequest,
} from './account-workspace-preview.js';
import { openNativeWebOwner, type NativeWebOwner } from './owner.js';
import { accountGuestProviderProof } from './account-terminal-provider.js';
import {
  accountEmployeeToolPromptProof,
  accountWebSearchProof,
} from './account-employee-tool-guard.js';
import type { AccountAttachmentBody } from './attachment-diagnostics.js';
import { waitForPromptFact } from './prompt-observation.js';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';

import {
  accountDirectoryReply,
  accountDirectoryPath,
} from './account-workspace-sidebar.js';

const home = '/var/lib/allrice/host-private/dsh';
const denied = () => new DataAccessError('authorization_denied');

function sendAccountGuestWriteFrozen(response: ServerResponse) {
  response
    .writeHead(503, {
      'x-allrice-account-retry': 'a2-write-frozen',
      'cache-control': 'no-store',
    })
    .end();
}
const brandMediaReadRejected = '[person-vm] account BrandMedia read rejected';

type BrandMediaReadStage =
  | 'guest-generation'
  | 'resolve-authority'
  | 'root-origin'
  | 'egress-admission'
  | 'host-pin'
  | 'accepted-prompt'
  | 'business-authority'
  | 'records'
  | 'delivery';

function logBrandMediaReadFailure(stage: BrandMediaReadStage, error?: unknown) {
  const code = error instanceof Error && 'code' in error ? error.code : null;
  console.warn(brandMediaReadRejected, {
    stage,
    ...(error !== undefined && {
      code:
        code === 'authorization_denied' ||
        code === 'source_unavailable' ||
        code === '55P03' ||
        code === '57014' ||
        code === 'AUTHORIZATION_DENIED' ||
        code === 'LEASE_LOST' ||
        code === 'LEASE_CONFLICT'
          ? code
          : 'unavailable',
    }),
  });
}

const brandMediaReadSchemaPaths = new Set([
  'command',
  'generation',
  'args',
  'args.id',
  'args.requestId',
  'args.messageId',
  'args.cursor',
  'args.read',
  'args.read.grant',
  'args.read.input',
  'args.read.input.view',
  'args.read.input.articleId',
  'args.read.input.month',
  'args.read.input.timezone',
  'args.read.input.cursor',
  'args.read.input.cursor.createdAt',
  'args.read.input.cursor.id',
]);

function logBrandMediaReadSchemaFailure(error: z.ZodError) {
  const issue = error.issues[0];
  const path = issue?.path.map(String).join('.') ?? '';
  console.warn(brandMediaReadRejected, {
    stage: 'request-schema',
    zodPath: brandMediaReadSchemaPaths.has(path) ? path : '$',
    issueCode: issue?.code ?? 'unknown',
  });
}
const unavailable = () => new PersonVmError('RUNTIME_NOT_READY');

export function withAccountTeamDelegationAuthority<T>(
  input: {
    host: DEntryAccountHostKey;
    id: string;
    callId: string;
    messageId: string;
    grantEpoch: string;
    preferenceRevision: number;
  },
  signal: AbortSignal,
  readPreference: (signal: AbortSignal) => Promise<unknown>,
  issue: (
    issuer: Awaited<ReturnType<typeof requireDEntryDelegationIssuer>> & {
      proof: z.infer<typeof DEntryDelegationOriginSchema>;
    },
    requireGrant: (
      tx: Parameters<Parameters<typeof withDEntryBusinessAuthority>[2]>[1],
      binding: DEntryEmployeeSessionBinding,
    ) => Promise<void>,
  ) => Promise<T>,
) {
  const { host, id, callId, messageId, grantEpoch, preferenceRevision } = input;
  const requireGrant = async (
    tx: Parameters<Parameters<typeof withDEntryBusinessAuthority>[2]>[1],
    binding: DEntryEmployeeSessionBinding,
  ) => {
    // The same transaction that writes A4 holds the shared employee fence.
    // A lost database connection rolls back both the fence and the write.
    if (!(await lockTeamTaskEmployee(tx, binding)))
      throw new TeamTaskPluginConflict();
    await assertDEntryAccountHostWriter(tx, host, true);
    await assertDEntryA2WriteOpen(tx, binding);
    if ((await readTeamTaskPluginGrant(tx, binding, true)) !== grantEpoch)
      throw denied();
    const preference = z
      .strictObject({ enabled: z.boolean(), revision: z.int().nonnegative() })
      .parse(await readPreference(signal));
    if (!preference.enabled || preference.revision !== preferenceRevision)
      throw denied();
    signal.throwIfAborted();
  };
  return getDatabase()
    .begin(async (tx) => {
      await tx`set local lock_timeout = '500ms'`;
      await tx`set local statement_timeout = '1500ms'`;
      await assertDEntryAccountHostWriter(tx, host, true);
      const [running] = await tx<{ id: string }[]>`
        select id from allrice_d_entry_task_queue
        where person_id=${host.personId} and organization_id=${host.organizationId}
          and vm_id=${host.vmId} and native_session_id=${id} and source='prompt'
          and native_message_id=${messageId}
          and state='running' and claim_generation=${host.generation}
        for share`;
      if (!running) throw denied();
      const proof = { runId: running.id, nativeSessionId: id, callId };
      const current = await requireDEntryDelegationIssuer(tx, host, proof);
      await requireGrant(tx, current.binding);
      return { ...current, proof };
    })
    .then((issuer) => issue(issuer, requireGrant));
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
    cache?: Map<string, { messageId: string; result: string | null }>;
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
        input: { delegation: unknown };
      }[]
    >`
        select q.id,q.state,q.native_session_id,q.workspace_id,q.employee_instance_id,
          q.thread_id,q.request_id,q.native_message_id,q.input
        from allrice_d_entry_task_queue q
        where q.id=${id} and q.source='delegation' and q.vm_id=${host.vmId}
          and q.organization_id=${host.organizationId} and q.person_id=${host.personId}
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
  let result: string | null = null;
  if (row.state === 'succeeded' && row.native_message_id) {
    const cached = ports.cache?.get(id);
    if (cached?.messageId === row.native_message_id) result = cached.result;
    else {
      result = z
        .string()
        .max(forTeamReturn ? DEntryDelegationReturnTextLimit : 2048)
        .nullable()
        .parse(
          await ports.readResult(
            {
              id: row.native_session_id,
              messageId: row.native_message_id,
              requestId: row.request_id,
              ...(forTeamReturn && { forTeamReturn: true }),
            },
            signal,
          ),
        );
      await read();
      if (ports.cache) {
        if (ports.cache.size >= 128)
          ports.cache.delete(ports.cache.keys().next().value!);
        ports.cache.set(id, { messageId: row.native_message_id, result });
      }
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

export async function resolveAccountTeamReturn(
  host: DEntryAccountHostKey,
  delivery: DEntryTeamReturn,
  signal: AbortSignal,
  readStatus: (
    context: RequestContext,
    id: string,
  ) => Promise<DEntryDelegationStatus>,
  readPreference: (signal: AbortSignal) => Promise<unknown>,
) {
  signal.throwIfAborted();
  const authorization = DEntryTeamReturnAuthorizationSchema.parse(
    delivery.authorization,
  );
  const context = dEntryTeamReturnContext(host, delivery);
  const grantEpoch = await getDatabase().begin('read only', async (tx) => {
    await tx`set local statement_timeout = '1500ms'`;
    if (!(await readContentPrincipal(context, tx))?.writable) return null;
    return readTeamTaskPluginGrant(tx, {
      ...host,
      workspaceId: delivery.workspaceId,
      employeeInstanceId: delivery.employeeInstanceId,
    });
  });
  const confirmPreference = async (checking: AbortSignal) =>
    teamReturnPreferenceMatches(
      await readPreference(checking),
      authorization.preferenceRevision,
    );
  if (
    grantEpoch !== authorization.grantEpoch ||
    !(await confirmPreference(signal))
  )
    return null;
  const observations = await Promise.allSettled(
    delivery.members.map(async (member) => {
      try {
        if (
          member.authorization?.grantEpoch !== authorization.grantEpoch ||
          member.authorization.preferenceRevision !==
            authorization.preferenceRevision
        )
          return { status: 'unavailable', result: null };
        const status = await readStatus(context, member.id);
        const { employeeName } = await readDEntryDelegationEmployee(
          { ...context, workspaceId: status.workspaceId },
          status.employeeInstanceId,
        );
        return {
          memberId: member.id,
          employee: employeeName,
          status: status.state,
          result: status.result ?? null,
          task: member.description,
          threadId: status.threadId,
        };
      } catch (error) {
        if (error instanceof DEntryA2WriteFrozenError) throw error;
        if (
          (error instanceof DataAccessError &&
            (error.code === 'authorization_denied' ||
              error.code === 'not_found')) ||
          (error instanceof EmployeeInstanceError &&
            error.code === 'instance_archived')
        )
          return { status: 'unavailable', result: null };
        throw error;
      }
    }),
  );
  const results = observations.map((entry) => {
    if (entry.status === 'rejected') throw entry.reason;
    return entry.value;
  });
  signal.throwIfAborted();
  return {
    grantEpoch,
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

export function runAccountTeamDelegation(
  input: Parameters<typeof withAccountTeamDelegationAuthority>[0] & {
    request: z.infer<typeof DEntryDelegationToolInputSchema>;
  },
  signal: AbortSignal,
  ports: {
    readPreference: Parameters<typeof withAccountTeamDelegationAuthority>[2];
    receiver?: {
      enrollEmployee(
        context: RequestContext,
        identity: DEntryIdentity,
        signal: AbortSignal,
      ): Promise<string>;
      sessions: DEntryEmployeeSessionNativePort;
      opening: Set<string>;
    };
    enqueue: ReturnType<typeof createAccountTaskRuntime>['enqueueDelegation'];
  },
) {
  const { host, request } = input;
  return withAccountTeamDelegationAuthority(
    input,
    signal,
    ports.readPreference,
    async (issuer, requireGrant) => {
      if (request.operation === 'list') {
        const roster = await readPersonAutomationRoster(issuer.context, signal);
        return getDatabase().begin(async (tx) => {
          const current = await requireDEntryDelegationIssuer(
            tx,
            host,
            issuer.proof,
          );
          await requireGrant(tx, current.binding);
          const workspaces = new Set<string>();
          for (const workspaceId of new Set(
            roster.map(({ workspaceId }) => workspaceId),
          )) {
            if (
              (
                await readContentPrincipal(
                  { ...current.context, workspaceId },
                  tx,
                  true,
                )
              )?.writable
            )
              workspaces.add(workspaceId);
          }
          const colleagues = [];
          for (const { id, name, workspaceId } of roster) {
            if (
              id === current.binding.employeeInstanceId ||
              !workspaces.has(workspaceId)
            )
              continue;
            const employee = await readCurrentPersonVmWakeEmployee(
              tx,
              host,
              id,
              'dispatch',
            );
            if (employee?.workspaceId === workspaceId)
              colleagues.push({ id, name });
          }
          signal.throwIfAborted();
          return { colleagues };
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
      const { requestId, operationId } = dEntryDelegationDeliveryIds(
        issuer.proof.runId,
        target.employeeInstanceId,
        request.instructions,
      );
      const selection = await openDEntryAccountThread(
        context,
        {
          workspaceId: target.workspaceId,
          employeeInstanceId: target.employeeInstanceId,
        },
        operationId,
        signal,
        async (tx) => {
          const current = await requireDEntryDelegationIssuer(
            tx,
            host,
            issuer.proof,
          );
          await requireGrant(tx, current.binding);
        },
      );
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
          operationId,
        )
        .finally(() => receiver.opening.delete(operationId));
      const task = await ports.enqueue(
        root.nativeSessionId,
        {
          requestId,
          input: {
            delegation: issuer.proof,
            teamReturnAuthorization: {
              grantEpoch: input.grantEpoch,
              preferenceRevision: input.preferenceRevision,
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
        requireGrant,
      );
      return { delegationId: task.id, state: task.state };
    },
  );
}

export async function readCurrentAccountGuestSessionOrigin(
  host: DEntryAccountHostKey,
  nativeSessionId: string,
) {
  const origin = await readDEntryEmployeeSessionOrigin({
    organizationId: host.organizationId,
    personId: host.personId,
    vmId: host.vmId,
    nativeSessionId,
  });
  if (!origin) return null;
  const row = origin.binding;
  // The immutable A1 preset may be older than the employee's current
  // revision. Join current business ownership and the independent pin.
  const [current] = await getDatabase()<{ id: string }[]>`
      select id from allrice_chat_sessions s
      where s.id=${row.threadId} and s.organization_id=${row.organizationId}
        and s.workspace_id=${row.workspaceId} and s.owner_id=${row.personId}
        and s.employee_instance_id=${row.employeeInstanceId}
        and s.archived_at is null and s.visibility='private'
        and s.execution_generation='4.0'`;
  if (!current) return null;
  const employee = await getDatabase().begin((tx) =>
    readCurrentPersonVmWakeEmployee(tx, host, row.employeeInstanceId),
  );
  return employee?.workspaceId === row.workspaceId ? origin : null;
}

async function hasActiveDelegation(
  tx: Parameters<typeof assertDEntryA2WriteOpen>[0],
  session: DEntryEmployeeSessionBinding,
) {
  const [delegated] = await tx`select id from allrice_d_entry_task_queue
      where person_id=${session.personId} and organization_id=${session.organizationId}
        and vm_id=${session.vmId} and native_session_id=${session.nativeSessionId}
        and source='delegation' and state in ('dispatching','running','recovering','uncertain')
      limit 1`;
  return delegated !== undefined;
}

export function readAccountGuestTeamGrant(
  session: DEntryEmployeeSessionBinding,
  forExecution?: true,
  transaction?: Parameters<typeof assertDEntryA2WriteOpen>[0],
) {
  if (session.parentNativeSessionId !== null) throw denied();
  const read = async (tx: Parameters<typeof assertDEntryA2WriteOpen>[0]) => {
    await assertDEntryA2WriteOpen(tx, session);
    // Keep the user's opt-in while the receiver is running a delegated turn.
    const blocked = forExecution && (await hasActiveDelegation(tx, session));
    const epoch = await readTeamTaskPluginGrant(tx, session);
    return {
      epoch,
      ...(epoch && blocked && { delegationActive: true as const }),
    };
  };
  return transaction ? read(transaction) : getDatabase().begin(read);
}

export function readAccountGuestSubagentGrant(
  session: DEntryEmployeeSessionBinding,
  transaction?: Parameters<typeof assertDEntryA2WriteOpen>[0],
) {
  const read = async (tx: Parameters<typeof assertDEntryA2WriteOpen>[0]) => {
    await assertDEntryA2WriteOpen(tx, session);
    // An A4 Team delivery or return reserves a delegation Run. A native
    // subagent can wake the root after that Run's turn has ended.
    if (await hasActiveDelegation(tx, session)) return { epoch: null };
    return { epoch: await readSubagentPluginGrant(tx, session) };
  };
  return transaction ? read(transaction) : getDatabase().begin(read);
}

export async function readAccountGuestSession(input: {
  session: DEntryEmployeeSessionBinding;
  request: z.infer<typeof AccountGuestReadSessionRequestSchema>['args'];
  adapter?: Pick<NativeWebModelAdapter, 'vocationalTools'>;
  requestId: string;
  signal: AbortSignal;
}) {
  const { session, request, signal } = input;
  if (session.nativeSessionId !== request.id) throw denied();
  return getDatabase().begin(async (tx) => {
    await assertDEntryA2WriteOpen(tx, session);
    const currentPeers = await Promise.all(
      [...new Set(request.peers)]
        .filter((id) => id !== session.employeeInstanceId)
        .map((id) => readCurrentPersonVmWakeEmployee(tx, session, id)),
    );
    const peerEmployeeIds = currentPeers.flatMap((peer) =>
      peer ? [peer.employeeInstanceId] : [],
    );
    const binding = session;
    if (!request.vocational) return { binding, peerEmployeeIds };
    if (
      !input.adapter?.vocationalTools?.length ||
      session.parentNativeSessionId !== null
    )
      return { binding, peerEmployeeIds, vocational: [] };
    // These managed tools require a directly adopted human prompt. A queued
    // colleague turn uses its own narrower authority and must not advertise them.
    if (await hasActiveDelegation(tx, session))
      return { binding, peerEmployeeIds, vocational: [] };
    const { skills } = await readActiveOfficialSkills(
      // The authenticated Host already proved the native session. Project
      // the owner's enabled tools without fabricating a browser login.
      {
        actor: { type: 'user', id: session.personId },
        organizationId: session.organizationId,
        workspaceId: session.workspaceId,
        requestId: input.requestId,
      },
      session.employeeInstanceId,
      signal,
      tx,
      vocationalManagedTools,
    );
    return {
      binding,
      peerEmployeeIds,
      vocational: [
        ...new Set(
          skills.flatMap(({ source }) =>
            accountVocationalToolRefs(source).filter(
              (ref) =>
                ref !== employeeSkillAuthorRef ||
                input.adapter?.vocationalTools?.some(
                  (tool) => tool.ref === ref,
                ),
            ),
          ),
        ),
      ],
    };
  });
}

class AccountGuestIdentityMismatch extends PersonVmError {
  constructor() {
    super('AUTHORIZATION_DENIED');
  }
}
class AccountGuestProviderRetired extends PersonVmError {
  constructor() {
    super('RUNTIME_NOT_READY');
  }
}

export async function requireAccountGuestProviders(
  evidence: object,
  stopExactJob: () => Promise<unknown>,
  active: AbortSignal,
  requiredToolPrompt?: typeof accountEmployeeToolPromptProof,
  webSearchEnabled?: boolean,
) {
  const webSearch = 'webSearch' in evidence ? evidence.webSearch : undefined;
  if (
    'providers' in evidence &&
    evidence.providers === accountGuestProviderProof &&
    (requiredToolPrompt === undefined ||
      ('toolPrompt' in evidence &&
        evidence.toolPrompt === requiredToolPrompt)) &&
    (webSearchEnabled === undefined ||
      webSearch === (webSearchEnabled ? accountWebSearchProof : undefined))
  )
    return;
  // A retained Host may precede this Worker. Join only the authenticated
  // managed job, so A3 can replace it without reusing incompatible controls.
  await stopExactJob();
  active.throwIfAborted();
  throw new AccountGuestProviderRetired();
}

const nativeId = z.string().min(1).max(256);
const inboxFacts = z.strictObject({
  messageId: nativeId,
  cursor: z.number().int().nonnegative(),
  observedCursor: z.number().int().nonnegative(),
  terminal: z.enum(['succeeded', 'failed']).nullable(),
});
const reverseWriteArgs = z.strictObject({
  id: nativeId,
  operationId: z.uuid(),
});
export const AccountGuestReadSessionRequestSchema = z.strictObject({
  command: z.literal('read-session'),
  generation: z.uuid(),
  args: z.strictObject({
    id: nativeId,
    peers: z.array(z.uuid()).optional(),
    vocational: z.literal(true).optional(),
  }),
});
const brandMediaOptionalToolFields = new Set([
  'articleId',
  'month',
  'timezone',
  'cursor',
]);
// Responses can encode an omitted tool option as null. Normalize only those
// exact options on the native wire before the existing strict read validation.
const nativeBrandMediaReadInput = z.preprocess((value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, data]) => data !== null || !brandMediaOptionalToolFields.has(key),
    ),
  );
}, BrandMediaToolReadSchema);
const reverseRequest = z.discriminatedUnion('command', [
  z.strictObject({
    command: z.literal('delegate'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      callId: nativeId,
      messageId: nativeId,
      grantEpoch: z.uuid(),
      preferenceRevision: z.int().nonnegative(),
      request: DEntryDelegationToolInputSchema,
    }),
  }),
  z.strictObject({
    command: z.literal('authorize-goal'),
    generation: z.uuid(),
    args: z.strictObject({
      scope: DEntryGoalScopeSchema,
      mutation: DEntryGoalMutationSchema,
    }),
  }),
  z.strictObject({
    command: z.literal('authorize-goal-round'),
    generation: z.uuid(),
    args: z.strictObject({ scope: DEntryGoalScopeSchema }),
  }),
  z.strictObject({
    command: z.literal('record-goal-mutation'),
    generation: z.uuid(),
    args: z.strictObject({
      scope: DEntryGoalScopeSchema,
      receipt: DEntryGoalMutationReceiptSchema,
    }),
  }),
  AccountGuestReadSessionRequestSchema,
  z.strictObject({
    command: z.literal('read-model'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('read-ant-collab-grant'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      forExecution: z.literal(true).optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('read-brand-media-grant'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('brand-media-ai'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      requestId: nativeId,
      messageId: nativeId,
      cursor: z.int().nonnegative(),
      output: BrandMediaAiOutputSchema.optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('read-subagent-grant'),
    generation: z.uuid(),
    args: z.strictObject({ id: nativeId }),
  }),
  z.strictObject({
    command: z.literal('brand-media'),
    generation: z.uuid(),
    args: z.strictObject({
      id: nativeId,
      requestId: nativeId,
      messageId: nativeId,
      cursor: z.int().nonnegative(),
      read: z.strictObject({
        grant: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
        input: nativeBrandMediaReadInput,
      }),
    }),
  }),
  z.strictObject({
    command: z.literal('register-child'),
    generation: z.uuid(),
    args: z.strictObject({
      parent: nativeId,
      id: nativeId,
      subagentGrantEpoch: z.uuid().optional(),
    }),
  }),
  z.strictObject({
    command: z.literal('begin-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
  z.strictObject({
    command: z.literal('begin-terminal-a2-write'),
    generation: z.uuid(),
    args: reverseWriteArgs.extend({ issuedAt: z.int().positive() }),
  }),
  z.strictObject({
    command: z.enum([
      'finish-a2-write',
      'finish-ant-collab',
      'discard-terminal-a2-write',
    ]),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
  z.strictObject({
    command: z.enum([
      'begin-attachment',
      'publish-attachment',
      'finish-attachment',
    ]),
    generation: z.uuid(),
    args: reverseWriteArgs,
  }),
]);
type WebGuest = Awaited<
  ReturnType<MicrosandboxPersonVm['openAccountWebGuest']>
>;
type EmployeeProfile = Pick<
  DEntryIdentity,
  | 'workspaceId'
  | 'employeeInstanceId'
  | 'employeeRevision'
  | 'employeeVersionId'
>;
type Entry = {
  activityOffset?: number;
  unpublished?: true;
  host: DEntryAccountHostKey;
  secret: string;
  launch: NativeWebLaunch;
  adapter?: NativeWebModelAdapter;
  web: WebGuest;
  stop: AbortController;
  exactStop?: AbortController;
  profiles: Map<string, EmployeeProfile>;
  job?: PersonVmManagedJob;
  opening?: Promise<void>;
  reattaching?: Promise<void>;
  nextAttachAt?: number;
  failure?: unknown;
  owner?: NativeWebOwner;
  guest?: StageAAccountGuestControl;
  model?: Awaited<ReturnType<ProductionAccountModelOwner['currentModel']>>;
  tasks?: ReturnType<typeof createAccountTaskRuntime>;
  goals?: ReturnType<typeof createAccountGoalRuntime>;
  goalAvailable?: boolean;
  goalExpected?: boolean;
  retiring?: Promise<void>;
  terminalAdmission?: {
    pending: Map<string, Promise<void>>;
    discarded: Map<string, number>;
  };
  delegationResults?: Map<string, { messageId: string; result: string | null }>;
  openingDelegationRoots?: Set<string>;
};

export function createProductionStageAAccountControl(input: {
  native: Pick<MicrosandboxPersonVm, 'openAccountWebGuest'>;
  vmStore: Pick<PersonVmStore, 'read'>;
  store: DEntryAccountHostStore;
  lifetime: AbortSignal;
  readEgress(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<{
    origin: string;
    capability: string;
  }>;
  configuration: {
    publicOrigin: string;
    cliPath: string;
    startupTimeoutMs: number;
    terminalEnabled: boolean;
    cleanupTimeoutMs: number;
    nativeMemoryEnabled: boolean;
    nativeGoalEnabled?: boolean;
  };
  prepareGuestModelAdapter(
    binding: PersonVmBinding,
    signal: AbortSignal,
  ): Promise<NativeWebModelAdapter>;
  accountWebSearchEnabled?(): boolean;
}) {
  const entries = new Map<string, Entry>();
  const uploads = new Map<
    string,
    {
      entry: Entry;
      sessionId: string;
      context: RequestContext;
      lifetime: AbortSignal;
      settling: boolean;
      begin?: Promise<void>;
      published?: true;
      finished?: true;
    }
  >();
  const previousOwners = new Map<
    string,
    {
      host: DEntryAccountHostKey;
      jobId: string;
      recovery: Promise<Extract<
        DEntryAccountHostStop,
        { kind: 'job-joined' }
      > | void>;
    }
  >();

  const terminalRegistrationMs = 120_000;
  const terminalClockSkewMs = 30_000;
  function terminalAdmissions(entry: Entry) {
    const terminals = (entry.terminalAdmission ??= {
      pending: new Map(),
      discarded: new Map(),
    });
    const now = Date.now();
    for (const [operationId, until] of terminals.discarded)
      if (until <= now) terminals.discarded.delete(operationId);
    return terminals;
  }
  function assertTerminalRegistrationFresh(issuedAt: number) {
    const age = Date.now() - issuedAt;
    if (age >= terminalRegistrationMs || age < -terminalClockSkewMs)
      throw denied();
  }

  async function assertPhysical(
    binding: PersonVmBinding,
    signal: AbortSignal,
    guestRead = false,
  ) {
    signal.throwIfAborted();
    const vm = await waitForPromptFact(
      input.vmStore.read(binding.personId),
      signal,
    );
    const sameVm =
      vm?.instanceId &&
      sameDEntryAccountVm(binding, { ...vm, instanceId: vm.instanceId });
    if (guestRead && vm?.instanceId && !sameVm)
      throw new PersonVmError('AUTHORIZATION_DENIED');
    if (
      !vm?.instanceId ||
      !sameVm ||
      vm.phase !== 'running' ||
      !vm.diskRetained ||
      !vm.nativeCreated
    )
      throw new PersonVmError('LEASE_LOST');
    if (vm.leaseOwner) {
      if (
        vm.egressReceipt &&
        vm.leaseExpiresAt &&
        Date.parse(vm.leaseExpiresAt) > Date.now()
      )
        throw new AccountAuthorityLeaseBusy();
      throw new PersonVmError('LEASE_LOST');
    }
    signal.throwIfAborted();
  }

  async function assertExact(
    entry: Entry,
    signal: AbortSignal,
    allowStarting = false,
    guestReadJobId?: string,
  ) {
    entry.stop.signal.throwIfAborted();
    let busy: AccountAuthorityLeaseBusy | undefined;
    try {
      await assertPhysical(entry.host, signal, guestReadJobId !== undefined);
    } catch (error) {
      if (!(error instanceof AccountAuthorityLeaseBusy)) throw error;
      busy = error;
    }
    const row = await waitForPromptFact(
      input.store.read(entry.host.personId),
      signal,
    );
    const stopping =
      row?.phase === 'stopping' && (busy || row.stopReason === 'idle');
    if (
      entries.get(entry.host.personId) !== entry ||
      !entry.job ||
      !row ||
      !sameDEntryAccountHost(entry.host, row.key) ||
      row.jobId !== entry.job.jobId ||
      (guestReadJobId !== undefined && row.jobId !== guestReadJobId) ||
      (row.phase !== 'running' &&
        !(allowStarting && row.phase === 'starting') &&
        !stopping)
    ) {
      if (guestReadJobId !== undefined)
        throw new PersonVmError('AUTHORIZATION_DENIED');
      throw unavailable();
    }
    signal.throwIfAborted();
    if (busy || stopping) throw busy ?? new AccountAuthorityLeaseBusy();
  }

  // A restarted Worker loses upload grants. The trusted Guest's finish
  // receipt can still address only the corresponding attachment write.
  function attachmentWriteId(
    entry: Entry,
    sessionId: string,
    operationId: string,
  ) {
    const hex = createHmac('sha256', entry.secret)
      .update(JSON.stringify(['attachment', sessionId, operationId]))
      .digest('hex');
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      '8' + hex.slice(13, 16),
      'a' + hex.slice(17, 20),
      hex.slice(20, 32),
    ].join('-');
  }

  function address({ host }: Entry, nativeSessionId: string) {
    return {
      organizationId: host.organizationId,
      personId: host.personId,
      vmId: host.vmId,
      nativeSessionId,
    };
  }

  function currentOrigin(entry: Entry, nativeSessionId: string) {
    return readCurrentAccountGuestSessionOrigin(entry.host, nativeSessionId);
  }

  async function delegate(
    entry: Entry,
    id: string,
    callId: string,
    messageId: string,
    grantEpoch: string,
    preferenceRevision: number,
    request: z.infer<typeof DEntryDelegationToolInputSchema>,
    signal: AbortSignal,
  ) {
    const { host, guest, owner } = entry;
    if (!guest || !owner) throw unavailable();
    const enrollEmployee = guest.enrollEmployee;
    return runAccountTeamDelegation(
      { host, id, callId, messageId, grantEpoch, preferenceRevision, request },
      signal,
      {
        readPreference: (active) =>
          call(
            entry,
            'read-ant-collab-preference',
            { id, grantEpoch },
            active,
            owner,
            async (checking) => {
              checking.throwIfAborted();
              if (
                entries.get(host.personId) !== entry ||
                entry.owner !== owner ||
                entry.stop.signal.aborted
              )
                throw denied();
            },
          ),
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
  }

  function delegationStatus(
    entry: Entry,
    owner: NativeWebOwner,
    context: RequestContext,
    id: string,
    signal: AbortSignal,
    forTeamReturn = false,
  ) {
    return readAccountDelegationStatus(entry.host, context, id, signal, {
      forTeamReturn,
      assertCurrent: (active) => assertExact(entry, active, true),
      readResult: (request, active) =>
        call(entry, 'read-delegation-result', request, active, owner),
      ...(!forTeamReturn && { cache: (entry.delegationResults ??= new Map()) }),
    });
  }

  function withAccountSessionAuthority<T>(
    entry: Entry,
    context: RequestContext,
    sessionId: string,
    signal: AbortSignal,
    apply: Parameters<typeof withDEntryBusinessAuthority<T>>[2],
  ) {
    return withDEntryBusinessAuthority(
      {
        address: address(entry, sessionId),
        host: entry.host,
        source: { kind: 'human', context },
      },
      signal,
      apply,
      (run) => input.store.withWriter(entry.host, ({ tx }) => run(tx)),
    );
  }

  async function call(
    entry: Entry,
    command: string,
    args: object,
    signal: AbortSignal,
    owner: NativeWebOwner,
    assertCurrent = (active: AbortSignal) => assertExact(entry, active, true),
    beforeSend?: () => void,
  ): Promise<unknown> {
    const raw = await owner.readAccountControl(
      entry.secret,
      JSON.stringify({ generation: entry.host.generation, command, args }),
      assertCurrent,
      AbortSignal.any([signal, owner.revoked]),
      beforeSend,
    );
    const active = nativeSessionActiveFailure.safeParse(raw);
    if (active.success) throw active.data;
    if (
      z.object({ code: z.literal('session/not-found') }).safeParse(raw).success
    )
      throw new ApiSessionNotFound();
    return z.strictObject({ value: z.unknown() }).parse(raw).value;
  }

  function readStoredTeamPreference(entry: Entry, owner: NativeWebOwner) {
    return (id: string, grantEpoch: string, signal: AbortSignal) =>
      call(
        entry,
        'read-ant-collab-preference',
        { id, grantEpoch, storedOnly: true },
        signal,
        owner,
        async (active) => {
          // The caller either pins the Host in PG or separately rechecks it
          // when enqueuing a return. Do not reenter the pool under that pin.
          active.throwIfAborted();
          entry.stop.signal.throwIfAborted();
          owner.revoked.throwIfAborted();
          if (
            entries.get(entry.host.personId) !== entry ||
            entry.owner !== owner
          )
            throw unavailable();
        },
      );
  }

  async function antActivity(
    entry: Entry,
    owner: NativeWebOwner,
    signal: AbortSignal,
    lead?: string,
    assertCurrent?: (active: AbortSignal) => Promise<void>,
  ) {
    return z
      .strictObject({ busy: z.boolean(), revision: z.int().nonnegative() })
      .parse(
        await call(entry, 'ant-busy', { lead }, signal, owner, assertCurrent),
      );
  }

  function readInbox(
    entry: Entry,
    id: string,
    wanted: NativeInboxLookup,
    signal: AbortSignal,
    owner: NativeWebOwner,
  ) {
    return call(entry, 'read-inbox', { id, ...wanted }, signal, owner).then(
      (raw) => inboxFacts.nullable().parse(raw),
    );
  }

  async function assertCarrier(
    entry: Entry,
    owner: NativeWebOwner,
    signal: AbortSignal,
  ) {
    owner.revoked.throwIfAborted();
    await assertExact(entry, signal);
    if (entry.owner !== owner) throw unavailable();
    owner.revoked.throwIfAborted();
  }

  function goalRuntime(entry: Entry, owner: NativeWebOwner) {
    return (entry.goals ??= createAccountGoalRuntime({
      host: entry.host,
      queue: createDEntryTaskQueue(undefined, input.store, {
        requireCutover: true,
      }),
      lifetime: owner.revoked,
      invoke: (command, args, signal) =>
        call(entry, command, args, signal, owner),
    }));
  }

  function guestControl(
    entry: Entry,
    job: PersonVmManagedJob,
    owner: NativeWebOwner,
  ) {
    const invoke = (command: string, args: object, signal: AbortSignal) =>
      call(entry, command, args, signal, owner);
    const sessions: DEntryEmployeeSessionNativePort = {
      async ensurePreset(preset, signal = owner.revoked) {
        z.null().parse(await invoke('ensure-preset', { preset }, signal));
      },
      async create(args) {
        return z
          .object({ sessionId: nativeId, agentPreset: nativeId.optional() })
          .parse(await invoke('create-session', args, owner.revoked));
      },
      async inspect(id, workspaceId, signal) {
        const raw = await invoke(
          'inspect-session',
          { id, workspaceId },
          signal,
        );
        const value = z
          .strictObject({
            nativeSessionId: nativeId,
            parentNativeSessionId: nativeId.nullable(),
            nativeWorkspaceId: nativeId.optional(),
            cwd: z.string().optional(),
            agentPreset: nativeId.optional(),
            liveAgentPreset: nativeId.nullish(),
            started: z.boolean(),
            subagent: z.boolean(),
          })
          .parse(raw);
        return {
          ...value,
          nativeWorkspaceId: value.nativeWorkspaceId,
          cwd: value.cwd,
          agentPreset: value.agentPreset,
          liveAgentPreset: value.liveAgentPreset,
        };
      },
      async selectBlankPreset(id, preset, signal = owner.revoked) {
        z.null().parse(
          await invoke('select-blank-preset', { id, preset }, signal),
        );
      },
    };
    const current = (active: AbortSignal) =>
      assertCarrier(entry, owner, active);
    const enrollEmployee: NonNullable<
      StageAAccountGuestControl['enrollEmployee']
    > = async (context, identity, signal) => {
      if (
        !context.sessionId ||
        context.actor.type !== 'user' ||
        context.actor.id !== entry.host.personId ||
        identity.personId !== entry.host.personId ||
        context.organizationId !== entry.host.organizationId ||
        identity.organizationId !== entry.host.organizationId ||
        (context.workspaceId !== null &&
          context.workspaceId !== identity.workspaceId)
      )
        throw denied();
      const active = AbortSignal.any([
        signal,
        owner.revoked,
        AbortSignal.timeout(3_000),
      ]);
      const { employeeInstanceId, workspaceId } = identity;
      const enrolled = await input.store.withWriter(
        entry.host,
        async ({ tx }) => {
          await tx`set local lock_timeout='500ms'`;
          await tx`set local statement_timeout='1500ms'`;
          const principal = await readContentPrincipal(
            { ...context, workspaceId },
            tx,
            true,
          );
          const roster =
            principal?.writable &&
            (await readPersonVmWakeRoster(
              tx,
              entry.host,
              [identity],
              'dispatch',
            ));
          const profile = roster ? roster.entries[0] : undefined;
          if (!profile) throw denied();
          active.throwIfAborted();
          const workspace = nativeId.parse(
            await invoke(
              'workspace-enroll',
              {
                employeeInstanceId,
                workspaceId,
              },
              active,
            ),
          );
          active.throwIfAborted();
          return { workspace, profile };
        },
      );
      await current(active);
      entry.profiles.set(employeeInstanceId, enrolled.profile);
      return enrolled.workspace;
    };
    const guest: StageAAccountGuestControl = {
      host: entry.host,
      jobId: job.jobId,
      revoked: owner.revoked,
      async startTaskObserver(signal) {
        await current(signal);
        taskRuntime(entry, guest, owner).revoked.throwIfAborted();
      },
      sessions,
      history: {
        async rename(id, title, signal) {
          z.null().parse(await invoke('rename', { id, title }, signal));
        },
        async readTitle(id, signal) {
          return (
            z
              .string()
              .nullable()
              .parse(await invoke('read-title', { id }, signal)) ?? undefined
          );
        },
        async archive(id, archived, stopActivity, signal) {
          z.null().parse(
            await invoke('archive', { id, archived, stopActivity }, signal),
          );
        },
        async readArchived(id, signal) {
          return z
            .boolean()
            .parse(await invoke('read-archived', { id }, signal));
        },
      },
      async employeeWorkspace(id, signal) {
        return nativeId
          .nullable()
          .parse(await invoke('workspace', { id }, signal));
      },
      enrollEmployee,
      async editor(context, editor, signal) {
        const employee = await requireDEntryNativeIdentity(context, {
          workspaceId: editor.employee.workspaceId,
          employeeInstanceId: editor.employee.employeeInstanceId,
          threadId: editor.threadId,
        });
        await current(signal);
        await enrollEmployee(context, employee, signal);
        const ready = owner.controlReady();
        return { authenticated: ready, editorReady: ready, canSend: ready };
      },
      async activity(signal) {
        const { complete, work } = await owner.readNativeActivity(
          current,
          signal,
        );
        return {
          binding: entry.host,
          observedAt: new Date().toISOString(),
          state: complete ? 'known' : 'unknown',
          activeTurns: Number(work.has('turn') || work.has('goal')),
          activeJobs: Number(work.has('job') || work.has('schedule')),
          activeSubtasks: Number(
            work.has('subagent') ||
              (await antActivity(entry, owner, signal)).busy,
          ),
          pendingApprovals: 0,
        };
      },
      async assertScheduledReady(signal) {
        await owner.readScheduleCatalog(current, signal);
      },
      scheduleRetirement: {
        async active(signal) {
          const catalog = await owner.readScheduleCatalog(current, signal);
          return catalog
            .filter(({ status }) => status === 'active')
            .map(({ id, sessionId }) => ({
              id: String(id),
              sessionId: String(sessionId),
            }));
        },
        async delete(request, signal) {
          const result = await owner.runSchedule(
            'schedule/delete',
            { request },
            current,
            signal,
          );
          if (!result.ok) throw unavailable();
          const readBack = await owner.readScheduleCatalog(current, signal);
          if (
            readBack.some(
              ({ id, sessionId, status }) =>
                id === request.id &&
                sessionId === request.sessionId &&
                status === 'active',
            )
          )
            throw unavailable();
        },
      },
    };
    return guest;
  }

  async function openControl(
    entry: Entry,
    job: PersonVmManagedJob,
    active: AbortSignal,
  ) {
    const host = entry.host;
    const exact = () => assertExact(entry, active, true);
    const owner = await openNativeWebOwner({
      account: true,
      retainedAccountJob: true,
      scope: {
        binding: host,
        signal: active,
        assertCurrent: exact,
        async launch(_command, _dispatch, own) {
          await exact();
          own?.(job);
          return job;
        },
        readNativeWebGuestAddress: entry.web.readNativeWebGuestAddress,
        readNativeWebAuth: entry.web.readNativeWebAuth,
      },
      launch: entry.launch,
      vm: {
        async assertCurrentBinding(context, binding, current) {
          if (
            !sameDEntryAccountVm(binding, host) ||
            context.organizationId !== host.organizationId ||
            context.actor.type !== 'user' ||
            context.actor.id !== host.personId
          )
            throw denied();
          await assertExact(entry, current);
        },
      },
      cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
      lifetime: AbortSignal.any([input.lifetime, entry.stop.signal]),
    });
    try {
      const evidence = await call(entry, 'prove', {}, active, owner);
      if (!evidence || typeof evidence !== 'object' || !('host' in evidence))
        throw unavailable();
      if (!sameDEntryAccountHost(host, evidence.host as DEntryAccountHostKey))
        throw new AccountGuestIdentityMismatch();
      await exact();
      await requireAccountGuestProviders(
        evidence,
        () => job.cancelAndWait(active),
        active,
        accountEmployeeToolPromptProof,
        input.accountWebSearchEnabled?.() ??
          entry.adapter?.webSearchEnabled ??
          false,
      );
      const goalAvailable = z
        .object({ goalEnabled: z.literal(true) })
        .safeParse(evidence).success;
      if (entry.goalExpected === true && !goalAvailable) throw unavailable();
      entry.goalAvailable = goalAvailable;
      entry.adapter = accountModelAdapterForGuest(entry.adapter, evidence);
    } catch (error) {
      await owner.releaseUnpublishedAccountCarrier(host);
      throw error;
    }
    if (entry.owner && entry.owner !== owner)
      entry.activityOffset =
        (entry.activityOffset ?? 0) + entry.owner.nativeActivityRevision() + 1;
    entry.owner = owner;
    entry.goals = undefined;
    entry.guest = guestControl(entry, job, owner);
    entry.unpublished = undefined;
    entry.model = {
      key: host,
      guest: owner,
      sessions: entry.guest.sessions,
      readTeamReturnPreference: readStoredTeamPreference(entry, owner),
      openAiSolHigh: entry.adapter?.accountModelSelection?.openAiSolHigh,
      ...(entry.goalAvailable &&
        input.configuration.nativeGoalEnabled && {
          async readGoalAttempt(id, fact, signal) {
            if (fact.nativeInstanceId !== job.jobId) throw denied();
            await assertCarrier(entry, owner, signal);
            const receipt = await goalRuntime(entry, owner).readRound(
              id,
              fact,
              signal,
            );
            await assertCarrier(entry, owner, signal);
            return receipt;
          },
        }),
      async readAcceptedMessage(id, messageId, signal) {
        if (!(await currentOrigin(entry, id))) throw denied();
        return readInbox(
          entry,
          id,
          { messageId, source: 'schedule' },
          signal,
          owner,
        );
      },
      async readAcceptedPrompt(prompt, signal) {
        if (!(await currentOrigin(entry, prompt.sessionId))) throw denied();
        return readInbox(
          entry,
          prompt.sessionId,
          {
            messageId: prompt.messageId,
            requestId: prompt.requestId,
            scopeId: prompt.scopeId,
            source: 'prompt',
          },
          signal,
          owner,
        );
      },
    };
  }

  function closeAccountTasks(entry: Entry, signal: AbortSignal) {
    return entry.tasks?.close(
      AbortSignal.any([
        signal,
        AbortSignal.timeout(input.configuration.cleanupTimeoutMs),
      ]),
    );
  }

  function requestAttachment(entry: Entry, job: PersonVmManagedJob) {
    if (entry.reattaching || Date.now() < (entry.nextAttachAt ?? 0)) return;
    const oldOwner = entry.owner;
    if (
      oldOwner &&
      (!entry.guest?.revoked?.aborted || oldOwner.jobExited.aborted)
    )
      return;
    const active = AbortSignal.any([
      input.lifetime,
      entry.stop.signal,
      AbortSignal.timeout(input.configuration.startupTimeoutMs),
    ]);
    let stage = 'verify-host';
    const attempt = Promise.resolve().then(async () => {
      await assertExact(entry, active, true);
      if (oldOwner) {
        stage = 'close-account-tasks';
        await closeAccountTasks(entry, active);
        stage = 'release-old-carrier';
        await oldOwner.releaseLostAccountCarrier(entry.host);
        await assertExact(entry, active, true);
        entry.tasks = undefined;
      }
      stage = 'open-account-carrier';
      await openControl(entry, job, active);
    });
    entry.reattaching = attempt;
    void attempt
      .catch((error: unknown) => {
        if (
          error instanceof AccountGuestIdentityMismatch ||
          (stage !== 'close-account-tasks' &&
            error instanceof PersonVmError &&
            error.code === 'CLEANUP_INCOMPLETE')
        )
          entry.failure = error;
        entry.nextAttachAt = Date.now() + 1_000;
        console.warn(
          '[person-vm] account Host carrier reattachment unconfirmed',
          { stage, ...accountControlDiagnostic(error, active) },
        );
      })
      .finally(() => {
        if (entry.reattaching === attempt) entry.reattaching = undefined;
      });
  }

  async function retire(
    entry: Entry,
    reason: 'shutdown' | 'job-joined' | 'vm-stopped',
    signal: AbortSignal,
  ) {
    // Both callers verify the original binding and an exact native exit
    // before handing it to retirement. Normal Worker shutdown is not proof.
    if (reason !== 'shutdown')
      (entry.exactStop ??= new AbortController()).abort();
    if (!entry.retiring) {
      entry.retiring = (async () => {
        entry.stop.abort(new PersonVmError('LEASE_LOST'));
        await entry.opening;
        await Promise.allSettled([entry.reattaching]);
        const owner = entry.owner;
        const settled = await Promise.allSettled([
          closeAccountTasks(entry, signal),
          (async () => {
            if (!owner) {
              if (reason === 'shutdown' && entry.job)
                await entry.job.cancelAndWait(signal);
              return;
            }
            if (reason === 'vm-stopped')
              return owner.retireAfterNativeStop(entry.host, signal);
            if (reason === 'job-joined' && entry.job)
              return owner.retireAfterConfirmedJobExit(
                entry.host,
                entry.job.jobId,
                signal,
              );
            if (owner.releasedAccountCarrier() && entry.job) {
              await entry.job.cancelAndWait(signal);
              return owner.retireAfterConfirmedJobExit(
                entry.host,
                entry.job.jobId,
                signal,
              );
            }
            const joined = owner.retireAfterJobExit(entry.host);
            if (joined) return joined;
            try {
              await owner.close();
            } catch (cause) {
              const exitedDuringClose = owner.retireAfterJobExit(entry.host);
              if (!exitedDuringClose) throw cause;
              await exitedDuringClose;
            }
          })(),
        ]);
        const failures = settled.flatMap((result) =>
          result.status === 'rejected' ? [result.reason] : [],
        );
        if (failures.length)
          throw new AggregateError(failures, 'D_ENTRY_ACCOUNT_GUEST_UNJOINED');
        if (entries.get(entry.host.personId) === entry)
          entries.delete(entry.host.personId);
        for (const [id, grant] of uploads)
          if (grant.entry === entry) uploads.delete(id);
      })();
    }
    const retiring = entry.retiring;
    try {
      await retiring;
    } catch (error) {
      // Keep custody, but let a subsequent exact job/VM proof retry the join.
      if (entry.retiring === retiring) entry.retiring = undefined;
      throw error;
    }
  }

  const control: StageAAccountControlPort = {
    async command(host, signal, guest) {
      if (!guest) throw unavailable();
      if (entries.has(host.personId)) throw unavailable();
      const { configuration } = input;
      if (
        configuration.cliPath !==
        '/opt/allrice/dsh/' +
          guest.seal.runtimeDigest +
          '/node_modules/@deepseek-ai/dsh/lib/bin.js'
      )
        throw unavailable();
      const web = await input.native.openAccountWebGuest(
        guest.scope,
        guest.attachedMount,
      );
      const roster = await getDatabase().begin((tx) =>
        readCurrentPersonVmWakeRoster(
          tx,
          host,
          signal,
          web.receipt.endpoints.length ? undefined : { allowEmpty: true },
        ),
      );
      const current = roster?.entries[0];
      const port = web.receipt.slots?.[0] ?? web.receipt.endpoints[0];
      if (!roster || !port) throw unavailable();
      if (!current) {
        if (!guest.authorizeEmptyAccount) throw denied();
        await guest.authorizeEmptyAccount(signal);
      }
      const presets = await getDatabase()<
        {
          agentPreset: string;
          employeeRevision: number;
          employeeVersionId: string;
          instructions: string;
        }[]
      >`
        select distinct p.id as "agentPreset",p.employee_revision as "employeeRevision",
          p.employee_version_id as "employeeVersionId",p.instructions
        from allrice_d_entry_employee_presets p
        join allrice_d_entry_employee_sessions s on s.preset_id=p.id
        join allrice_chat_sessions t on t.id=s.thread_id and t.archived_at is null
        where s.vm_id=${host.vmId} and s.person_id=${host.personId}
          and s.organization_id=${host.organizationId} and s.employee_instance_id=any(
            ${roster.entries.map(({ employeeInstanceId }) => employeeInstanceId)}::uuid[])
        order by "agentPreset"`;
      const secret = randomBytes(32).toString('hex');
      const adapter = await input.prepareGuestModelAdapter(host, signal);
      const profile = await readReleasedGuestProfile(
        await readWorkerEmployeeWebSeal(signal, 'account'),
        signal,
      );
      const launch = nativeWebLaunchOnGuest(
        await prepareNativeWebLaunch(
          {
            origin: `http://127.0.0.1:${port.hostPort}/`,
            publicUrl: configuration.publicOrigin,
            guestPort: port.guestPort,
            dshHome: home,
            agentsHome: '/var/lib/allrice/host-private/agents',
            workdir: current
              ? '/work/employees/' + current.employeeInstanceId
              : home,
            cliPath: configuration.cliPath,
            startupTimeoutMs: configuration.startupTimeoutMs,
            terminalEnabled: configuration.terminalEnabled,
            nativeMemoryEnabled: configuration.nativeMemoryEnabled,
            ...(current ? {} : { deferWorkspace: true }),
            account: {
              host,
              profiles: roster.entries,
              presets,
              seal: {
                runtimeDigest: guest.seal.runtimeDigest,
                bwrapSha256: guest.seal.bwrapSha256,
              },
              secret,
              ...(configuration.nativeGoalEnabled && { goalEnabled: true }),
            },
          },
          host,
          profile,
          undefined,
          adapter,
        ),
        await web.readNativeWebGuestAddress(signal),
      );
      await web.stage(launch.files);
      await guest.scope.assertCurrent();
      entries.set(host.personId, {
        host,
        web,
        launch,
        adapter,
        secret,
        goalExpected: configuration.nativeGoalEnabled === true,
        stop: new AbortController(),
        profiles: new Map(
          roster.entries.map((profile) => [
            profile.employeeInstanceId,
            profile,
          ]),
        ),
      });
      return { ...launch.command, workdir: home };
    },
    adopt(host, job) {
      const entry = entries.get(host.personId);
      if (
        !entry ||
        !sameDEntryAccountHost(host, entry.host) ||
        !sameDEntryAccountVm(job.binding, host) ||
        entry.job
      )
        throw unavailable();
      entry.job = job;
      requestAttachment(entry, job);
    },
    async recoverRetained(host, jobId, signal, read) {
      if (entries.has(host.personId)) return;
      const pending = previousOwners.get(host.personId);
      if (pending) {
        if (
          !sameDEntryAccountHost(pending.host, host) ||
          pending.jobId !== jobId
        )
          throw unavailable();
        return waitForPromptFact(pending.recovery, signal);
      }
      const active = AbortSignal.any([
        signal,
        input.lifetime,
        AbortSignal.timeout(input.configuration.startupTimeoutMs),
      ]);
      const recover = (async () => {
        const { scope, mount, job } = await read(active);
        if (!sameDEntryAccountVm(job.binding, host) || job.jobId !== jobId)
          throw unavailable();
        const web = await input.native.openAccountWebGuest(
          scope,
          mount,
          active,
        );
        const port = web.receipt.slots?.[0] ?? web.receipt.endpoints[0];
        if (!port) throw unavailable();
        const origin = `http://127.0.0.1:${port.hostPort}/`;
        const recovered = z
          .strictObject({
            host: z.strictObject({
              personId: z.uuid(),
              organizationId: z.uuid(),
              vmId: z.uuid(),
              instanceId: z.uuid(),
              leaseEpoch: z.number().int().nonnegative(),
              generation: z.uuid(),
            }),
            egressOrigin: z.string(),
            egressDigest: z.string().regex(/^[0-9a-f]{64}$/),
            secret: z.string().regex(/^[0-9a-f]{64}$/),
            nonce: z.uuid(),
            modelAdapterId: z.string().regex(/^[0-9a-f]{64}$/),
            modelSelection: z.literal(true).optional(),
            vocationalTools: z.literal(true).optional(),
            origin: z.literal(origin),
          })
          .safeParse(await web.readRetainedControl(active));
        if (!recovered.success) throw unavailable();
        if (!sameDEntryAccountHost(host, recovered.data.host))
          throw new AccountGuestIdentityMismatch();
        const access = await input.readEgress(host, active);
        const digest = createHash('sha256')
          .update(access.capability)
          .digest('hex');
        if (
          recovered.data.egressOrigin !== access.origin ||
          !timingSafeEqual(
            Buffer.from(recovered.data.egressDigest),
            Buffer.from(digest),
          )
        )
          throw new PersonVmAccountAttestationFailed();
        const roster = await getDatabase().begin((tx) =>
          readCurrentPersonVmWakeRoster(
            tx,
            host,
            active,
            web.receipt.endpoints.length ? undefined : { allowEmpty: true },
          ),
        );
        // A previous Guest can still be adopted without a refreshed model
        // catalog. Only a Guest launched with model sync needs this adapter.
        const adapter =
          recovered.data.modelSelection || recovered.data.vocationalTools
            ? await input.prepareGuestModelAdapter(host, active)
            : undefined;
        if (!roster || entries.has(host.personId)) throw unavailable();
        const entry: Entry = {
          unpublished: true,
          host,
          web,
          job,
          adapter,
          secret: recovered.data.secret,
          stop: new AbortController(),
          profiles: new Map(
            roster.entries.map((profile) => [
              profile.employeeInstanceId,
              profile,
            ]),
          ),
          launch: {
            binding: host,
            auth: {
              dshHome: home,
              nonce: recovered.data.nonce,
              modelAdapterId: recovered.data.modelAdapterId,
              origin,
              timeoutMs: input.configuration.startupTimeoutMs,
            },
            command: {
              executable: 'node',
              args: [input.configuration.cliPath],
              workdir: home,
            },
            files: [],
          },
        };
        active.throwIfAborted();
        entries.set(host.personId, entry);
        const opening = openControl(entry, job, active);
        entry.opening = opening.catch((error: unknown) => {
          if (
            entries.get(host.personId) === entry &&
            !entry.stop.signal.aborted &&
            !(
              error instanceof PersonVmError &&
              error.code === 'CLEANUP_INCOMPLETE'
            )
          )
            entries.delete(host.personId);
          else entry.failure = error;
        });
        try {
          await opening;
        } catch (error) {
          if (!(error instanceof AccountGuestProviderRetired)) throw error;
          active.throwIfAborted();
          return { kind: 'job-joined', host, jobId, receiptId: jobId } as const;
        } finally {
          entry.opening = undefined;
        }
      })();
      const previous = { host, jobId, recovery: recover };
      previousOwners.set(host.personId, previous);
      try {
        return await recover;
      } finally {
        if (previousOwners.get(host.personId) === previous)
          previousOwners.delete(host.personId);
      }
    },
    async get(host, jobId, signal) {
      const entry = entries.get(host.personId);
      if (
        !entry ||
        !sameDEntryAccountHost(host, entry.host) ||
        entry.job?.jobId !== jobId
      )
        return null;
      if (entry.failure) throw entry.failure;
      if (!entry.guest || entry.guest.revoked?.aborted) {
        if (!entry.stop.signal.aborted && !entry.opening)
          requestAttachment(entry, entry.job);
        return null;
      }
      await assertExact(entry, signal, true);
      return entry.guest;
    },
    async readIdleSample(host, signal, frozen) {
      const entry = entries.get(host.personId);
      const owner = entry?.owner;
      if (!entry || !owner || !sameDEntryAccountHost(entry.host, host))
        throw unavailable();
      const current = async (active: AbortSignal) => {
        if (!frozen) return assertExact(entry, active);
        owner.revoked.throwIfAborted();
        const [vm, row] = await Promise.all([
          input.vmStore.read(host.personId),
          input.store.read(host.personId),
        ]);
        if (
          entries.get(host.personId) !== entry ||
          !vm?.instanceId ||
          !vm.nativeCreated ||
          !vm.diskRetained ||
          vm.phase !== 'running' ||
          vm.leaseOwner !== frozen.owner ||
          !sameDEntryAccountVm(host, { ...vm, instanceId: vm.instanceId }) ||
          !row ||
          !sameDEntryAccountHost(row.key, host) ||
          row.jobId !== entry.job?.jobId ||
          (frozen.stopId
            ? row.phase !== 'stopping' || row.stopId !== frozen.stopId
            : row.phase !== 'running')
        )
          throw unavailable();
        active.throwIfAborted();
      };
      const offset = entry.activityOffset ?? 0;
      const revision = offset + owner.nativeActivityRevision();
      const teamBefore = await antActivity(
        entry,
        owner,
        signal,
        undefined,
        current,
      );
      const activity = await owner.readNativeActivity(current, signal);
      const catalog = await owner.readScheduleCatalog(current, signal);
      const teamAfter = await antActivity(
        entry,
        owner,
        signal,
        undefined,
        current,
      );
      signal.throwIfAborted();
      return {
        revision,
        quiet:
          activity.complete &&
          !activity.work.size &&
          !teamBefore.busy &&
          !teamAfter.busy &&
          teamBefore.revision === teamAfter.revision &&
          !catalog.some(({ status }) => status === 'active') &&
          entry.owner === owner &&
          offset + owner.nativeActivityRevision() === revision,
      };
    },
    idleSampleCurrent(host, revision) {
      const entry = entries.get(host.personId);
      return Boolean(
        entry?.owner &&
        sameDEntryAccountHost(host, entry.host) &&
        !entry.owner.revoked.aborted &&
        (entry.activityOffset ?? 0) + entry.owner.nativeActivityRevision() ===
          revision,
      );
    },
    abandonUnlaunched(host) {
      const entry = entries.get(host.personId);
      if (entry && !entry.job && sameDEntryAccountHost(entry.host, host)) {
        entry.stop.abort();
        entries.delete(host.personId);
      }
    },
    async retireAfterJobJoin(host, jobId, signal) {
      const entry = entries.get(host.personId);
      if (
        entry &&
        sameDEntryAccountHost(host, entry.host) &&
        entry.job?.jobId === jobId
      )
        await retire(entry, 'job-joined', signal);
    },
    async retireAfterPhysicalStop(binding, signal) {
      const entry = entries.get(binding.personId);
      if (entry && sameDEntryAccountVm(binding, entry.host))
        await retire(entry, 'vm-stopped', signal);
    },
  };

  async function taskOrigin(
    entry: Entry,
    task: DEntryTaskClaim,
    receiptOnly = false,
  ) {
    const origin = receiptOnly
      ? await readDEntryEmployeeSessionOrigin(
          address(entry, task.nativeSessionId),
        )
      : await currentOrigin(entry, task.nativeSessionId);
    if (!origin) throw denied();
    const { binding } = origin;
    if (
      binding.threadId !== task.threadId ||
      binding.employeeInstanceId !== task.employeeInstanceId ||
      binding.workspaceId !== task.workspaceId ||
      binding.parentNativeSessionId
    )
      throw denied();
    return origin;
  }

  async function modelForRoot(
    entry: Entry,
    binding: DEntryEmployeeSessionBinding,
    tx?: EmployeeInboxTransaction,
  ) {
    const adapter = entry.adapter;
    const option = adapter?.accountModelSelection;
    if (
      !adapter ||
      !option ||
      binding.parentNativeSessionId !== null ||
      !accountModelSelectionEnabled(adapter, binding.nativeSessionId)
    )
      return null;
    if (tx) await lockDEntryAccountModelSelection(tx, binding);
    const route = await resolveAccountModelRoute(
      binding,
      option,
      {
        provider: adapter.provider,
        model: adapter.model,
        reasoningEffort: adapter.modelInfo.reasoning?.defaultEffort,
      },
      false,
      tx,
    );
    return route?.selected ?? null;
  }

  function taskRuntime(
    entry: Entry,
    guest: StageAAccountGuestControl,
    owner: NativeWebOwner,
  ) {
    owner.revoked.throwIfAborted();
    if (entry.owner !== owner) throw unavailable();
    if (entry.tasks) return entry.tasks;
    const authority = createEmployeeSessionAuthority(
      guest.sessions,
      entry.host,
      true,
    );
    const verify = (signal: AbortSignal) => assertCarrier(entry, owner, signal);
    async function readCheckpoint(
      binding: DEntryEmployeeSessionBinding,
      requestId: string,
      acceptance: { messageId: string; cursor: number },
      signal: AbortSignal,
      teamReturn = false,
    ) {
      const proof = z
        .object({ checkpointId: z.hex().length(64) })
        .nullable()
        .parse(
          await call(
            entry,
            'read-resume',
            {
              binding,
              nativeSessionId: binding.nativeSessionId,
              requestId,
              messageId: acceptance.messageId,
              cursor: acceptance.cursor,
              ...(teamReturn && { teamReturn: true }),
            },
            signal,
            owner,
          ),
        );
      return proof?.checkpointId ?? null;
    }
    const observeCurrentTask = createAccountTaskObserver({
      host: entry.host,
      readInbox: (root, wanted, signal) =>
        readInbox(entry, root, wanted, signal, owner),
      async readCheckpoint(task, acceptance, signal) {
        if (!(await readAccountRecoveryDecision(entry.host, task))) return null;
        const teamReturn = task.input.teamReturnToLead === true;
        const { binding } = await taskOrigin(
          entry,
          task,
          teamReturn || Boolean(task.input.brandMediaAi),
        );
        return readCheckpoint(
          binding,
          task.requestId,
          acceptance,
          signal,
          teamReturn,
        );
      },
      readTeam: (root, signal) => antActivity(entry, owner, signal, root),
      readActivity: (root, signal, purpose) =>
        owner.readNativeActivity(verify, signal, root, purpose),
    });
    async function observeTask(task: DEntryTaskClaim, signal: AbortSignal) {
      const attempt = task.attempt;
      if (task.input.brandMediaAi)
        await reconcileAdoptedBrandMediaImage(entry.host, task, signal);
      if (
        task.source === 'delegation' &&
        (task.state === 'uncertain' ||
          task.state === 'dispatching' ||
          task.state === 'recovering') &&
        attempt &&
        !attempt.messageId
      ) {
        const resumed = task.checkpoint?.source;
        const requestId = task.requestId;
        let wanted: NativeDelegationInboxLookup;
        if (attempt.operation === 'resume') {
          if (!resumed?.messageId || resumed.cursor === null)
            return { kind: 'unknown' } as const;
          wanted = {
            requestId,
            messageId: resumed.messageId,
            cursor: resumed.cursor,
          };
        } else if (task.input.nativeDispatchScopeId === undefined) {
          // Earlier Workers used a random scope independent of the A4 attempt.
          wanted = { requestId, legacy: true };
        } else {
          if (task.input.nativeDispatchScopeId !== attempt.attemptId)
            return { kind: 'unknown' } as const;
          wanted = { requestId, scopeId: attempt.attemptId };
        }
        const { binding } = await taskOrigin(entry, task, true);
        const recovered = inboxFacts
          .extend({
            claimed: z.boolean(),
            recoveryCut: z
              .strictObject({
                kind: z.enum(['pending', 'discarded']),
                checkpointId: z.hex().length(64),
              })
              .optional(),
          })
          .nullable()
          .parse(
            await call(
              entry,
              'recover-delegation-inbox',
              {
                id: task.nativeSessionId,
                ...wanted,
                ...(task.input.teamReturnToLead === true && {
                  teamReturn: true,
                }),
              },
              signal,
              owner,
            ),
          );
        if (
          task.input.teamReturnToLead === true &&
          attempt.operation === 'resume' &&
          task.checkpoint &&
          recovered?.recoveryCut?.checkpointId ===
            task.checkpoint.checkpointId &&
          resumed?.messageId === recovered.messageId &&
          resumed.cursor === recovered.cursor
        ) {
          const receiptId = recovered.messageId;
          if (recovered.recoveryCut.kind === 'pending')
            return {
              kind: 'team-return-pending' as const,
              executionId: task.id,
              attemptId: attempt.attemptId,
              receiptId,
              checkpointId: recovered.recoveryCut.checkpointId,
            };
          return {
            kind: 'failed' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId,
            acceptance: {
              receiptId,
              messageId: receiptId,
              cursor: recovered.cursor,
            },
          };
        }
        if (
          recovered &&
          (attempt.operation === 'dispatch' ||
            (recovered.claimed &&
              resumed?.messageId === recovered.messageId &&
              resumed.cursor === recovered.cursor))
        ) {
          const checkpointId =
            attempt.operation === 'dispatch' &&
            !recovered.claimed &&
            attempt.generation !== entry.host.generation
              ? await readCheckpoint(
                  binding,
                  task.requestId,
                  recovered,
                  signal,
                  task.input.teamReturnToLead === true,
                )
              : null;
          return {
            kind: 'delegation-receipt' as const,
            executionId: task.id,
            attemptId: attempt.attemptId,
            receiptId: recovered.messageId,
            messageId: recovered.messageId,
            cursor: recovered.cursor,
            terminal: recovered.terminal !== null,
            claimed: recovered.claimed,
            ...(checkpointId && { checkpointId }),
          };
        }
      }
      if (task.state === 'running' && task.input.brandMediaAi) {
        const scope = brandMediaAiScope(
          BrandMediaAiTicketSchema.parse(task.input.brandMediaAi),
        );
        const receipt = await getDatabase().begin((tx) =>
          readBrandMediaAiReceipt(tx, scope, task.id),
        );
        if (receipt?.state === 'cancelled') {
          const observed = await observeCurrentTask(task, signal);
          if (observed.kind === 'failed' || observed.kind === 'succeeded')
            return observed;
          try {
            const { binding } = await taskOrigin(entry, task, true);
            await call(
              entry,
              'cancel-brand-media',
              { binding, requestId: task.requestId },
              signal,
              owner,
            );
          } catch {
            // A denied or lost stop reply cannot seal a paid turn. Continue
            // reading the durable native terminal even after assignment loss.
            signal.throwIfAborted();
          }
        }
      }
      return observeCurrentTask(task, signal);
    }
    const nativeInbox: DEntryTaskNativeInbox = {
      prepareOutsideDispatchFence: true,
      async send(task, signal, authority) {
        const { attempt, source } = task;
        if ((source !== 'prompt' && source !== 'delegation') || !attempt)
          throw unavailable();
        const noAcceptance = (retryable: boolean) => ({
          kind: 'not-accepted' as const,
          executionId: task.id,
          attemptId: attempt.attemptId,
          receiptId: randomUUID(),
          retryable,
        });
        let offered = false;
        let rejected = false;
        let stage = 'authority';
        const started = performance.now();
        const preparing = AbortSignal.any([
          signal,
          AbortSignal.timeout(nativePromptPreparationMs),
        ]);
        try {
          if (!owner.modelAdapterId || !authority?.withInboxAuthority)
            throw denied();
          if (
            source === 'delegation' &&
            task.input.nativeDispatchScopeId !== attempt.attemptId
          )
            throw denied();
          const withInboxAuthority = authority.withInboxAuthority;
          stage = 'session-origin';
          const { binding } = await waitForPromptFact(
            taskOrigin(entry, task),
            preparing,
          );
          const prompt = TYPERT_REMOTE.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse(
              source === 'delegation' || task.input.brandMediaAi
                ? { request: task.input.request }
                : task.input,
            );
          const files = prompt.request.content.filter(
            (part) => part.type === 'file',
          );
          if (files.length) {
            stage = 'attachment-receipts';
            const receipts = [
              ...new Set(files.map(({ receiptId }) => receiptId)),
            ];
            // Native staged receipts are one-use and live-Session scoped. Loss
            // during queueing requires a fresh upload. No prompt was dispatched.
            let staged = true;
            let retryable = false;
            try {
              // Bound each control request without limiting the native prompt
              // to one batch of attachments.
              for (let offset = 0; offset < receipts.length; offset += 32) {
                staged = z.boolean().parse(
                  await call(
                    entry,
                    'has-attachment-receipts',
                    {
                      binding,
                      receipts: receipts.slice(offset, offset + 32),
                    },
                    preparing,
                    owner,
                  ),
                );
                if (!staged) break;
              }
            } catch {
              // The read cannot have offered anything to the native inbox.
              // Preserve the ticket for the existing A4 delayed retry.
              staged = false;
              retryable = true;
            }
            if (!staged) return noAcceptance(retryable);
          }
          const readTeamPreference = readStoredTeamPreference(entry, owner);
          stage = 'team-return-preparation';
          const report =
            task.input.teamReturnToLead === true
              ? await prepareAccountTeamReturn(
                  withInboxAuthority,
                  entry.host,
                  binding,
                  task,
                  readTeamPreference,
                )
              : undefined;
          stage = 'prompt-scope';
          const scopeId = attempt.attemptId;
          return await withAccountPromptScope(
            owner,
            {
              scopeId,
              access: 'execute',
              identity: {
                organizationId: binding.organizationId,
                workspaceId: binding.workspaceId,
                personId: binding.personId,
                employeeInstanceId: binding.employeeInstanceId,
                employeeRevision: authority.employeeRevision,
                employeeVersionId: authority.employeeVersionId,
                threadId: binding.threadId,
              },
              root: {
                nativeSessionId: binding.nativeSessionId,
                rootOriginDigest: dEntryBusinessRootDigest(binding),
                rootBindingRef: binding.preset.agentPreset,
              },
            },
            authority.context,
            task.requestId,
            {
              memory: input.configuration.nativeMemoryEnabled,
              vocational: Boolean(entry.adapter?.vocationalTools?.length),
            },
            signal,
            async (scope, observer, markInboxAccepted) => {
              const invocation = {
                endpoint: 'session/prompt',
                scopeId,
                args: report
                  ? {
                      ...prompt,
                      request: {
                        ...prompt.request,
                        content: [{ type: 'text' as const, text: report.text }],
                      },
                    }
                  : prompt,
              } as const;
              stage = 'inbox-authority';
              await withInboxAuthority(async (active, tx) => {
                const job = entry.job;
                if (!job || entry.owner !== owner) throw unavailable();
                if (task.input.brandMediaAi)
                  await assertBrandMediaAiTicket(
                    tx,
                    authority.context,
                    task.input.brandMediaAi,
                    active,
                    binding,
                    task.id,
                  );
                if (report) {
                  stage = 'team-return-authority';
                  await report.assertBeforeOffer(tx, active);
                }
                stage = 'model-route';
                const selected = await modelForRoot(entry, binding, tx);
                active.throwIfAborted();
                if (selected) {
                  stage = 'sync-model';
                  await readCurrentWorkspaceWriteContext(
                    authority.context,
                    binding.workspaceId,
                    tx,
                  );
                  active.throwIfAborted();
                  await call(
                    entry,
                    'sync-model',
                    { id: binding.nativeSessionId, selected },
                    active,
                    owner,
                    async (current) => {
                      // PG pins the current physical VM and Host for this
                      // write. Reentering the pool here can deadlock behind DDL.
                      current.throwIfAborted();
                      entry.stop.signal.throwIfAborted();
                      owner.revoked.throwIfAborted();
                      if (
                        entries.get(entry.host.personId) !== entry ||
                        entry.owner !== owner
                      )
                        throw unavailable();
                    },
                  );
                }
                stage = 'inbox-authority';
                await readCurrentWorkspaceWriteContext(
                  authority.context,
                  binding.workspaceId,
                  tx,
                );
                active.throwIfAborted();
                stage = 'inbox-offer';
                offered = true;
                await scope
                  .invoke(invocation, active)
                  .catch(async (error: unknown) => {
                    rejected =
                      !!error &&
                      typeof error === 'object' &&
                      'code' in error &&
                      typeof error.code === 'string' &&
                      isCertainNativePromptRejection(invocation, error.code);
                    // A failed scope close can outlive the local control
                    // callback. Quarantine this exact runtime until native exit.
                    if (!rejected) {
                      await joinFailedAccountPrompt({
                        closeScope: () => scope.close(),
                        async joinJob(signal) {
                          await job.cancelAndWait(signal);
                        },
                        quarantine(cause) {
                          stage = 'inbox-join';
                          const failure = new PersonVmError(
                            'CLEANUP_INCOMPLETE',
                            { cause },
                          );
                          entry.failure = failure;
                          entry.stop.abort(failure);
                          console.warn(
                            '[person-vm] native inbox scope close unconfirmed',
                            {
                              executionId: task.id,
                              ...accountControlDiagnostic(cause),
                            },
                          );
                        },
                        cleanupTimeoutMs: input.configuration.cleanupTimeoutMs,
                        exactStop: AbortSignal.any([
                          (entry.exactStop ??= new AbortController()).signal,
                          owner.jobExited,
                        ]),
                      });
                    }
                    throw error;
                  });
                markInboxAccepted();
              });
              stage = 'inbox-receipt';
              const messageId = await observer
                .readInsertedMessageId(signal)
                .catch((error: unknown) => {
                  signal.throwIfAborted();
                  console.warn(
                    '[person-vm] native prompt insertion receipt unavailable',
                    {
                      executionId: task.id,
                      ...accountControlDiagnostic(error, signal),
                    },
                  );
                  return undefined;
                });
              const fact = await readInbox(
                entry,
                task.nativeSessionId,
                {
                  requestId: task.requestId,
                  messageId,
                  source,
                  scopeId,
                },
                signal,
                owner,
              );
              if (
                !fact ||
                (messageId !== undefined && fact.messageId !== messageId)
              )
                throw unavailable();
              return {
                kind: 'accepted',
                executionId: task.id,
                attemptId: attempt.attemptId,
                receiptId: fact.messageId,
                messageId: fact.messageId,
                cursor: fact.cursor,
              };
            },
            preparing,
          );
        } catch (error) {
          if (offered && !rejected) {
            console.warn(
              '[person-vm] account native inbox result unconfirmed',
              {
                executionId: task.id,
                stage,
                elapsedMs: Math.round(performance.now() - started),
                ...accountControlDiagnostic(error, signal),
              },
            );
            throw error;
          }
          const timedOut = [error, signal.reason, preparing.reason].some(
            (reason) =>
              reason instanceof DOMException && reason.name === 'TimeoutError',
          );
          const diagnostic = accountControlDiagnostic(error, signal);
          const retryable =
            !offered &&
            (timedOut ||
              retryAccountPromptPreparation(error) ||
              (task.input.teamReturnToLead === true &&
                error instanceof DEntryA2WriteFrozenError));
          // The scope is still tracked independently if its join failed.
          // There is no inbox effect to hold this task's slot for.
          console.warn('[person-vm] native prompt preparation failed', {
            executionId: task.id,
            stage,
            elapsedMs: Math.round(performance.now() - started),
            ...diagnostic,
            code:
              error instanceof PersonVmError
                ? error.code
                : timedOut
                  ? 'TIMEOUT'
                  : 'PROMPT_PREPARATION_FAILED',
          });
          return noAcceptance(retryable);
        }
      },
      observe: observeTask,
      async discardTeamReturn(task, checkpoint, signal) {
        const issuer = DEntryDelegationOriginSchema.parse(
          task.input.delegation,
        );
        const { messageId, cursor } = checkpoint.source;
        if (
          task.input.teamReturnToLead !== true ||
          task.requestId !== dEntryTeamReturnRequestId(issuer.runId) ||
          task.checkpoint?.checkpointId !== checkpoint.checkpointId ||
          task.attempt?.operation !== 'resume' ||
          !messageId ||
          cursor === null
        )
          throw denied();
        const { binding, preset } = await taskOrigin(entry, task, true);
        const proof = z
          .strictObject({ messageId: nativeId, cursor: z.int().nonnegative() })
          .parse(
            await call(
              entry,
              'discard-team-return',
              {
                binding,
                preset,
                checkpointId: checkpoint.checkpointId,
                nativeSessionId: binding.nativeSessionId,
                requestId: task.requestId,
                messageId,
                cursor,
              },
              signal,
              owner,
            ),
          );
        if (proof.messageId !== messageId || proof.cursor !== cursor)
          throw unavailable();
        return {
          kind: 'failed',
          executionId: task.id,
          attemptId: task.attempt.attemptId,
          receiptId: messageId,
          acceptance: { receiptId: messageId, ...proof },
        };
      },
      async resume(task, checkpointId, signal, markOffered) {
        const source = task.checkpoint?.source;
        if (
          !task.attempt ||
          task.attempt.operation !== 'resume' ||
          task.checkpoint?.checkpointId !== checkpointId ||
          !source?.messageId ||
          source.cursor === null
        )
          throw unavailable();
        const { binding } = await taskOrigin(entry, task);
        const moved = z
          .strictObject({
            messageId: nativeId,
            cursor: z.number().int().nonnegative(),
          })
          .parse(
            await call(
              entry,
              'resume',
              {
                binding,
                checkpointId,
                nativeSessionId: binding.nativeSessionId,
                requestId: task.requestId,
                messageId: source.messageId,
                cursor: source.cursor,
              },
              signal,
              owner,
              undefined,
              markOffered,
            ),
          );
        if (
          moved.messageId !== source.messageId ||
          moved.cursor !== source.cursor
        )
          throw unavailable();
        return {
          kind: 'accepted',
          executionId: task.id,
          attemptId: task.attempt.attemptId,
          receiptId: moved.messageId,
          ...moved,
        };
      },
    };
    const goalQueue = createDEntryTaskQueue(undefined, input.store, {
      requireCutover: true,
    });
    let inspectPriorGoals = true;
    entry.tasks = createAccountTaskRuntime({
      host: entry.host,
      store: input.store,
      lifetime: owner.revoked,
      resolveTeamReturn: (delivery, signal) =>
        resolveAccountTeamReturn(
          entry.host,
          delivery,
          signal,
          (context, id) =>
            delegationStatus(entry, owner, context, id, signal, true),
          (active) =>
            readStoredTeamPreference(entry, owner)(
              delivery.nativeSessionId,
              delivery.authorization.grantEpoch,
              active,
            ),
        ),
      async observeGoalWork(signal) {
        try {
          if (entry.goalAvailable)
            await goalRuntime(entry, owner).observe(
              signal,
              input.configuration.nativeGoalEnabled === true,
            );
          else if (inspectPriorGoals) {
            await goalQueue.settleRetiredGoals(entry.host, signal);
            const tasks = await goalQueue.listGoalActivations(entry.host, {
              previousGenerations: true,
            });
            inspectPriorGoals = tasks.length > 0;
          }
        } catch (error) {
          // Missing family-join evidence leaves A3/A4 fenced. The same
          // observer retries while this Host still serves the account.
          if (signal.aborted || error instanceof DEntryAccountHostFenceError)
            throw error;
        }
      },
      ports: {
        sessionAuthority: authority,
        sessionNative: guest.sessions,
        nativeInbox,
        recoveryAuthority: createAccountRecoveryAuthority(
          input.store,
          readStoredTeamPreference(entry, owner),
        ),
      },
      businessProof: {
        async assertSource() {
          throw denied();
        },
        async assertScheduleAdmission() {
          throw denied();
        },
        async assertBuiltinModule() {
          throw denied();
        },
      },
      async authorizePrompt(context, id, signal) {
        const origin = await currentOrigin(entry, id);
        if (!origin) throw denied();
        await authority.prepareDispatch(
          context,
          entry.host,
          origin.binding,
          id,
          signal,
        );
        return origin.binding;
      },
    });
    return entry.tasks;
  }

  const service: ProductionAccountControlService = {
    id: 'account-control',
    path: '/v1/account-control',
    method: 'POST',
    admissionOwner: 'service',
    async resolve(request, binding, signal) {
      const entry = entries.get(binding.personId);
      const secret = request.headers['x-allrice-account-control'];
      if (
        !entry ||
        entry.unpublished ||
        !sameDEntryAccountVm(binding, entry.host) ||
        typeof secret !== 'string' ||
        !/^[0-9a-f]{64}$/.test(secret) ||
        !timingSafeEqual(Buffer.from(secret), Buffer.from(entry.secret))
      )
        throw denied();
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const raw of request.iterator({ destroyOnReturn: false })) {
        signal.throwIfAborted();
        const chunk = Buffer.from(raw as Uint8Array);
        bytes += chunk.byteLength;
        if (bytes > 256 * 1024) throw denied();
        chunks.push(chunk);
      }
      const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const parsed = reverseRequest.safeParse(raw);
      if (!parsed.success) {
        if (
          raw &&
          typeof raw === 'object' &&
          'command' in raw &&
          raw.command === 'brand-media'
        )
          logBrandMediaReadSchemaFailure(parsed.error);
        throw parsed.error;
      }
      const body = parsed.data;
      if (
        bytes > 4096 &&
        !(
          body.command === 'brand-media-ai' ||
          (body.command === 'authorize-goal' && bytes <= 16384)
        )
      )
        throw denied();
      const job = entry.job;
      const brandRead = body.command === 'brand-media';
      const sessionRead = body.command === 'read-session';
      const pluginGrantRead =
        body.command === 'read-ant-collab-grant' ||
        body.command === 'read-subagent-grant';
      const waitsForReadAuthority = pluginGrantRead || sessionRead;
      const received = performance.now();
      function logGuestReadFailure(
        stage:
          | 'exact-host'
          | 'root-origin'
          | 'egress-admission'
          | 'projection'
          | 'delivery',
        error: unknown,
        active: AbortSignal,
        transaction?: { elapsedMs: number; deadlineMs: number },
      ) {
        if (!waitsForReadAuthority) return;
        console.warn(
          sessionRead
            ? '[person-vm] account Guest session read failed'
            : '[person-vm] account Guest plugin grant read failed',
          {
            stage,
            command: body.command,
            elapsedMs: Math.round(performance.now() - received),
            ...accountControlDiagnostic(error, active),
            ...(transaction && { transaction }),
          },
        );
      }
      function rejectGuestRead(stage: 'exact-host' | 'root-origin') {
        logGuestReadFailure(
          stage,
          new PersonVmError('AUTHORIZATION_DENIED'),
          signal,
        );
        return new EgressError('DENIED');
      }
      function guestReadFailure(error: unknown) {
        if (
          (error instanceof PersonVmError &&
            error.code === 'AUTHORIZATION_DENIED') ||
          (error instanceof DataAccessError &&
            !(error instanceof DEntryA2WriteFrozenError) &&
            error.code === 'authorization_denied') ||
          (error instanceof EmployeeInstanceError &&
            error.code === 'instance_archived') ||
          (error instanceof DEntryAccountHostFenceError &&
            !accountAuthorityTemporarilyUnavailable(error))
        )
          return new EgressError('DENIED');
        return error;
      }
      if (body.generation !== entry.host.generation) {
        if (brandRead) logBrandMediaReadFailure('guest-generation');
        if (waitsForReadAuthority) throw rejectGuestRead('exact-host');
        throw denied();
      }
      if (!job) {
        if (brandRead) logBrandMediaReadFailure('guest-generation');
        if (waitsForReadAuthority) {
          const failure = unavailable();
          logGuestReadFailure('exact-host', failure, signal);
          throw failure;
        }
        throw denied();
      }
      const finishing =
        body.command === 'finish-a2-write' ||
        body.command === 'finish-ant-collab' ||
        body.command === 'discard-terminal-a2-write' ||
        body.command === 'finish-attachment' ||
        body.command === 'record-goal-mutation';
      const readWithCurrentHost = <T>(
        active: AbortSignal,
        read: (checking: AbortSignal) => Promise<T>,
      ) => {
        const checking = AbortSignal.any([active, entry.stop.signal]);
        return awaitAccountAuthorityRead(checking, () => read(checking));
      };
      const verify = async (active: AbortSignal) => {
        if (waitsForReadAuthority)
          return readWithCurrentHost(active, (checking) =>
            assertExact(entry, checking, true, job.jobId),
          ).catch((error: unknown) => {
            logGuestReadFailure('exact-host', error, active);
            throw guestReadFailure(error);
          });
        if (!finishing) return assertExact(entry, active, true);
        // Receipt-only access survives business freeze and Host retirement
        // while the original Guest can still reach its authenticated egress.
        active.throwIfAborted();
        if (entries.get(entry.host.personId) !== entry || entry.job !== job)
          throw denied();
      };
      try {
        await verify(signal);
      } catch (error) {
        if (brandRead) logBrandMediaReadFailure('resolve-authority', error);
        throw error;
      }
      const id =
        'scope' in body.args
          ? body.args.scope.nativeSessionId
          : body.command === 'register-child'
            ? body.args.parent
            : body.args.id;
      const { personId, organizationId } = entry.host;
      const lookupOrigin = () => currentOrigin(entry, id);
      const origin = finishing
        ? null
        : await (
            waitsForReadAuthority
              ? readWithCurrentHost(signal, lookupOrigin)
              : lookupOrigin()
          ).catch((error: unknown) => {
            logGuestReadFailure('root-origin', error, signal);
            throw waitsForReadAuthority ? guestReadFailure(error) : error;
          });
      if (!finishing && !origin) {
        if (brandRead) logBrandMediaReadFailure('root-origin');
        if (waitsForReadAuthority) throw rejectGuestRead('root-origin');
        throw denied();
      }
      const context: RequestContext = {
        requestId: randomUUID(),
        sessionId: randomUUID(),
        actor: { type: 'user', id: personId },
        organizationId,
        workspaceId: origin?.binding.workspaceId ?? null,
        memberships: [],
        authenticatedAt: new Date().toISOString(),
      };
      return {
        context,
        assertCurrent: verify,
        ...((brandRead || waitsForReadAuthority) && {
          onAuthorizationFailure(
            error: unknown,
            active: AbortSignal,
          ): 'DENIED' | void {
            if (brandRead) logBrandMediaReadFailure('egress-admission', error);
            logGuestReadFailure('egress-admission', error, active);
            if (
              waitsForReadAuthority &&
              error instanceof PersonVmError &&
              error.code === 'AUTHORIZATION_DENIED'
            )
              return 'DENIED';
          },
        }),
        async dispatch(response, active) {
          if (pluginGrantRead) {
            if (!origin) throw denied();
            const transactionMs = 1_500;
            let stage: 'exact-host' | 'projection' | 'delivery' = 'exact-host';
            let projectionFailure:
              { error: unknown; elapsedMs: number } | undefined;
            await readWithCurrentHost(active, async (checking) => {
              stage = 'exact-host';
              await assertExact(entry, checking, true, job.jobId);
              stage = 'projection';
              const transactionStarted = performance.now();
              const expiresAt = transactionStarted + transactionMs;
              const settlement = new AbortController();
              await getDatabase()
                .begin(async (tx) => {
                  const timeout = String(transactionMs);
                  await tx`select set_config('lock_timeout', '500ms', true),
                    set_config('statement_timeout', ${timeout}, true),
                    set_config('transaction_timeout', ${timeout}, true)`;
                  await assertDEntryAccountHostReader(
                    tx,
                    entry.host,
                    job.jobId,
                  );
                  checking.throwIfAborted();
                  const grant =
                    body.command === 'read-ant-collab-grant'
                      ? await readAccountGuestTeamGrant(
                          origin.binding,
                          body.args.forExecution,
                          tx,
                        )
                      : await readAccountGuestSubagentGrant(origin.binding, tx);
                  const payload = JSON.stringify(grant);
                  checking.throwIfAborted();
                  settlement.signal.throwIfAborted();
                  if (entries.get(personId) !== entry || entry.job !== job)
                    throw denied();
                  // PG can release the fence on its own deadline while the
                  // Worker still has the last query result queued locally.
                  if (performance.now() >= expiresAt)
                    throw new DOMException(
                      'Grant read deadline',
                      'TimeoutError',
                    );
                  // Queue the reply under the shared physical and Host fence.
                  stage = 'delivery';
                  response.writeHead(200, {
                    'content-type': 'application/json',
                    'cache-control': 'no-store',
                  });
                  response.end(payload);
                })
                .catch((error: unknown) => {
                  settlement.abort(error);
                  const elapsedMs = Math.round(
                    performance.now() - transactionStarted,
                  );
                  if (response.headersSent) {
                    if (error !== checking.reason)
                      logGuestReadFailure('delivery', error, checking, {
                        elapsedMs,
                        deadlineMs: transactionMs,
                      });
                    return;
                  }
                  if (error !== checking.reason)
                    projectionFailure = { error, elapsedMs };
                  throw error;
                });
            }).catch((error: unknown) => {
              // Egress closes its per-request signal after a delivered reply.
              if (
                response.writableFinished &&
                active.aborted &&
                error === active.reason
              )
                return;
              if (error instanceof DEntryA2WriteFrozenError) {
                active.throwIfAborted();
                sendAccountGuestWriteFrozen(response);
                return;
              }
              if (projectionFailure)
                logGuestReadFailure(
                  projectionFailure.error === error ? stage : 'projection',
                  projectionFailure.error,
                  active,
                  {
                    elapsedMs: projectionFailure.elapsedMs,
                    deadlineMs: transactionMs,
                  },
                );
              if (projectionFailure?.error !== error)
                logGuestReadFailure(stage, error, active);
              throw guestReadFailure(error);
            });
            return;
          }
          if (body.command === 'read-session') {
            if (!origin) throw denied();
            let stage: 'exact-host' | 'projection' | 'delivery' = 'exact-host';
            let projectionFailure: unknown;
            const projection = await readWithCurrentHost(
              active,
              async (checking) => {
                stage = 'exact-host';
                await assertExact(entry, checking, true, job.jobId);
                stage = 'projection';
                const result = await readAccountGuestSession({
                  session: origin.binding,
                  request: body.args,
                  adapter: entry.adapter,
                  requestId: context.requestId,
                  signal: checking,
                }).catch((error: unknown) => {
                  if (error instanceof DEntryA2WriteFrozenError) return null;
                  if (error !== checking.reason) projectionFailure = error;
                  throw error;
                });
                stage = 'delivery';
                await assertExact(entry, checking, true, job.jobId);
                return result;
              },
            ).catch((error: unknown) => {
              if (
                projectionFailure !== undefined &&
                projectionFailure !== error
              )
                logGuestReadFailure('projection', projectionFailure, active);
              logGuestReadFailure(stage, error, active);
              throw guestReadFailure(error);
            });
            if (!projection) {
              sendAccountGuestWriteFrozen(response);
              return;
            }
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(projection));
            return;
          }
          await verify(active);
          if (body.command === 'read-brand-media-grant') {
            if (!origin || origin.binding.parentNativeSessionId !== null)
              throw denied();
            const value = await getDatabase().begin(async (tx) => {
              const grant = await readAccountBrandMediaGrant(
                tx,
                origin.binding,
              );
              const aiRoot = await isAccountBrandMediaAiRoot(
                tx,
                origin.binding,
              );
              return { grant, ...(aiRoot && { aiRoot: true }) };
            });
            await verify(active);
            response.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            });
            response.end(JSON.stringify(value));
            return;
          }
          if (body.command === 'brand-media-ai') {
            if (!origin || origin.binding.parentNativeSessionId !== null)
              throw denied();
            const binding = origin.binding;
            const { args } = body;
            const current: Parameters<
              typeof deliverAccountBrandMedia
            >[0] = async (tx, apply) => {
              await assertDEntryAccountHostWriter(tx, entry.host, true);
              active.throwIfAborted();
              const accepted = await readLockedDEntryTaskModelAdmission(
                tx,
                entry.host,
                binding,
                'prompt',
                args.messageId,
                args.cursor,
              );
              // Prompt assembly can precede the ACK commit. This fallback
              // only projects a schema. Delivery still needs A4 acceptance
              // and an A5 Run under the same message and current Host.
              const task =
                accepted ??
                (args.output
                  ? undefined
                  : (
                      await tx<
                        {
                          id: string;
                          login_session_id: string | null;
                          request_id: string;
                          input: { brandMediaAi?: unknown };
                        }[]
                      >`select id,login_session_id,request_id,input from allrice_d_entry_task_queue
                  where organization_id=${binding.organizationId} and person_id=${binding.personId}
                    and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
                    and vm_id=${binding.vmId} and thread_id=${binding.threadId}
                    and native_session_id=${binding.nativeSessionId} and request_id=${args.requestId}
                    and source='prompt' and state='dispatching' and input ? 'brandMediaAi'
                    and claim_generation=${entry.host.generation} and claim_epoch=${entry.host.leaseEpoch}
                    and claim_instance_id=${entry.host.instanceId} for share`
                    )[0]);
              if (
                !task?.login_session_id ||
                task.request_id !== args.requestId ||
                !task.input.brandMediaAi
              )
                throw denied();
              const context: RequestContext = {
                requestId: task.id,
                sessionId: task.login_session_id,
                actor: { type: 'user', id: personId },
                organizationId,
                workspaceId: binding.workspaceId,
                memberships: [],
                authenticatedAt: new Date().toISOString(),
              };
              if (args.output) await lockBrandMediaAiSettlement(tx, task.id);
              const ticket = await assertBrandMediaAiTicket(
                tx,
                context,
                task.input.brandMediaAi,
                active,
                binding,
                task.id,
              );
              const source = { kind: 'human', context } as const;
              if (args.output) {
                await withDEntryBusinessAuthority(
                  { address: binding, host: entry.host, source },
                  active,
                  (scope, locked) =>
                    assertDEntryBusinessRunOrigin(
                      locked,
                      scope,
                      task.id,
                      source,
                    ),
                  (use) => use(tx),
                );
              }
              const result = await apply(context, ticket, task.id);
              active.throwIfAborted();
              return result;
            };
            const result = args.output
              ? await deliverAccountBrandMedia(current, args.output, active)
              : await getDatabase().begin((tx) =>
                  current(tx, async (_context, ticket, id) => ({
                    operation: (await readBrandMediaAiReceipt(
                      tx,
                      brandMediaAiScope(ticket),
                      id,
                    ))
                      ? null
                      : ticket.input.operation,
                  })),
                );
            await verify(active);
            response.writeHead(200, {
              'content-type': 'application/json',
              'cache-control': 'no-store',
            });
            response.end(JSON.stringify({ result }));
            return;
          }
          if (body.command === 'brand-media') {
            const wanted = body.args;
            const read = wanted.read;
            let stage: BrandMediaReadStage = 'root-origin';
            try {
              if (!origin || origin.binding.parentNativeSessionId !== null)
                throw denied();
              const value = await getDatabase().begin(async (tx) => {
                // This command never changes the Host. The exact shared
                // pin can coexist with a concurrent model first write.
                stage = 'host-pin';
                await tx`set local lock_timeout='500ms'`;
                await tx`set local statement_timeout='1500ms'`;
                await assertDEntryAccountHostWriter(tx, entry.host, true);
                active.throwIfAborted();
                stage = 'accepted-prompt';
                const readAdmission = (source: 'prompt' | 'delegation') =>
                  readLockedDEntryTaskModelAdmission(
                    tx,
                    entry.host,
                    origin.binding,
                    source,
                    wanted.messageId,
                    wanted.cursor,
                  );
                const task =
                  (await readAdmission('prompt')) ??
                  (await readAdmission('delegation'));
                if (
                  !task?.login_session_id ||
                  task.request_id !== wanted.requestId
                )
                  throw denied();
                const context: RequestContext = {
                  requestId: randomUUID(),
                  sessionId: task.login_session_id,
                  actor: { type: 'user', id: personId },
                  organizationId,
                  workspaceId: origin.binding.workspaceId,
                  memberships: [],
                  authenticatedAt: new Date().toISOString(),
                };
                stage = 'business-authority';
                return withDEntryBusinessAuthority(
                  {
                    address: origin.binding,
                    host: entry.host,
                    source:
                      task.source === 'delegation'
                        ? {
                            kind: 'delegation',
                            issuer: DEntryDelegationOriginSchema.parse(
                              task.input.delegation,
                            ),
                            loginSessionId: task.login_session_id,
                            executionId: task.id,
                          }
                        : { kind: 'human', context },
                  },
                  active,
                  async (scope, locked, checked) => {
                    stage = 'records';
                    const result = await readAccountBrandMediaTool(
                      locked,
                      scope,
                      task.id,
                      context.requestId,
                      read.grant,
                      read.input,
                    );
                    checked.throwIfAborted();
                    return result;
                  },
                  (use) => use(tx),
                );
              });
              stage = 'delivery';
              await verify(active);
              response.writeHead(200, {
                'content-type': 'application/json',
                'cache-control': 'no-store',
              });
              response.end(JSON.stringify({ result: value }));
            } catch (error) {
              logBrandMediaReadFailure(stage, error);
              throw error;
            }
            return;
          }
          if (
            body.command === 'authorize-goal' ||
            body.command === 'authorize-goal-round' ||
            body.command === 'record-goal-mutation'
          ) {
            const owner = entry.owner;
            if (
              !owner ||
              !entry.goalAvailable ||
              (body.command !== 'record-goal-mutation' &&
                !input.configuration.nativeGoalEnabled)
            )
              throw denied();
            const goals = goalRuntime(entry, owner);
            if (body.command === 'authorize-goal')
              await goals.authorize(
                body.args.scope,
                body.args.mutation,
                active,
              );
            else if (body.command === 'authorize-goal-round')
              await goals.authorizeRound(body.args.scope, active);
            else
              await goals.recordMutation(
                body.args.scope,
                body.args.receipt,
                active,
              );
            await verify(active);
            response.writeHead(204).end();
            return;
          }
          if (body.command === 'discard-terminal-a2-write') {
            const { operationId } = body.args;
            const terminals = terminalAdmissions(entry);
            const pending = terminals.pending.get(operationId);
            if (
              !pending &&
              !terminals.discarded.has(operationId) &&
              terminals.discarded.size >= 1024
            )
              throw denied();
            terminals.discarded.set(
              operationId,
              Date.now() + terminalRegistrationMs + terminalClockSkewMs,
            );
            if (pending) await Promise.allSettled([pending]);
            await getDatabase().begin((tx) =>
              finishDEntryA2Write(
                tx,
                entry.host,
                job.jobId,
                id,
                operationId,
                'possibly-committed',
              ),
            );
            active.throwIfAborted();
            response.writeHead(204).end();
            return;
          }
          if (
            body.command === 'finish-a2-write' ||
            body.command === 'finish-ant-collab' ||
            body.command === 'finish-attachment'
          ) {
            const attachment = body.command === 'finish-attachment';
            const grant = uploads.get(body.args.operationId);
            if (attachment) {
              if (grant && (grant.entry !== entry || grant.sessionId !== id))
                throw denied();
              if (grant) {
                grant.settling = true;
                if (grant.begin) await Promise.allSettled([grant.begin]);
              }
              await getDatabase().begin((tx) =>
                finishDEntryA2Write(
                  tx,
                  entry.host,
                  job.jobId,
                  id,
                  attachmentWriteId(entry, id, body.args.operationId),
                  'possibly-committed',
                ),
              );
              if (grant) grant.finished = true;
              uploads.delete(body.args.operationId);
            } else {
              if (grant) throw denied();
              await getDatabase().begin((tx) =>
                finishDEntryA2Write(
                  tx,
                  entry.host,
                  job.jobId,
                  id,
                  body.args.operationId,
                  body.command === 'finish-ant-collab'
                    ? 'possibly-committed'
                    : undefined,
                ),
              );
            }
            active.throwIfAborted();
            response.writeHead(204).end();
            return;
          }
          if (
            body.command === 'begin-attachment' ||
            body.command === 'publish-attachment'
          ) {
            const { operationId } = body.args;
            const grant = uploads.get(operationId);
            if (
              !grant ||
              grant.settling ||
              grant.entry !== entry ||
              grant.sessionId !== id
            )
              throw denied();
            const upload = AbortSignal.any([active, grant.lifetime]);
            const register = body.command === 'begin-attachment';
            if (register && grant.begin) throw denied();
            if (!register) {
              if (!grant.begin) throw denied();
              await grant.begin;
            }
            const authorized = withAccountSessionAuthority(
              entry,
              grant.context,
              id,
              upload,
              async ({ origin }, tx) => {
                upload.throwIfAborted();
                if (grant.settling) throw denied();
                if (register) {
                  const writeId = attachmentWriteId(entry, id, operationId);
                  await lockDEntryA2AttachmentOperation(tx, writeId);
                  upload.throwIfAborted();
                  await recordDEntryA2Write(
                    tx,
                    entry.host,
                    job.jobId,
                    origin.session,
                    writeId,
                  );
                } else {
                  await assertDEntryA2WriteOpen(tx, origin.session);
                }
              },
            );
            if (register) grant.begin = authorized;
            await authorized;
            await verify(upload);
            if (!register) grant.published = true;
            response.writeHead(204).end();
            return;
          }
          const latest = await currentOrigin(entry, id);
          if (!latest) throw denied();
          let value = latest.binding;
          if (body.command === 'delegate') {
            const {
              callId,
              messageId,
              grantEpoch,
              preferenceRevision,
              request,
            } = body.args;
            try {
              const receipt = await delegate(
                entry,
                id,
                callId,
                messageId,
                grantEpoch,
                preferenceRevision,
                request,
                active,
              );
              if (request.operation === 'list') await verify(active);
              response.writeHead(200, { 'content-type': 'application/json' });
              response.end(JSON.stringify(receipt));
            } catch (error) {
              console.warn('[person-vm] delegation control refused', {
                stage: request.operation === 'list' ? 'roster' : 'admission',
                reason:
                  error instanceof TeamTaskPluginConflict
                    ? 'SESSION_CHANGING'
                    : error instanceof DataAccessError
                      ? 'AUTHORITY_DENIED'
                      : error instanceof PersonVmError
                        ? error.code
                        : active.aborted
                          ? 'ABORTED'
                          : 'DEPENDENCY_UNAVAILABLE',
              });
              if (error instanceof TeamTaskPluginConflict) throw denied();
              throw error;
            }
            return;
          }
          if (body.command === 'read-model') {
            const selected = await modelForRoot(entry, value);
            await verify(active);
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify(selected));
            return;
          }
          if (body.command === 'begin-terminal-a2-write') {
            const { operationId, issuedAt } = body.args;
            assertTerminalRegistrationFresh(issuedAt);
            const terminals = terminalAdmissions(entry);
            if (
              uploads.has(operationId) ||
              terminals.pending.has(operationId) ||
              terminals.pending.size >= 32 ||
              terminals.discarded.has(operationId) ||
              terminals.discarded.size >= 1024
            )
              throw denied();
            const begin = input.store.withWriter(entry.host, async ({ tx }) => {
              active.throwIfAborted();
              await lockDEntryA2AttachmentOperation(tx, operationId);
              active.throwIfAborted();
              if (terminals.discarded.has(operationId)) throw denied();
              await recordDEntryA2Write(
                tx,
                entry.host,
                job.jobId,
                value,
                operationId,
                'page-terminal',
              );
            });
            terminals.pending.set(operationId, begin);
            try {
              await begin;
              await verify(active);
              if (terminals.discarded.has(operationId)) throw denied();
              response.writeHead(204).end();
            } finally {
              terminals.pending.delete(operationId);
            }
            return;
          }
          if (body.command === 'begin-a2-write') {
            if (uploads.has(body.args.operationId)) throw denied();
            await input.store.withWriter(entry.host, ({ tx }) =>
              recordDEntryA2Write(
                tx,
                entry.host,
                job.jobId,
                value,
                body.args.operationId,
              ),
            );
            await verify(active);
            response.writeHead(204).end();
            return;
          }
          if (body.command === 'register-child') {
            // The Guest registration request comes from agent/created, but
            // the independently persisted native ancestry still has to agree.
            const guest = entry.guest;
            if (!guest || body.args.id === body.args.parent) throw denied();
            const fact = await guest.sessions.inspect(
              body.args.id,
              value.nativeWorkspaceId,
              active,
            );
            if (
              !fact ||
              fact.parentNativeSessionId !== value.nativeSessionId ||
              fact.nativeSessionId !== body.args.id ||
              fact.cwd !== value.cwd ||
              fact.agentPreset !== value.preset.agentPreset
            )
              throw denied();
            const epoch = body.args.subagentGrantEpoch;
            value = await input.store.withWriter(entry.host, async ({ tx }) => {
              if (
                epoch &&
                (value.parentNativeSessionId !== null ||
                  (await hasActiveDelegation(tx, value)) ||
                  (await readSubagentPluginGrant(tx, value, true)) !== epoch)
              )
                throw denied();
              return pinDEntryEmployeeSession(
                tx,
                DEntryEmployeeSessionBindingSchema.parse({
                  ...value,
                  nativeSessionId: fact.nativeSessionId,
                  parentNativeSessionId: fact.parentNativeSessionId,
                }),
              );
            });
          }
          await verify(active);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(value));
        },
      };
    },
  };

  const currentModel: ProductionAccountModelOwner['currentModel'] = async (
    binding,
    signal,
  ) => {
    const entry = entries.get(binding.personId);
    if (!entry || !sameDEntryAccountVm(entry.host, binding)) throw denied();
    const active = AbortSignal.any([
      entry.stop.signal,
      signal,
      AbortSignal.timeout(20_000),
    ]);
    for (;;) {
      await assertExact(entry, active, true);
      if (entry.failure || entry.owner?.revoked.aborted) throw denied();
      const current = await input.store.read(binding.personId);
      if (entry.model && current?.phase === 'running') {
        const { guest, owner } = entry;
        if (!guest || !owner) throw denied();
        await assertExact(entry, active);
        // A scheduled turn may reach the gateway without ever opening a
        // page. Its accepted task needs a live owner for terminal release.
        taskRuntime(entry, guest, owner).revoked.throwIfAborted();
        return entry.model;
      }
      await delay(25, undefined, { signal: active, ref: false });
    }
  };

  const runJournalOwners: ProductionAccountModelOwner['runJournalOwners'] =
    () =>
      [...entries.values()].flatMap((entry) => {
        const owner = entry.owner;
        if (!owner || !entry.guest || owner.revoked.aborted) return [];
        return [...entry.profiles.values()].map((endpoint) => ({
          owner,
          receipt: { binding: entry.host },
          endpoint,
          revoked: owner.revoked,
        }));
      });

  const recover: DEntryAccountHostProcessPort['recover'] = async (
    host,
    prior,
    signal,
  ) => {
    const entry = entries.get(host.personId);
    const owner = entry?.owner;
    if (
      !entry ||
      !owner ||
      !sameDEntryAccountHost(entry.host, host) ||
      prior.vmId !== host.vmId ||
      prior.cursor === null ||
      !prior.messageId
    )
      return null;
    const origin = await readDEntryEmployeeSessionOrigin(
      address(entry, prior.nativeSessionId),
    );
    if (!origin || origin.binding.parentNativeSessionId !== null) return null;
    const recoveryInput = await readAccountRecoveryPrompt(
      origin.binding,
      prior,
      signal,
    );
    if (recoveryInput) {
      const proof = z
        .object({ checkpointId: z.hex().length(64) })
        .nullable()
        .parse(
          await call(
            entry,
            'read-resume',
            {
              binding: origin.binding,
              nativeSessionId: prior.nativeSessionId,
              ...recoveryInput,
              messageId: prior.messageId,
              cursor: prior.cursor,
            },
            signal,
            owner,
          ),
        );
      if (proof)
        return {
          executionId: prior.executionId,
          predecessor: prior.generation,
          sessionId: prior.nativeSessionId,
          messageId: prior.messageId,
          cursor: prior.cursor,
          disposition: 'native-resumable',
        };
    }
    const fact = await readInbox(
      entry,
      prior.nativeSessionId,
      {
        messageId: prior.messageId,
        source: 'recovery',
      },
      signal,
      owner,
    );
    if (
      fact?.terminal !== 'succeeded' ||
      fact.cursor !== prior.cursor ||
      fact.observedCursor < prior.cursor
    )
      return null;
    const ensure = (active: AbortSignal) =>
      assertExact(entry, AbortSignal.any([active, owner.revoked]), true);
    const teamBefore = await antActivity(
      entry,
      owner,
      signal,
      prior.nativeSessionId,
      ensure,
    );
    if (teamBefore.busy) return null;
    const native = await owner.readNativeActivity(
      ensure,
      signal,
      prior.nativeSessionId,
    );
    const teamAfter = await antActivity(
      entry,
      owner,
      signal,
      prior.nativeSessionId,
      ensure,
    );
    if (
      !native.complete ||
      native.work.size ||
      teamAfter.busy ||
      teamBefore.revision !== teamAfter.revision
    )
      return null;
    // Terminal native state does not reconcile effects recorded elsewhere.
    // A5 must have settled the original Run and every related gateway attempt.
    const pending = await getDatabase().begin((tx) =>
      hasUnsettledDEntryRootEffects(tx, origin.binding),
    );
    if (pending) return null;
    await ensure(signal);
    return {
      executionId: prior.executionId,
      predecessor: prior.generation,
      sessionId: prior.nativeSessionId,
      messageId: prior.messageId,
      cursor: fact.observedCursor,
      disposition: 'finished',
    };
  };

  return {
    control,
    service,
    currentModel,
    runJournalOwners,
    recover,
    async close() {
      await Promise.allSettled(
        [...previousOwners.values()].map(({ recovery }) => recovery),
      );
      const cleanup = AbortSignal.timeout(input.configuration.cleanupTimeoutMs);
      const settled = await Promise.allSettled(
        [...entries.values()].map((entry) =>
          retire(entry, 'shutdown', cleanup),
        ),
      );
      const failures = settled.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      );
      if (failures.length)
        throw new AggregateError(
          failures,
          'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNJOINED',
        );
    },
    async openNativeDocument(args: {
      host: DEntryAccountHostKey;
      jobId: string;
      context: RequestContext;
      workspaceId: string;
      signal: AbortSignal;
    }) {
      const entry = entries.get(args.host.personId);
      const guest = await control.get(args.host, args.jobId, args.signal);
      if (!entry?.owner || !guest?.revoked) throw unavailable();
      const owner = entry.owner;
      const assertCurrent = async (
        context: RequestContext,
        signal: AbortSignal,
      ) => {
        if (
          context.actor.type !== 'user' ||
          context.actor.id !== entry.host.personId ||
          context.organizationId !== entry.host.organizationId ||
          context.sessionId !== args.context.sessionId ||
          context.workspaceId !== args.workspaceId
        )
          throw denied();
        await assertCarrier(entry, owner, signal);
      };
      const authorizePreview = async (
        context: RequestContext,
        rootSessionId: string,
        request: AccountPreviewRequest,
        signal: AbortSignal,
      ): Promise<ReturnType<typeof accountPreviewPath>> => {
        await assertCurrent(context, signal);
        const path = await withAccountSessionAuthority(
          entry,
          context,
          rootSessionId,
          signal,
          async ({ origin }, tx) => {
            await assertDEntryA2WriteOpen(tx, origin.session);
            const result = accountPreviewPath(
              origin.session.cwd,
              request.path,
              request.baseFile,
            );
            const employeeId = result.relative.split('/')[0]!;
            const recipient = await readCurrentPersonVmWakeEmployee(
              tx,
              entry.host,
              employeeId,
            );
            if (!recipient) throw denied();
            return result;
          },
        );
        await assertCurrent(context, signal);
        return path;
      };
      await assertCurrent(args.context, args.signal);
      const goalBinding = async (
        context: RequestContext,
        id: string,
        signal: AbortSignal,
      ) => {
        await assertCurrent(context, signal);
        const origin = await currentOrigin(entry, id);
        if (
          !origin ||
          origin.binding.parentNativeSessionId !== null ||
          origin.binding.workspaceId !== args.workspaceId
        )
          throw denied();
        await createDEntryEmployeeSessionGate(guest.sessions).assertPreset(
          origin.binding,
          signal,
        );
        await withAccountSessionAuthority(
          entry,
          context,
          id,
          signal,
          async () => undefined,
        );
        await assertCurrent(context, signal);
        return origin.binding;
      };
      return {
        authorizePreview,
        ...(entry.goalAvailable &&
          input.configuration.nativeGoalEnabled && {
            goal: {
              async mutate(
                context: RequestContext,
                id: string,
                requestId: string,
                mutation: DEntryGoalMutation,
                signal: AbortSignal,
                line?: string,
                approve?: (value: JsonValue) => void,
              ) {
                const binding = await goalBinding(context, id, signal);
                return goalRuntime(entry, owner).mutate(
                  context,
                  binding,
                  requestId,
                  mutation,
                  signal,
                  line,
                  approve,
                );
              },
              async pause(
                context: RequestContext,
                id: string,
                expected: { id: string; revision: number },
                signal: AbortSignal,
                line?: string,
                selection?: AbortSignal,
              ) {
                const binding = await goalBinding(context, id, signal);
                return goalRuntime(entry, owner).pause(
                  context,
                  binding,
                  expected,
                  signal,
                  line,
                  selection,
                );
              },
              async clear(
                context: RequestContext,
                id: string,
                expected: { id: string; revision: number },
                line: string,
                signal: AbortSignal,
                selection: AbortSignal,
              ) {
                const binding = await goalBinding(context, id, signal);
                const result = await withAccountSessionAuthority(
                  entry,
                  context,
                  id,
                  signal,
                  async ({ origin }, tx, active) => {
                    await assertDEntryA2WriteOpen(tx, origin.session);
                    return goalRuntime(entry, owner).clear(
                      binding,
                      expected,
                      line,
                      active,
                      tx,
                      selection,
                    );
                  },
                );
                await goalBinding(context, id, signal);
                return result;
              },
              async command(
                context: RequestContext,
                id: string,
                line: string,
                signal: AbortSignal,
                phase: 'plan' | 'readonly',
              ) {
                await goalBinding(context, id, signal);
                const result = await call(
                  entry,
                  phase === 'plan'
                    ? 'goal-command-plan'
                    : 'goal-command-readonly',
                  { id, line },
                  signal,
                  owner,
                );
                await goalBinding(context, id, signal);
                return result;
              },
              async get(
                context: RequestContext,
                id: string,
                signal: AbortSignal,
              ) {
                await goalBinding(context, id, signal);
                const result = await call(
                  entry,
                  'goal-read',
                  { id },
                  signal,
                  owner,
                );
                await goalBinding(context, id, signal);
                return result;
              },
            },
          }),
        host: entry.host,
        jobId: args.jobId,
        binding: entry.host,
        owner,
        adapter: entry.adapter,
        revoked: guest.revoked,
        sessions: guest.sessions,
        employeeWorkspace: guest.employeeWorkspace,
        async antCollab(
          context: RequestContext,
          rootSessionId: string,
          state: z.infer<typeof accountAntCollabStateSchema> | undefined,
          signal: AbortSignal,
        ) {
          return runAccountTeamTaskControl({
            host: entry.host,
            store: input.store,
            context,
            rootSessionId,
            state,
            signal,
            assertCurrent: () => assertCurrent(context, signal),
            invoke: (command, args) =>
              call(entry, command, args, signal, owner),
          });
        },
        async listWorkspaceDirectory(
          context: RequestContext,
          rootSessionId: string,
          path: string,
          signal: AbortSignal,
        ) {
          await assertCurrent(context, signal);
          const authorizePath = () =>
            withAccountSessionAuthority(
              entry,
              context,
              rootSessionId,
              signal,
              async ({ origin }, tx) => {
                await assertDEntryA2WriteOpen(tx, origin.session);
                return accountDirectoryPath(origin.session.cwd, path);
              },
            );
          const relative = await authorizePath();
          const listing = accountDirectoryReply.parse(
            await call(
              entry,
              'list-workspace-files',
              { id: rootSessionId, path: relative },
              signal,
              owner,
            ),
          );
          if (
            ('path' in listing && listing.path !== relative) ||
            (await authorizePath()) !== relative
          )
            throw denied();
          await assertCurrent(context, signal);
          return listing;
        },
        async readWorkspacePreview(
          context: RequestContext,
          rootSessionId: string,
          request: AccountPreviewRequest,
          signal: AbortSignal,
        ) {
          const path = await authorizePreview(
            context,
            rootSessionId,
            request,
            signal,
          );
          const read = (
            relative: string,
            mode: AccountPreviewRequest['mode'],
            offset: number,
            length: number,
          ) =>
            owner.readAccountPreview(
              entry.secret,
              JSON.stringify({
                generation: entry.host.generation,
                id: rootSessionId,
                path: relative,
                mode,
                offset,
                length,
              }),
              (active) => assertExact(entry, active),
              signal,
            );
          if (path.baseRelative)
            assertAccountPreviewBaseFile(
              await read(path.baseRelative, 'stat', 0, 1),
              request.baseFile ?? path.baseRelative,
            );
          const data = await read(
            path.relative,
            request.mode,
            request.offset,
            request.length,
          );
          if (
            (await authorizePreview(context, rootSessionId, request, signal))
              .absolute !== path.absolute
          )
            throw denied();
          return data === null ? null : { absolutePath: path.absolute, data };
        },
        async assertAttachmentAccess(
          context: RequestContext,
          rootSessionId: string,
          signal: AbortSignal,
        ) {
          await assertCurrent(context, signal);
          await withAccountSessionAuthority(
            entry,
            context,
            rootSessionId,
            signal,
            async ({ origin }, tx) => {
              await assertDEntryA2WriteOpen(tx, origin.session);
            },
          );
          await assertCurrent(context, signal);
        },
        async uploadAttachment(
          context: RequestContext,
          request: { sessionId: string; name?: string | undefined },
          body: AccountAttachmentBody,
          signal: AbortSignal,
        ) {
          await assertCurrent(context, signal);
          // The account HTTP route mints this ID after ignoring caller
          // headers. The same ID follows the Guest's exact A2 write receipt.
          const operationId = context.requestId;
          const grant: NonNullable<ReturnType<typeof uploads.get>> = {
            entry,
            context,
            sessionId: request.sessionId,
            lifetime: AbortSignal.any([signal, owner.revoked]),
            settling: false,
          };
          uploads.set(operationId, grant);
          try {
            const receipt = await owner.uploadAccountAttachment(
              entry.secret,
              { ...request, operationId },
              body,
              (active) => assertCarrier(entry, owner, active),
              AbortSignal.any([signal, owner.revoked]),
            );
            if (!grant.begin || !grant.published || !grant.finished)
              throw unavailable();
            return receipt;
          } finally {
            grant.settling = true;
            // Keep the grant until registration commits or fails. A receipt
            // can race the original caller losing its HTTP connection.
            if (grant.begin) await Promise.allSettled([grant.begin]);
            else uploads.delete(operationId);
          }
        },
        async delegationStatus(
          context: RequestContext,
          id: string,
          signal: AbortSignal,
        ) {
          await assertCurrent(context, signal);
          const status = await delegationStatus(
            entry,
            owner,
            context,
            id,
            signal,
          );
          await assertCurrent(context, signal);
          return status;
        },
        task: taskRuntime(entry, guest, owner),
        assertCurrent,
      };
    },
  };
}
