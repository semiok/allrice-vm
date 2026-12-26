import {
  accountDraftThreadBirth,
  accountThreadAwaitingFirstPrompt,
} from './d-entry-first-prompt.ts';
import { randomUUID } from 'node:crypto';
import {
  dEntryNewSessionTitle,
  accountStartupTarget,
  type AccountStartupSelection,
  type DEntryAccountHostKey,
  type DEntryEmployeeSessionTarget,
  type DEntryIdentity,
  type DEntrySelectionInput,
  type RequestContext,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { getDatabase } from './core/client.ts';
import { readContentPrincipal } from './content-maintenance.ts';
import { createAssignedChatSession } from './workspace/service.ts';
import {
  createEmployeeInstance,
  getEmployeeInstance,
} from './employees/employee-instances.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { DataAccessError } from './data.ts';
import {
  accountDelegationPrepared,
  accountDelegationPublished,
} from './d-entry-delegation.ts';
import { accountBrandMediaRoot } from './brand-media/account-root.ts';
import { observeAccountRead } from './d-entry-account-observation.ts';
import {
  DEntrySavedThreadUnavailable,
  accountThreadRootOnDisk,
  accountThreadRootRecorded,
  hasDEntryActiveAssignment,
  readDEntryEmployeeDirectoryProjection,
  requireDEntryNativeIdentity,
} from './d-entry.ts';
import { readDEntryOrganizationRelease } from './d-entry-release-policy.ts';
import { ensureWorkspaceManagedBrowserReady } from './tenant-employee-access.ts';

const denied = () => new DataAccessError('authorization_denied');

/** Record the explicit birth of an ordinary Workbench thread in its creation
 * transaction. The creation timestamp makes the lookup use tenant/time. */
async function recordAccountThreadBirth(
  tx: TransactionSql,
  threadId: string,
  draftLoginId?: string,
) {
  await tx`insert into allrice_audit_events
    (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,occurred_at,metadata)
    select organization_id,workspace_id,owner_id,'session.account.initialize',
      'chat_session',id,'recorded',${draftLoginId ? 'draft_first_prompt' : 'explicit_creation'},created_at,
      ${tx.json(draftLoginId ? { loginSessionId: draftLoginId } : {})}
    from allrice_chat_sessions where id=${threadId}`;
}

function explicitAccountThreadBirth(tx: TransactionSql) {
  return tx`exists (
    select 1 from allrice_audit_events e
    where e.organization_id=s.organization_id and e.occurred_at=s.created_at
      and e.workspace_id=s.workspace_id and e.actor_id=s.owner_id and e.resource_id=s.id
      and e.resource_type='chat_session' and e.action='session.account.initialize'
  )`;
}

export async function readDEntryAccountRootBirth(
  tx: TransactionSql,
  target: DEntryEmployeeSessionTarget,
) {
  const [birth] = await tx<
    { explicit: boolean; pending: boolean; prior: boolean }[]
  >`
    select ${explicitAccountThreadBirth(tx)} as explicit, exists (
      select 1 from allrice_d_entry_employee_root_claims c
      where c.thread_id=s.id and c.vm_id=${target.vmId}
    ) as pending, exists (
      select 1 from allrice_d_entry_employee_root_claims c
      where c.thread_id=s.id and c.vm_id<>${target.vmId}
      union all
      select 1 from allrice_d_entry_employee_sessions b
      where b.thread_id=s.id and b.parent_native_session_id is null
    ) as prior
    from allrice_chat_sessions s where s.id=${target.threadId}
      and s.organization_id=${target.organizationId} and s.workspace_id=${target.workspaceId}
      and s.owner_id=${target.personId} and s.employee_instance_id=${target.employeeInstanceId}
      and s.visibility='private' and s.execution_generation='4.0' and s.archived_at is null`;
  return birth;
}

/** First use is account-wide. An archived employee or a prior create audit
 * keeps a later empty workspace on the manual creation path. */
export function isDEntryFirstEmployee(
  context: RequestContext,
  workspaceId: string,
  signal?: AbortSignal,
  transaction?: TransactionSql,
  options?: { lock?: boolean },
) {
  if (transaction)
    return firstEmployeeAvailable(
      context,
      workspaceId,
      transaction,
      options?.lock ?? true,
      signal,
    );
  return getDatabase().begin((tx) =>
    firstEmployeeAvailable(context, workspaceId, tx, false, signal),
  );
}

async function firstEmployeeAvailable(
  context: RequestContext,
  workspaceId: string,
  tx: TransactionSql,
  lock: boolean,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    (context.workspaceId && context.workspaceId !== workspaceId)
  )
    throw denied();
  const scope = { ...context, workspaceId };
  const owner = {
    personId: context.actor.id,
    organizationId: context.organizationId,
  };
  await assertDEntryCutoverAdmission(tx, 'account');
  if (
    !(await readContentPrincipal(scope, tx, lock ? 'update_user' : false))
      ?.writable ||
    !(await readDEntryOrganizationRelease(owner, tx, lock)).released
  )
    throw denied();
  const [history] = await tx`select 1 where exists (
      select 1 from allrice_employee_instances
      where organization_id=${owner.organizationId} and owner_id=${owner.personId}
    ) or exists (
      select 1 from allrice_audit_events where organization_id=${owner.organizationId}
        and actor_id=${owner.personId} and action='employee.instance.create'
        and resource_type='employee_instance' and decision='allowed'
    )`;
  const available = !history && !(await hasDEntryActiveAssignment(tx, owner));
  signal?.throwIfAborted();
  return available;
}

/** The employee writer runs under the existing per-user admission lock. A
 * lost reply returns to ordinary discovery. */
export async function createDEntryFirstEmployee(
  context: RequestContext,
  workspaceId: string,
  host: DEntryAccountHostKey,
  jobId: string,
  signal: AbortSignal,
) {
  const created = await getDatabase().begin(async (tx) => {
    if (!(await firstEmployeeAvailable(context, workspaceId, tx, true, signal)))
      return null;
    if (
      host.personId !== context.actor.id ||
      host.organizationId !== context.organizationId
    )
      throw denied();
    const [ready] =
      await tx`select h.generation from allrice_d_entry_account_hosts h
      join person_virtual_machines v using (person_id,organization_id,vm_id,instance_id,lease_epoch)
      where h.person_id=${host.personId} and h.organization_id=${host.organizationId}
        and h.vm_id=${host.vmId} and h.instance_id=${host.instanceId}
        and h.lease_epoch=${host.leaseEpoch} and h.generation=${host.generation}
        and h.job_id=${jobId} and h.phase='running' and v.phase='running'
        and v.lease_owner is null
      for share of h,v nowait`;
    if (!ready) throw new DataAccessError('not_found');
    const scope = { ...context, workspaceId };
    const employee = await createEmployeeInstance(
      scope,
      {
        requestId: randomUUID(),
        workspaceId,
        expectedOwnerId: scope.actor.id,
        profile: {
          name: '小 A',
          appearance: {
            accentColor: 'blue',
            avatarType: 'initials',
            avatarValue: '小',
          },
        },
      },
      tx,
    );
    signal.throwIfAborted();
    return {
      mode: 'draft' as const,
      workspaceId,
      employeeInstanceId: employee.id,
    };
  });
  if (created && !signal.aborted)
    await ensureWorkspaceManagedBrowserReady(
      { organizationId: context.organizationId, workspaceId },
      context.actor.id,
    ).catch((error: unknown) => {
      console.warn('First employee browser preparation after commit', {
        employeeInstanceId: created.employeeInstanceId,
        error: error instanceof Error ? error.name : 'unknown',
      });
    });
  return created;
}

type ExistingAccountThreadOptions = {
  excludeThreadId?: string;
};

function readExistingAccountThread(
  tx: TransactionSql,
  identity: Pick<
    DEntryIdentity,
    'organizationId' | 'workspaceId' | 'personId' | 'employeeInstanceId'
  >,
  operationId?: string,
  brandMedia = false,
  draftLoginId?: string,
  { excludeThreadId }: ExistingAccountThreadOptions = {},
) {
  // A fixed operation can be retried only within its original creation scope.
  return tx<{ id: string; draft: boolean; owns_draft: boolean }[]>`
    select s.id, ${operationId ? accountDraftThreadBirth(tx) : tx`false`} as draft,
      ${draftLoginId ? accountDraftThreadBirth(tx, draftLoginId) : tx`false`} as owns_draft
    from allrice_chat_sessions s
    ${operationId ? tx`` : tx`left join person_virtual_machines v on v.person_id=s.owner_id and v.organization_id=s.organization_id`}
    where s.organization_id=${identity.organizationId}
      and s.workspace_id=${identity.workspaceId} and s.owner_id=${identity.personId}
      and s.employee_instance_id=${identity.employeeInstanceId} and s.execution_generation='4.0'
      and s.archived_at is null and s.visibility='private'
      and ${brandMedia}=${accountBrandMediaRoot(tx)}
      ${
        operationId
          ? tx`and s.id=${operationId}`
          : tx`and not ${accountDelegationPrepared(tx)}
            and not ${accountThreadAwaitingFirstPrompt(tx)}
            ${excludeThreadId ? tx`and s.id<>${excludeThreadId}` : tx``}
            and (
              v.vm_id is null
              or ${accountThreadRootOnDisk(tx)}
              or (${explicitAccountThreadBirth(tx)} and not ${accountThreadRootRecorded(tx)})
            )`
      }
    order by s.pinned_at desc nulls last,s.updated_at desc,s.id desc limit 1`;
}

export async function findExistingDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
  signal?: AbortSignal,
  options: ExistingAccountThreadOptions = {},
) {
  const identify = () => requireDEntryNativeIdentity(context, selection);
  const identity = signal
    ? await observeAccountRead(signal, identify)
    : await identify();
  const read = (join?: () => void) =>
    getDatabase().begin(async (tx) => {
      join?.();
      signal?.throwIfAborted();
      if (signal) await tx`set local lock_timeout = '400ms'`;
      await assertDEntryCutoverAdmission(tx, 'account');
      signal?.throwIfAborted();
      const [thread] = await readExistingAccountThread(
        tx,
        identity,
        undefined,
        false,
        undefined,
        options,
      );
      signal?.throwIfAborted();
      return thread?.id ?? null;
    });
  return signal ? observeAccountRead(signal, read) : read();
}

/** A startup can authorize an employee without allocating a Session. An
 * exact restore additionally requires a published, ordinary account thread. */
export async function requireDEntryAccountStartupIdentity(
  context: RequestContext,
  startup: AccountStartupSelection,
) {
  const identity = await requireDEntryNativeIdentity(
    context,
    accountStartupTarget(startup),
  );
  if ('threadId' in startup) {
    const sql = getDatabase();
    const [row] = await sql`select id from allrice_chat_sessions s
      where id=${startup.threadId} and not ${accountBrandMediaRoot(sql)}
        and ${accountDelegationPublished(sql)}
        and not ${accountThreadAwaitingFirstPrompt(sql)}`;
    if (!row) throw new DEntrySavedThreadUnavailable();
  }
  return identity;
}

/** Resolve a business thread before exposing its A1 native address. The
 * existing login-row lock serializes explicit creation and retries. */
export async function prepareDEntryAccountThread(
  context: RequestContext,
  selection: DEntrySelectionInput,
  operationId: string | undefined,
  signal: AbortSignal,
  authorizeDelegation?: (tx: TransactionSql) => Promise<void>,
  purpose?: 'brand-media' | 'draft',
  activeDraftThreadId?: string,
) {
  if (
    context.actor.type !== 'user' ||
    (context.workspaceId && context.workspaceId !== selection.workspaceId)
  )
    throw denied();
  if (selection.threadId) {
    if (operationId || (purpose === 'draft' && !context.sessionId))
      throw denied();
    const identity = await requireDEntryNativeIdentity(context, selection);
    const sql = getDatabase();
    const [hidden] = await sql`select id from allrice_chat_sessions s
      where id=${selection.threadId} and (${accountBrandMediaRoot(sql)}
        or (${selection.threadId !== activeDraftThreadId}
          and ${accountThreadAwaitingFirstPrompt(sql)}
          and not ${purpose === 'draft' ? accountDraftThreadBirth(sql, context.sessionId) : sql`false`}))`;
    if (hidden) throw denied();
    return { chosen: { ...selection, threadId: selection.threadId }, identity };
  }
  if (
    purpose &&
    (!operationId || (purpose === 'brand-media' && !authorizeDelegation))
  )
    throw denied();
  if (!context.sessionId) throw denied();
  const scope = { ...context, workspaceId: selection.workspaceId };
  const target = {
    organizationId: context.organizationId,
    personId: context.actor.id,
    workspaceId: selection.workspaceId,
    employeeInstanceId: selection.employeeInstanceId,
  };
  return getDatabase().begin(async (tx) => {
    if (authorizeDelegation && purpose === undefined) {
      await tx`set local lock_timeout = '500ms'`;
      await tx`set local statement_timeout = '1500ms'`;
    }
    await assertDEntryCutoverAdmission(tx, 'account');
    if (
      !(await readContentPrincipal(scope, tx, 'update_user'))?.writable ||
      !(await readDEntryOrganizationRelease(target, tx, true)).released
    )
      throw denied();
    await authorizeDelegation?.(tx);
    const employee = await getEmployeeInstance(
      scope,
      target.employeeInstanceId,
      tx,
    );
    signal.throwIfAborted();
    // 0249 and 0262 use 4.0 for the DSH execution family. The cutover and
    // account Host use separate generation keys.
    const [existing] = await readExistingAccountThread(
      tx,
      target,
      operationId,
      purpose === 'brand-media',
      purpose === 'draft' ? context.sessionId : undefined,
    );
    if (!existing && !operationId) throw new DataAccessError('not_found');
    if (
      existing &&
      (existing.draft !== (purpose === 'draft') ||
        (purpose === 'draft' && !existing.owns_draft))
    )
      throw denied();
    const thread =
      existing ??
      (await createAssignedChatSession(
        scope,
        {
          workspaceId: target.workspaceId,
          employeeInstanceId: employee.id,
          employeeAssignmentId: employee.assignmentId,
          title:
            purpose === 'brand-media' ? '品牌自媒体' : dEntryNewSessionTitle,
        },
        {
          executionGeneration: '4.0',
          sessionId: operationId,
          accountPurpose: purpose === 'brand-media' ? purpose : undefined,
        },
        tx,
      ));
    if (authorizeDelegation && !purpose && !existing)
      await tx`insert into allrice_audit_events
        (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason)
        values (${target.organizationId},${target.workspaceId},${target.personId},
          'session.delegation.prepare',
          'chat_session',${thread.id},'recorded','pending_native_queue_receipt')`;
    if (!existing && !authorizeDelegation)
      await recordAccountThreadBirth(
        tx,
        thread.id,
        purpose === 'draft' ? context.sessionId : undefined,
      );
    signal.throwIfAborted();
    return {
      chosen: { ...selection, threadId: thread.id },
      identity: {
        ...target,
        threadId: thread.id,
        employeeRevision: employee.revision,
        employeeVersionId: employee.source.employeeVersionId,
      } satisfies DEntryIdentity,
    };
  });
}

export async function openDEntryAccountThread(
  ...args: Parameters<typeof prepareDEntryAccountThread>
) {
  return (await prepareDEntryAccountThread(...args)).chosen;
}

/** Addresses are intersected with the 4.0 business directory. An ID in this
 * projection carries no promise of future admission. */
export async function readDEntryAccountDirectory(
  context: RequestContext,
  selection: DEntrySelectionInput,
  vmId: string,
  signal: AbortSignal,
  options: {
    allowArchivedAnchor?: boolean;
    requireActiveAnchor?: true;
    retainThreadId?: string;
    activeDraftThreadId?: string;
    draftStartup?: true;
    transaction?: TransactionSql;
    cursor?: string;
    nativeSessionIds?: readonly string[];
    limit?: number;
  } = {},
) {
  const sql = options.transaction ?? getDatabase();
  const accountWorkspaceOnly =
    options.allowArchivedAnchor ||
    options.requireActiveAnchor ||
    options.draftStartup;
  if (
    accountWorkspaceOnly &&
    (Boolean(selection.threadId) === Boolean(options.draftStartup) ||
      context.actor.type !== 'user')
  )
    throw denied();
  if (options.allowArchivedAnchor) {
    // A document can still show its directory after archiving its current
    // thread. The anchor must still name the original private A1 root.
    const [origin] = await sql`select thread_id
      from allrice_d_entry_employee_sessions where vm_id=${vmId}
        and organization_id=${context.organizationId} and person_id=${context.actor.id}
        and workspace_id=${selection.workspaceId} and employee_instance_id=${selection.employeeInstanceId}
        and thread_id=${selection.threadId!} and parent_native_session_id is null`;
    if (!origin) throw new DataAccessError('not_found');
  }
  const { workspace, roots, nextCursor } =
    await readDEntryEmployeeDirectoryProjection(
      context,
      accountWorkspaceOnly
        ? {
            workspaceId: selection.workspaceId,
            employeeInstanceId: selection.employeeInstanceId,
          }
        : selection,
      signal,
      {
        accountVmId: vmId,
        accountWorkspaceOnly,
        anchorThreadId: selection.threadId ?? null,
        retainThreadId: options.retainThreadId,
        activeDraftThreadId: options.activeDraftThreadId,
        requireEmployeeAnchor: options.draftStartup,
        transaction: options.transaction,
        nativeSessionIds: options.nativeSessionIds,
        cursor: options.cursor,
        limit: options.limit,
      },
    );
  signal.throwIfAborted();
  // The selection page already joins current authorized roots to the exact
  // thread. Only the separate archived-anchor path needs its own origin read.
  if (
    options.requireActiveAnchor &&
    !roots.some(
      (root) =>
        root.threadId === selection.threadId &&
        root.employeeInstanceId === selection.employeeInstanceId,
    )
  )
    throw new DataAccessError('not_found');
  return {
    workspace: {
      ...workspace,
      sessions: workspace.sessions.map((session) => {
        if (session.visibility !== 'private' || session.archivedAt !== null)
          throw denied();
        return {
          ...session,
          visibility: 'private' as const,
          archivedAt: null,
        };
      }),
    },
    roots,
    ...(options.cursor !== undefined ||
    options.limit !== undefined ||
    (nextCursor !== undefined && nextCursor !== null)
      ? { nextCursor: nextCursor ?? null }
      : {}),
  };
}
