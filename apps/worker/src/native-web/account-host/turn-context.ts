import { bplabsFeishuOrganizationId } from '@allrice/database/mcp-services';
import {
  UuidSchema,
  brandMediaPluginPublished,
  readBuiltInDelegationEvidence,
  readDEntryAdmittedTeamIntent,
  type DEntryEmployeeSessionBinding,
  type RequestContext,
} from '@allrice/contracts';
import {
  DEntryA2WriteFrozenError,
  assertDEntryAccountHostReader,
  getDatabase,
  isDEntryAccountReadConflict,
  readContentPrincipal,
  readCurrentPersonVmWakeEmployee,
  readDEntryA2WritePublicationEmployee,
  readDEntryEmployeeSessionOrigin,
  readDEntryLoginDispatchDeadline,
  waitForDEntryAccountRead,
  withDEntryAccountReadPublication,
  withDatabaseShortRead,
} from '@allrice/database';
import { EgressError } from '@allrice/egress-gateway';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
} from '@allrice/person-vm';
import {
  accountAuthorityTemporarilyUnavailable,
  accountVmShortReadPoolBusy,
  awaitAccountAuthorityRead,
} from '../../person-vm/model-authorization/authority-read.js';
import {
  accountModelSelectionEnabled,
  readAccountModelForRoot,
  readAccountModelChoiceForGuest,
} from '../account-model-selection.js';
import { brandMediaTurnSource } from './brand-media-grant.js';
import type { ManagedCarrierOffer } from '../account-capabilities/managed-carrier-wire.js';
import {
  accountTurnBindingPending,
  type AccountTurnCandidate,
  type AccountTurnLocator,
} from '../account-capabilities/turn-context-wire.js';
import {
  prepareAccountGuestVocationalRead,
  readAccountGuestSession,
  readAccountGuestVocational,
} from './sessions.js';
import { address, denied, type Entry } from './state.js';
import type { AccountHostReverseCommand } from './wire.js';

type Transaction = Parameters<typeof readAccountGuestVocational>[1];

export type AccountTurnContextCommand = Extract<
  AccountHostReverseCommand,
  { command: 'read-turn-prep' | 'read-turn-dispatch' }
>;

export const accountTurnBindingBlocked = Symbol('account turn binding blocked');

type ManagedCandidate = Extract<AccountTurnCandidate, { authority: unknown }>;
type TurnHost = Pick<Entry, 'adapter' | 'stop' | 'host' | 'mcpServices'>;

/** Fold the optional presence hint into the existing admitted turn read.
 * This carries no authorization or provider data. The gateway revalidates. */
function mcpCandidate(tx: Transaction, entry: TurnHost) {
  return entry.mcpServices
    ? tx`q.input->>'teamReturnToLead' is distinct from 'true' and exists (
        select 1 from allrice_user_mcp_connections c
        join allrice_organizations org on org.id=c.organization_id and org.archived_at is null
        left join allrice_organization_oauth_apps f
          on c.app_key='feishu' and f.organization_id=c.organization_id and f.provider='feishu'
        where c.organization_id=q.organization_id and c.workspace_id=q.workspace_id
          and c.person_id=q.person_id and c.status='active'
          and (c.app_key<>'feishu' or (
            cardinality(c.feishu_tool_grants)>0
            and (not c.refresh_unconfirmed or c.refresh_lease_until>clock_timestamp())
            and case when f.provider is null then
              org.id=${bplabsFeishuOrganizationId} and org.slug='bplabs' and c.oauth_app_revision=0
              else f.enabled and f.encrypted_app_secret is not null
                and f.app_id=c.oauth_app_id and f.revision=c.oauth_app_revision end
          ))
          and not exists (
            select 1 from allrice_user_mcp_employee_exclusions x
            where x.organization_id=c.organization_id and x.workspace_id=c.workspace_id
              and x.person_id=c.person_id and x.app_key=c.app_key
              and x.employee_instance_id=q.employee_instance_id
          )
      )`
    : tx`null::boolean`;
}
const offeredTurns = new WeakMap<TurnHost, Map<string, ManagedCandidate>>();

export function trackAccountTurnClaim(
  entry: TurnHost,
  candidate: ManagedCandidate,
  settled: Promise<unknown>,
) {
  let turns = offeredTurns.get(entry);
  if (!turns) offeredTurns.set(entry, (turns = new Map()));
  const { sessionId } = candidate.locator;
  turns.set(sessionId, candidate);
  const release = () => {
    if (turns.get(sessionId) === candidate) turns.delete(sessionId);
  };
  void settled.then(release, release);
  return release;
}

async function assertClaimCurrent(
  entry: TurnHost,
  binding: DEntryEmployeeSessionBinding,
  candidate: ManagedCandidate,
  tx: Transaction,
  signal: AbortSignal,
) {
  const { host } = entry;
  const { locator, authority: expected } = candidate;
  const [task] = await tx`select 1 from allrice_d_entry_task_queue
    where id=${expected.taskId} and source='prompt'
      and request_id=${locator.requestId} and login_session_id=${expected.loginSessionId}
      and person_id=${binding.personId} and organization_id=${binding.organizationId}
      and workspace_id=${binding.workspaceId} and employee_instance_id=${binding.employeeInstanceId}
      and thread_id=${binding.threadId} and native_session_id=${locator.sessionId}
      and vm_id=${binding.vmId} and state in ('dispatching','running','uncertain','recovering')
      and native_operation='dispatch' and native_attempt_id=${locator.scopeId}
      and no_acceptance_retryable is null
      and claim_generation=${host.generation} and native_generation=${host.generation}
      and claim_instance_id=${host.instanceId} and native_instance_id=${host.instanceId}
      and claim_epoch=${host.leaseEpoch} and native_epoch=${host.leaseEpoch}`;
  // A readback can rotate the queue claim under the same Host. The native
  // attempt and its scope remain the identity of the occurrence being read.
  if (!task) throw new EgressError('STALE_BINDING');
  if (
    !(
      await readContentPrincipal(
        {
          actor: { type: 'user', id: binding.personId },
          sessionId: expected.loginSessionId,
          organizationId: binding.organizationId,
          workspaceId: binding.workspaceId,
        },
        tx,
      )
    )?.writable
  )
    throw denied();
  const employee = await readCurrentPersonVmWakeEmployee(
    tx,
    host,
    binding.employeeInstanceId,
    false,
    signal,
  );
  if (!employee) throw denied();
  if (
    employee.workspaceId !== binding.workspaceId ||
    employee.employeeRevision !== expected.employeeRevision ||
    employee.employeeVersionId !== expected.employeeVersionId ||
    offeredTurns.get(entry)?.get(locator.sessionId) !== candidate
  )
    throw new EgressError('STALE_BINDING');
}

/** Prepare from the committed arm before the caller opens its native inbox fence. */
export async function pushAccountTurnPreparation(input: {
  entry: Entry;
  jobId: string;
  locator: AccountTurnLocator;
  caller: AbortSignal;
  carrier?: ManagedCarrierOffer;
  stage(
    candidate: AccountTurnCandidate,
    active: AbortSignal,
    beforeSend: () => void,
  ): Promise<void>;
}) {
  const { entry, jobId, locator, caller, carrier } = input;
  const { host, adapter } = entry;
  const selectable = accountModelSelectionEnabled(adapter, locator.sessionId);
  if (
    !UuidSchema.safeParse(locator.scopeId).success ||
    (selectable && !carrier)
  )
    return;
  let sent = false;
  let staging: Promise<void> | undefined;
  using lifetime = createLinkedAbortSignal([caller, entry.stop.signal]);
  const signal = lifetime.signal;
  using optional = createLinkedAbortSignal([signal]);
  const catalogRead = optionalProjection(
    optional.signal,
    performance.now() + optionalTurnProjectionMs,
    async (checking) => prepareAccountGuestVocationalRead(adapter, checking),
  );
  let catalog: Awaited<typeof catalogRead> = projectionUnavailable;
  void catalogRead.then(
    (result) => (catalog = result),
    () => {},
  );
  try {
    const preparedVocational = carrier ? undefined : await catalogRead;
    const prepared = await withDEntryAccountReadPublication(
      getDatabase(),
      signal,
      async (tx, publication) => {
        const active = publication.signal;
        // An armed ordinary A4 occurrence is a locator for this projection.
        // The original inbox path still independently authorizes its offer.
        const readOccurrence = (pinnedId?: string) => tx<
          {
            id: string;
            login_session_id: string;
            workspace_id: string;
            employee_instance_id: string;
            thread_id: string;
            input: Record<string, unknown>;
            mcp_candidate: boolean | null;
          }[]
        >`
          select id, login_session_id, workspace_id, employee_instance_id, thread_id, input,
            ${mcpCandidate(tx, entry)} as mcp_candidate
          from allrice_d_entry_task_queue q
          where source='prompt'
            and person_id=${host.personId} and organization_id=${host.organizationId}
            and vm_id=${host.vmId}
            and native_session_id=${locator.sessionId} and request_id=${locator.requestId}
            and login_session_id is not null
            and state='dispatching' and native_operation='dispatch'
            and claim_id=${locator.scopeId} and native_attempt_id=${locator.scopeId}
            and claim_generation=${host.generation} and native_generation=${host.generation}
            and claim_instance_id=${host.instanceId} and native_instance_id=${host.instanceId}
            and claim_epoch=${host.leaseEpoch} and native_epoch=${host.leaseEpoch}
            and native_message_id is null and no_acceptance_retryable is null
            and not (input ? 'brandMediaAi')
          ${pinnedId ? tx`and id=${pinnedId} for share nowait` : tx``}`;
        const [task] = await readOccurrence();
        if (!task) return;
        const context: RequestContext = {
          requestId: task.id,
          sessionId: task.login_session_id,
          actor: { type: 'user', id: host.personId },
          organizationId: host.organizationId,
          workspaceId: task.workspace_id,
          memberships: [],
          authenticatedAt: new Date().toISOString(),
        };
        if (!(await readContentPrincipal(context, tx, true))?.writable)
          throw denied();
        await assertDEntryAccountHostReader(tx, host, jobId, active);
        const root = await readDEntryEmployeeSessionOrigin(
          address(entry, locator.sessionId),
          tx,
        );
        const binding = root?.binding;
        if (
          !binding ||
          binding.parentNativeSessionId !== null ||
          binding.workspaceId !== task.workspace_id ||
          binding.employeeInstanceId !== task.employee_instance_id ||
          binding.threadId !== task.thread_id
        )
          throw denied();
        const employee = await readDEntryA2WritePublicationEmployee(
          tx,
          binding,
          active,
        );
        const [armed] = await readOccurrence(task.id);
        if (
          !armed ||
          armed.login_session_id !== task.login_session_id ||
          armed.workspace_id !== task.workspace_id ||
          armed.employee_instance_id !== task.employee_instance_id ||
          armed.thread_id !== task.thread_id
        )
          return;
        const route = selectable
          ? await readAccountModelForRoot(binding, adapter, tx, true)
          : null;
        if (selectable && !route) throw denied();
        const readVocational = preparedVocational ?? catalog;
        const vocational =
          readVocational === projectionUnavailable
            ? undefined
            : await readAccountGuestVocational(
                {
                  session: binding,
                  adapter,
                  requestId: context.requestId,
                  signal: active,
                  readVocational,
                },
                tx,
              );
        const loginDeadline = await readDEntryLoginDispatchDeadline(
          tx,
          context,
        );
        const input = armed.input ?? {};
        const brandMediaGrant =
          brandMediaPluginPublished && brandMediaTurnSource(input) === 'read'
            ? await (
                await import('./brand-media-grant.js')
              ).readGuestBrandMediaGrant(tx, binding, { ordinaryRoot: true })
            : null;
        const teamIntent =
          readBuiltInDelegationEvidence(input, binding, {
            id: task.id,
            loginSessionId: task.login_session_id,
            requestId: locator.requestId,
          }) ?? readDEntryAdmittedTeamIntent(input, binding.nativeSessionId);
        const preparation = {
          ...(teamIntent && { teamIntent }),
          sessionBinding: {
            binding: { ...binding, parentNativeSessionId: null },
            peerEmployeeIds: [],
            vocational,
          },
          brandMediaGrant,
          ...(armed.mcp_candidate !== null && {
            mcpCandidate: armed.mcp_candidate,
          }),
        };
        const candidate: AccountTurnCandidate = carrier
          ? {
              locator,
              preparation: {
                ...preparation,
                modelRoute: route?.selected ?? null,
              },
              authority: {
                carrier,
                taskId: task.id,
                loginSessionId: task.login_session_id,
                ...employee,
                route: route && {
                  connectionId: route.connectionId,
                  pickerRevision: route.pickerRevision,
                  ...(route.credentialRevision !== undefined && {
                    credentialRevision: route.credentialRevision,
                  }),
                },
              },
            }
          : { locator, preparation: { ...preparation, modelRoute: null } };
        return { candidate, loginDeadline };
      },
    );
    if (!prepared) return;
    // The staged route is only a candidate. Inbox admission checks the
    // same picker revision and connection, and the provider write pins it again.
    await (staging = input.stage(prepared.candidate, signal, () => {
      signal.throwIfAborted();
      if (performance.now() >= prepared.loginDeadline) throw denied();
      sent = true;
    }));
    return prepared.candidate;
  } catch (error) {
    // A missing acknowledgement after handoff cannot authorize a pull retry.
    await staging?.catch(() => {});
    signal.throwIfAborted();
    if (
      sent ||
      !(
        error instanceof DEntryA2WriteFrozenError ||
        (error instanceof DOMException && error.name === 'TimeoutError') ||
        isDEntryAccountReadConflict(error)
      )
    )
      throw error;
  }
}

async function readBindingDecision<T>(
  signal: AbortSignal,
  read: (tx: Transaction, active: AbortSignal) => Promise<T>,
) {
  let rejected: { error: unknown } | undefined;
  try {
    return await withDatabaseShortRead(
      signal,
      async (tx, active) => {
        try {
          return await read(tx, active);
        } catch (error) {
          rejected = { error };
          throw error;
        }
      },
      getDatabase(),
      { repeatableRead: true },
    );
  } catch (error) {
    signal.throwIfAborted();
    // A connection failure during rollback cannot undo an A2 decision.
    throw rejected ? rejected.error : error;
  }
}

export async function probeAccountTurnBinding<T>(
  signal: AbortSignal,
  read: (tx: Transaction, active: AbortSignal) => Promise<T>,
  verifyHost?: (active: AbortSignal, tx: Transaction) => Promise<void>,
): Promise<T | typeof accountTurnBindingBlocked> {
  let hostVerified = verifyHost === undefined;
  try {
    return await readBindingDecision(signal, async (tx, active) => {
      await verifyHost?.(active, tx);
      hostVerified = true;
      // A2 uses unlocked reads. An incompatible relation lock should hand
      // off to read-session, even during the initial origin lookup.
      await tx`set local lock_timeout = '1ms'`;
      return read(tx, active);
    });
  } catch (error) {
    signal.throwIfAborted();
    if (
      hostVerified &&
      (error instanceof DEntryA2WriteFrozenError ||
        (error instanceof Error && 'code' in error && error.code === '55P03'))
    )
      return accountTurnBindingBlocked;
    throw error;
  }
}

const projectionUnavailable = Symbol('turn projection unavailable');
// Charge optional preparation from receipt, including authority and A2
// checks, so late admission cannot add another projection budget.
const optionalTurnProjectionMs = 1_200;
async function optionalProjection<T>(
  signal: AbortSignal,
  until: number,
  read: (checking: AbortSignal) => Promise<T>,
): Promise<T | typeof projectionUnavailable> {
  signal.throwIfAborted();
  const timeoutMs = Math.ceil(until - performance.now());
  if (timeoutMs <= 0) return projectionUnavailable;
  try {
    return await withLinkedAbortSignal(
      [signal],
      (checking) => waitForDEntryAccountRead(read(checking), checking),
      { timeoutMs },
    );
  } catch {
    signal.throwIfAborted();
    return projectionUnavailable;
  }
}

function turnBindingRead(
  binding: DEntryEmployeeSessionBinding,
  requestId: string,
) {
  return (tx: Transaction, active: AbortSignal) =>
    readAccountGuestSession(
      {
        session: binding,
        request: { id: binding.nativeSessionId },
        requestId,
        signal: active,
      },
      tx,
    );
}

async function readPreparedVocational(
  session: DEntryEmployeeSessionBinding,
  adapter: Entry['adapter'],
  requestId: string,
  signal: AbortSignal,
) {
  if (!adapter?.vocationalTools?.length) return [];
  const catalog = await prepareAccountGuestVocationalRead(adapter, signal);
  signal.throwIfAborted();
  return withDatabaseShortRead(
    signal,
    (tx, active) =>
      readAccountGuestVocational(
        {
          session,
          adapter,
          requestId,
          signal: active,
          readVocational: catalog,
        },
        tx,
      ),
    getDatabase(),
    { repeatableRead: true },
  );
}

export function readAccountTurnContext(
  entry: TurnHost,
  binding: DEntryEmployeeSessionBinding,
  body: AccountTurnContextCommand,
  requestId: string,
  signal: AbortSignal,
  verifyCurrentHost: (signal: AbortSignal, tx: Transaction) => Promise<void>,
  receivedAt = performance.now(),
) {
  if (
    binding.nativeSessionId !== body.args.id ||
    binding.parentNativeSessionId !== null
  )
    throw denied();
  const siblings = new AbortController();
  return withLinkedAbortSignal(
    [signal, entry.stop.signal, siblings.signal],
    async (active) => {
      const adapter = entry.adapter;
      const readBinding = turnBindingRead(binding, requestId);
      // A picker proof without a model request is the binding-only claim
      // check. The Host must still hold the identity registered by its offer.
      const checkingClaim =
        body.command === 'read-turn-dispatch' &&
        !body.args.model &&
        body.args.picker === true;
      const occurrence = checkingClaim ? body.args.claim : undefined;
      const claim = checkingClaim
        ? offeredTurns.get(entry)?.get(body.args.id)
        : undefined;
      if (
        checkingClaim &&
        (!claim ||
          !occurrence ||
          claim.locator.scopeId !== occurrence.scopeId ||
          claim.locator.requestId !== occurrence.requestId)
      )
        throw new EgressError('STALE_BINDING');
      const observed = await awaitAccountAuthorityRead(
        active,
        () =>
          probeAccountTurnBinding(
            active,
            async (tx, checking) => {
              const sessionBinding = await readBinding(tx, checking);
              if (claim)
                await assertClaimCurrent(entry, binding, claim, tx, checking);
              if (body.command !== 'read-turn-prep') return { sessionBinding };
              // A4 owns the single admitted native occurrence for this root.
              // Rebuild the same intent after resume or when no push was staged.
              const [task, conflicting] = await tx<
                {
                  id: string;
                  requestId: string;
                  loginSessionId: string | null;
                  input: Record<string, unknown>;
                  mcpCandidate: boolean | null;
                }[]
              >`
            select id,input,request_id as "requestId",login_session_id as "loginSessionId",
              ${mcpCandidate(tx, entry)} as "mcpCandidate"
            from allrice_d_entry_task_queue q
            where person_id=${binding.personId} and organization_id=${binding.organizationId}
              and vm_id=${binding.vmId} and workspace_id=${binding.workspaceId}
              and employee_instance_id=${binding.employeeInstanceId}
              and native_session_id=${binding.nativeSessionId} and thread_id=${binding.threadId}
              and claim_generation=${entry.host.generation}
              and state in ('dispatching','running','recovering') and source='prompt'
              and exists (select 1 from allrice_sessions login where login.id=q.login_session_id
                and login.user_id=q.person_id and login.revoked_at is null
                and login.expires_at>clock_timestamp())
            limit 2`;
              if (conflicting) throw denied();
              return {
                sessionBinding,
                brandSource: brandMediaTurnSource(task?.input),
                mcpPresence: task?.mcpCandidate ?? undefined,
                teamIntent:
                  task &&
                  (readBuiltInDelegationEvidence(task.input, binding, task) ??
                    readDEntryAdmittedTeamIntent(
                      task.input,
                      binding.nativeSessionId,
                    )),
              };
            },
            verifyCurrentHost,
          ),
        (error) =>
          !accountVmShortReadPoolBusy(error) &&
          accountAuthorityTemporarilyUnavailable(error),
      );
      if (observed === accountTurnBindingBlocked)
        return accountTurnBindingPending;
      const { sessionBinding, teamIntent, brandSource, mcpPresence } = observed;
      if (claim) return { sessionBinding, modelRoute: null };

      const verifyBeforeModelRetry = async (
        active: AbortSignal,
        tx: Transaction,
      ) => {
        await verifyCurrentHost(active, tx);
        await readBinding(tx, active);
      };
      const model = body.args.model
        ? readAccountModelChoiceForGuest(
            binding,
            adapter,
            active,
            verifyBeforeModelRetry,
          )
        : null;
      const modelReceipt = (selected: Awaited<typeof model>) => {
        if (body.args.picker && !selected) throw denied();
        return {
          modelRoute: selected?.selected ?? null,
          ...(body.args.picker &&
            selected && {
              picker: {
                connectionId: selected.connectionId,
                pickerRevision: selected.pickerRevision,
                ...(selected.credentialRevision !== undefined && {
                  credentialRevision: selected.credentialRevision,
                }),
              },
            }),
        };
      };
      if (body.command === 'read-turn-dispatch') {
        const selected = await model;
        active.throwIfAborted();
        return { sessionBinding, ...modelReceipt(selected) };
      }

      const optionalUntil = receivedAt + optionalTurnProjectionMs;
      const brand =
        brandMediaPluginPublished && brandSource
          ? optionalProjection(active, optionalUntil, async (checking) => {
              const { readGuestBrandMediaGrant } =
                await import('./brand-media-grant.js');
              return withDatabaseShortRead(
                checking,
                (tx) =>
                  readGuestBrandMediaGrant(
                    tx,
                    binding,
                    brandSource === 'page-action'
                      ? { aiRoot: true }
                      : { ordinaryRoot: true },
                  ),
                getDatabase(),
              );
            })
          : null;
      const vocation =
        brand && brandSource === 'page-action'
          ? []
          : optionalProjection(active, optionalUntil, (checking) =>
              readPreparedVocational(binding, adapter, requestId, checking),
            );
      const reads = [vocation, model, brand] as const;
      try {
        const [vocationalTools, selected, grant] = await Promise.all(reads);
        active.throwIfAborted();
        const brandMediaGrant =
          grant === projectionUnavailable
            ? {
                ...(brandSource === 'page-action' && { aiRoot: true as const }),
                grant: null,
                unconfirmed: true as const,
              }
            : grant;
        return {
          sessionBinding: {
            ...sessionBinding,
            // A projection that ran out of time is unresolved. The Guest
            // can perform the independent, bounded vocational read.
            ...(vocationalTools !== projectionUnavailable && {
              vocational: vocationalTools,
            }),
          },
          ...modelReceipt(selected),
          ...(teamIntent && { teamIntent }),
          ...(mcpPresence !== undefined && { mcpCandidate: mcpPresence }),
          brandMediaGrant,
        };
      } catch (error) {
        siblings.abort(error);
        await Promise.allSettled(reads);
        throw error;
      }
    },
  );
}
