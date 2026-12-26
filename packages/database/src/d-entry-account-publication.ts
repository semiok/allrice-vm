import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  BrandMediaWorkspaceBootstrapInputSchema,
  BrandMediaWorkspaceBootstrapResultSchema,
  DEntryAccountWorkbenchRootSchema,
  DEntryModelDisclosureSchema,
  DEntryPageHistoryPublicationSchema,
  hasDEntryPersonRelease,
  selectDEntryGeneration,
  type DEntryAccountDirectory,
  type StorageObject,
  type DeliveryFormat,
  UuidSchema,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import {
  assertDEntryBrandMediaCutoverAdmission,
  publishDEntryBrandMediaBootstrap,
} from './brand-media/server-wiring.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { activeDEntryA2Write } from './d-entry-a2-write-activity.ts';
import { DEntryA2WriteFrozenError } from './d-entry-a2-write-revocation.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import {
  assertDEntryAccountHostReader,
  createDEntryAccountReadBudget,
  type DEntryAccountReadBudget,
  DEntryAccountHostLeaseBusy,
  DEntryAccountReadDeadline,
  withDEntryAccountReadPublication,
} from './d-entry-account-host.ts';
import {
  hasDEntryDelegationLink,
  lockDEntryDelegationPublicationSources,
  dEntryDelegationTeamDigest,
  readDEntryDelegationTeamMembers,
} from './d-entry-delegation.ts';
import {
  DEntryAccountModelPolicyBusy,
  lockDEntryAccountModelSelection,
  readDEntryAccountModelPool,
  readDEntryAccountModelSelection,
} from './d-entry-account-model-selection.ts';
import { readDEntryReleasePolicy } from './d-entry-release-policy.ts';
import { readLockedDEntryNativeRootPin } from './d-entry-native-root.ts';
import {
  matchesSkillDispatchFence,
  SkillAuthorityError,
} from './d-entry-skill-fence.ts';
import {
  hashOpaqueToken,
  IdentityError,
  readAccountDisabledLogin,
} from './identity.ts';
import { isPlatformAdmin } from './platform-authority.ts';
import { readEmployeeMaterialsSciencePackAuthority } from './science-citation-gate.ts';
import { ScienceReviewBoardError } from './science-review-board-error.ts';
import { readDEntryTeamAccess } from './team-task-plugin.ts';
import { lockDEntryModelDisclosure } from './d-entry-team-history.ts';
import {
  requireDEntryDelegatedArtifacts,
  readDEntryReturnFileProofBatch,
} from './d-entry-file-lineage.ts';

export const accountPublicationHeader = 'x-allrice-account-publication';
export const accountInjectedRelayHeader = 'x-allrice-injected-account-relay';
export const accountPublicationPeerHeader =
  'x-allrice-account-publication-peer';
export const accountPublicationKindHeader = 'x-allrice-account-kind';
export const accountPublicationStatusHeader =
  'x-allrice-account-publication-status';
export const accountPublicationClaimPrefix = 'allrice-account-claim-v1 ';
// Time to negotiate and obtain a fresh Guest claim, before any pin exists.
export const accountPublicationClaimMaxMs = 4_000;
export const accountPublicationPinMaxMs = 1_000;
export const accountNavigationClaimPrefix = 'allrice-navigation-claim-v1 ';
export const accountNavigationReceiptPrefix = 'allrice-navigation-receipt-v1 ';
export const accountNavigationReleasePrefix = 'allrice-navigation-release-v1 ';

const modelRouteSchema = z.object({
  connectionId: UuidSchema,
  provider: z.string().min(1),
  credentialRevision: z.int().positive().optional(),
  platformDefault: z.boolean().optional(),
  platformDefaultConfigured: z.boolean().optional(),
  defaultEffort: z.string().min(1).optional(),
  model: z.string().min(1),
  efforts: z.array(z.string()).min(1),
});

const sourceSchema = z.object({
  delegationWorkspaceId: UuidSchema.optional(),
  employeeInstanceId: UuidSchema,
  employeeVersionId: UuidSchema.optional(),
  employeeRevision: z.int().nonnegative().optional(),
  employeeArchived: z.literal(true).optional(),
  employeeRowVersions: z.tuple([z.string(), z.string()]).optional(),
  threadId: UuidSchema.optional(),
  threadArchivedAt: z.iso.datetime().nullable().optional(),
  nativeSessionId: z.string().min(1).optional(),
  nativeWorkspaceId: z.string().min(1).optional(),
  nativeRowVersion: z.string().optional(),
  directSubagentIds: z.array(z.string().min(1)).min(1).optional(),
  modelSelectionRevision: z.int().nonnegative().nullable().optional(),
  modelRoutes: z.array(modelRouteSchema).optional(),
  a2WriteOpen: z.literal(true).optional(),
  delegatedArtifactIds: z.array(UuidSchema).min(1).optional(),
  returnFileProofIds: z.array(UuidSchema).min(1).optional(),
  skillFence: z
    .string()
    .regex(/^sha256:[a-f0-9]{64}$/)
    .optional(),
});

export const DEntryAccountPublicationSchema = z.strictObject({
  organizationId: UuidSchema,
  personId: UuidSchema,
  workspaceId: UuidSchema,
  loginSessionId: UuidSchema,
  accountKind: z.enum(['employee', 'platform_admin']).optional(),
  portalExpiresAt: z.int().positive().optional(),
  owner: z
    .strictObject({
      accountId: UuidSchema,
      vmId: UuidSchema,
      instanceId: UuidSchema,
      leaseEpoch: z.int().nonnegative(),
      generation: UuidSchema,
      jobId: z.string().min(1),
    })
    .optional(),
  sources: z.array(sourceSchema),
  modelDisclosure: DEntryModelDisclosureSchema.optional(),
  delegation: z.enum(['status', 'team', 'team-with-grant']).optional(),
  delegationTeam: z
    .strictObject({
      leadNativeSessionId: z.string().min(1),
      firstTaskId: UuidSchema,
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
      targetThreadId: UuidSchema.optional(),
    })
    .optional(),
  navigation: BrandMediaWorkspaceBootstrapInputSchema.shape.navigation
    .extend({ accountId: UuidSchema, peer: UuidSchema })
    .optional(),
  renewedAccountId: UuidSchema.optional(),
  brandMedia: z
    .strictObject({
      root: DEntryAccountWorkbenchRootSchema,
      calendar: BrandMediaWorkspaceBootstrapInputSchema.shape.calendar,
      authenticatedAt: z.iso.datetime(),
      digest: z.string().regex(/^[a-f0-9]{64}$/u),
    })
    .optional(),
});

type BrandMediaPanelRead = (
  tx: TransactionSql,
  signal: AbortSignal,
) => Promise<{ body: string; assertCurrent?: () => void }>;

// This receipt stays within the Web request and is never parsed from a
// Worker header or native socket frame.
const DEntryAccountHttpPublicationSchema =
  DEntryAccountPublicationSchema.extend({
    selectionTarget: z
      .strictObject({ employeeInstanceId: UuidSchema, threadId: UuidSchema })
      .optional(),
    pageHistory: DEntryPageHistoryPublicationSchema.optional(),
    brandMediaPanel: z
      .strictObject({
        read: z.custom<BrandMediaPanelRead>(
          (read) => typeof read === 'function',
        ),
        error: z.custom<
          (cause: unknown) => Promise<{
            status: number;
            headers: Record<string, string>;
            body: string | null;
          }>
        >((map) => typeof map === 'function'),
      })
      .optional(),
    scienceCitation: z
      .strictObject({
        employeeInstanceId: UuidSchema,
        versionId: UuidSchema,
        receiptId: UuidSchema,
      })
      .optional(),
  });

export type DEntryAccountPublication = Readonly<
  z.infer<typeof DEntryAccountPublicationSchema>
>;
export type DEntryAccountHttpPublication = Readonly<
  z.infer<typeof DEntryAccountHttpPublicationSchema>
>;
export type DEntryAccountPublicationSource = Readonly<
  z.infer<typeof sourceSchema>
>;

export function accountDirectoryPublicationSources(
  directory: Pick<DEntryAccountDirectory, 'roots' | 'workspace'>,
): DEntryAccountPublicationSource[] {
  const roots = new Map(directory.roots.map((root) => [root.threadId, root]));
  const assignments = new Map(
    directory.workspace.employees.map((employee) => [
      employee.id,
      employee.instanceId,
    ]),
  );
  return [
    ...directory.workspace.employees.map((employee) => ({
      employeeInstanceId: employee.instanceId,
      employeeVersionId: employee.currentVersion.id,
    })),
    ...directory.roots.map((root) => ({
      employeeInstanceId: root.employeeInstanceId,
      threadId: root.threadId,
      nativeSessionId: root.nativeSessionId,
      nativeWorkspaceId: root.nativeWorkspaceId,
    })),
    ...directory.workspace.sessions
      .filter(({ id }) => !roots.has(id))
      .map((session) => {
        const employeeInstanceId =
          session.employeeInstanceId ??
          assignments.get(session.employeeAssignmentId);
        if (!employeeInstanceId) return deny();
        return { employeeInstanceId, threadId: session.id };
      }),
  ];
}

export function dEntryAccountPublicationDigest(body: string) {
  return createHash('sha256').update(body).digest('hex');
}

function deny(): never {
  throw new DataAccessError('authorization_denied');
}

export class DEntryAccountPublicationStale extends Error {
  constructor() {
    super('D_ENTRY_PUBLICATION_PICKER_CHANGED');
  }
}

/** The socket publisher can prove a transient authority read failed before
 * its enqueue callback. Keep connection and protocol errors out of this type. */
export class DEntryAccountPublicationUnavailable extends Error {
  constructor(
    readonly reason: 'host-busy' | 'pg-budget' | 'pg-contention',
    cause: unknown,
  ) {
    super('ENTRY_ACTION_UNAVAILABLE', { cause });
  }
}

export type DEntryAccountPublicationTiming = {
  pgAttempts?: number;
  pgCheckoutMs?: number;
  hostPinMs?: number;
  authorityMs?: number;
};

function transientReadFailure(error: unknown) {
  if (error instanceof DEntryAccountHostLeaseBusy) return 'host-busy';
  if (error instanceof DEntryAccountReadDeadline) return 'pg-budget';
  if (
    error instanceof Error &&
    'code' in error &&
    ['55P03', '40001', '40P01', '57014', '25P03', '25P04'].includes(
      String(error.code),
    )
  )
    return 'pg-contention';
}

/** Record the session-change source before the owner can read native data.
 * Row versions distinguish a source that was changed and then set back to
 * the same values while the owner was running. The owner still authorizes
 * its operation independently. */
export async function readDEntrySessionPublicationSource(
  scope: Pick<
    DEntryAccountPublication,
    'organizationId' | 'personId' | 'workspaceId'
  >,
  selection: { employeeInstanceId: string; threadId: string },
  vmId: string,
): Promise<DEntryAccountPublicationSource | undefined> {
  const sql = getDatabase();
  const [row] = await sql<
    {
      revision: number;
      version_id: string;
      employee_archived: boolean;
      thread_archived: Date | null;
      employee_row: string;
      assignment_row: string;
      native_session_id: string | null;
      native_workspace_id: string | null;
      native_row: string | null;
    }[]
  >`
    select i.revision,a.employee_version_id as version_id,
      i.archived_at is not null as employee_archived, s.archived_at as thread_archived,
      i.xmin::text as employee_row,a.xmin::text as assignment_row,
      n.native_session_id,n.native_workspace_id,n.xmin::text as native_row
    from allrice_chat_sessions s
    join allrice_employee_instances i on i.id=s.employee_instance_id and i.owner_id=s.owner_id
      and i.organization_id=s.organization_id and i.workspace_id=s.workspace_id
    join allrice_employee_assignments a on a.id=i.assignment_id and a.user_id=i.owner_id
      and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
    left join allrice_d_entry_employee_sessions n on n.thread_id=s.id and n.employee_instance_id=i.id
      and n.organization_id=s.organization_id and n.workspace_id=s.workspace_id and n.person_id=s.owner_id
      and n.vm_id=${vmId} and n.parent_native_session_id is null
    where s.id=${selection.threadId} and i.id=${selection.employeeInstanceId}
      and s.organization_id=${scope.organizationId} and s.workspace_id=${scope.workspaceId}
      and s.owner_id=${scope.personId} and s.visibility='private' and s.execution_generation='4.0'`;
  if (!row) return;
  return {
    ...selection,
    employeeRevision: row.revision,
    employeeVersionId: row.version_id,
    ...(row.employee_archived && { employeeArchived: true as const }),
    employeeRowVersions: [row.employee_row, row.assignment_row],
    threadArchivedAt: row.thread_archived?.toISOString() ?? null,
    ...(row.native_session_id &&
      row.native_workspace_id &&
      row.native_row && {
        nativeSessionId: row.native_session_id,
        nativeWorkspaceId: row.native_workspace_id,
        nativeRowVersion: row.native_row,
      }),
  };
}

function monotonicPortalDeadline(expiresAt?: number) {
  if (expiresAt === undefined)
    return { publishBefore: Infinity, confirmedExpiredAt: Infinity };
  const started = performance.now();
  const remaining = expiresAt - Date.now();
  const received = performance.now();
  if (remaining <= 0)
    return { publishBefore: -Infinity, confirmedExpiredAt: -Infinity };
  return {
    publishBefore: started + remaining,
    confirmedExpiredAt: received + remaining,
  };
}

async function requireLiveTenant(
  tx: TransactionSql,
  personId: string,
  excludedOrganization?: string,
) {
  const [allowed] = await tx`select 1 from allrice_memberships m
    join allrice_organizations o on o.id=m.organization_id and o.archived_at is null
    where m.user_id=${personId} and m.active
      and (${excludedOrganization ?? null}::uuid is null or o.id<>${excludedOrganization ?? null}::uuid)
      and (m.workspace_id is null or exists (
        select from allrice_workspaces w
        where w.id=m.workspace_id and w.organization_id=o.id and w.archived_at is null
      ))
    limit 1`;
  if (!allowed) throw new DEntryAccountAuthorityRevoked();
}

async function lockBrowser(
  tx: TransactionSql,
  scope: Pick<
    DEntryAccountPublication,
    'organizationId' | 'workspaceId' | 'personId' | 'loginSessionId'
  >,
  token: string | undefined,
  workspaceIds = [scope.workspaceId],
  requireWritableMembership = true,
) {
  const started = performance.now();
  const { organizationId, workspaceId, personId, loginSessionId } = scope;
  // Lock in the content-principal writer order. Each CTE depends on its
  // predecessor, including the stable tenant/workspace/user parents.
  const [authorized] = await tx<
    {
      remaining: number | null;
      workspace_live: boolean;
      person_live: boolean;
      workspace_member: boolean;
      all_workspaces: boolean;
    }[]
  >`
    with organization as materialized (
      select id from allrice_organizations where id=${organizationId} and archived_at is null and slug<>'allrice-platform' for share
    ), workspace as materialized (
      select w.id from organization o join allrice_workspaces w on w.organization_id=o.id
      where w.id=any(${workspaceIds}::uuid[]) and w.archived_at is null
      order by w.id for share of w
    ), person as materialized (
      -- Keep the workspace lock ahead of the login lock even when the
      -- bound workspace is gone and only the login can still be checked.
      select u.id from allrice_users u where u.id=${personId} and u.status='active'
        and (select count(*) from workspace)>=0 for share of u
    ), login as materialized (
      select authenticated.expires_at from person u left join lateral (
        select s.expires_at from allrice_sessions s
        where s.user_id=u.id and s.id=${loginSessionId}
          ${token === undefined ? tx`` : tx`and s.token_hash=${hashOpaqueToken(token)}`}
          and s.revoked_at is null and s.expires_at>clock_timestamp() for share of s
      ) authenticated on true
    ), member as materialized (
      select m.workspace_id from login cross join allrice_memberships m
      where m.organization_id=${organizationId} and m.user_id=${personId} and m.active
        and (${!requireWritableMembership} or m.role in ('admin','member'))
        and (m.workspace_id is null or m.workspace_id=any(${workspaceIds}::uuid[]))
      order by m.id ${workspaceIds.length === 1 ? tx`limit 1` : tx``} for share of m
    )
    select (select (1000 * extract(epoch from (login.expires_at - clock_timestamp())))::float8 from login) as remaining,
      exists(select from workspace where id=${workspaceId}) as workspace_live,
      exists(select from person) as person_live,
      exists(select from member m where m.workspace_id is null or m.workspace_id=${workspaceId}) as workspace_member,
      (select count(*) from workspace w where exists (
        select from member m where m.workspace_id is null or m.workspace_id=w.id
      ))=${workspaceIds.length} as all_workspaces`;
  const received = performance.now();
  if (!authorized) throw Error('D_ENTRY_ACCOUNT_LOGIN_DEADLINE_UNAVAILABLE');
  if (!authorized.person_live || authorized.remaining === null) {
    const disabled = await readAccountDisabledLogin(
      token === undefined ? { loginSessionId, personId } : { token, personId },
      tx,
    );
    if (disabled === loginSessionId)
      throw new IdentityError('account_disabled', loginSessionId);
  }
  if (!authorized.person_live) throw new DEntryAccountAuthorityRevoked();
  const { remaining, all_workspaces } = authorized;
  const bound = authorized.workspace_live && authorized.workspace_member;
  // A trusted account refusal takes precedence over a coincident expiry.
  if (!bound) await requireLiveTenant(tx, personId);
  if (remaining === null || remaining <= 0)
    return { publishBefore: -Infinity, confirmedExpiredAt: -Infinity };
  if (!bound) throw new DEntryAccountBrowserRevoked();
  if (!all_workspaces) throw new DEntryAccountPublicationSourceDenied();
  if (!Number.isFinite(remaining))
    throw Error('D_ENTRY_ACCOUNT_LOGIN_DEADLINE_UNAVAILABLE');
  // PG measured the remaining time between these two local observations.
  // Stop sending at the earliest possible expiry. Claim expiry only once
  // even the latest possible deadline has passed.
  return {
    publishBefore: started + remaining,
    confirmedExpiredAt: received + remaining,
  };
}

export { lockBrowser as lockDEntryAccountBrowser, monotonicPortalDeadline };

export class DEntryAccountBrowserRevoked extends DataAccessError {
  constructor() {
    super('authorization_denied');
  }
}

class DEntryAccountAuthorityRevoked extends DEntryAccountBrowserRevoked {}

export class DEntryAccountPublicationSourceDenied extends DataAccessError {
  constructor(
    code: 'authorization_denied' | 'not_found' = 'authorization_denied',
    readonly selection?: { employeeInstanceId: string; threadId?: string },
  ) {
    super(code);
  }
}

export async function lockDEntryAccountBrowserRelease(
  tx: TransactionSql,
  scope: Pick<
    DEntryAccountPublication,
    'organizationId' | 'personId' | 'accountKind'
  >,
  signal: AbortSignal,
) {
  if (scope.accountKind) {
    const admin = await isPlatformAdmin(
      { actor: { type: 'user', id: scope.personId } },
      tx,
    );
    if (admin !== (scope.accountKind === 'platform_admin'))
      throw new DEntryAccountAuthorityRevoked();
  }
  if (
    !hasDEntryPersonRelease(
      await readDEntryReleasePolicy(tx, true, signal),
      scope,
    )
  ) {
    await requireLiveTenant(tx, scope.personId, scope.organizationId);
    throw new DEntryAccountBrowserRevoked();
  }
}

/** Classify a refusal for an already-bound document or peer. This read
 * never returns publication authority or permits the failed write. */
export async function explainDEntryAccountBrowserDenial(
  identity: Pick<
    DEntryAccountPublication,
    | 'organizationId'
    | 'workspaceId'
    | 'personId'
    | 'loginSessionId'
    | 'accountKind'
    | 'portalExpiresAt'
  >,
  token: string,
  signal: AbortSignal,
  sql = getDatabase(),
): Promise<never> {
  const portalExpired = () =>
    identity.portalExpiresAt !== undefined &&
    Date.now() >= identity.portalExpiresAt;
  const login = await withDEntryAccountReadPublication(
    sql,
    signal,
    async (tx, publication) => {
      const login = await lockBrowser(tx, identity, token);
      if (performance.now() >= login.confirmedExpiredAt || portalExpired())
        throw new DataAccessError('authentication_required');
      await lockDEntryAccountBrowserRelease(tx, identity, publication.signal);
      return login;
    },
  ).catch((error: unknown) => {
    if (
      error instanceof DEntryAccountAuthorityRevoked ||
      (error instanceof IdentityError && error.code === 'account_disabled')
    )
      throw error;
    if (portalExpired()) throw new DataAccessError('authentication_required');
    throw error;
  });
  if (performance.now() >= login.confirmedExpiredAt || portalExpired())
    throw new DataAccessError('authentication_required');
  throw Error('D_ENTRY_ACCOUNT_BROWSER_DENIAL_UNCONFIRMED');
}

/** Check active A2 write-revocation freezes for locked employee instances.
 * Call in a fresh statement after acquiring parent FOR SHARE locks so any
 * concurrent revoker that committed a freeze without modifying parent rows is
 * observed before bytes leave Worker or Web. */
export async function hasDEntryAccountSourcesA2Freeze(
  tx: TransactionSql | ReturnType<typeof getDatabase>,
  scope: { organizationId: string; workspaceId: string; personId: string },
  employeeInstanceIds: readonly string[],
): Promise<boolean> {
  if (!employeeInstanceIds.length) return false;
  const ids = [...new Set(employeeInstanceIds)].sort();
  const [frozen] = await tx`
    select 1 from allrice_employee_instances i
    join allrice_employee_assignments a on a.id=i.assignment_id
    where i.id=any(${ids}::uuid[])
      and i.organization_id=${scope.organizationId}
      and i.workspace_id=${scope.workspaceId}
      and i.owner_id=${scope.personId}
      and exists (
        select 1 from allrice_d_entry_a2_revocation_freezes f
        where f.organization_id=i.organization_id and (
          (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
          or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
          or (f.scope_kind='member' and f.subject_id=i.owner_id
            and (f.workspace_id is null or f.workspace_id=i.workspace_id))
        ) and (f.retry_until>clock_timestamp() or exists (
          select 1 from allrice_d_entry_a2_write_operations w
          where w.organization_id=f.organization_id and ${activeDEntryA2Write(tx, 'w')}
            and w.registration_seq<=f.cutoff and (
              (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
              or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
              or (f.scope_kind='member' and w.person_id=f.subject_id
                and (f.workspace_id is null or w.workspace_id=f.workspace_id))
            )
        ))
      )
    limit 1`;
  return Boolean(frozen);
}

/** Verify an active (unarchived) root thread and optional A2 write-open state
 * in one O(1) query without repeating full identity resolution. */
export async function assertDEntryAccountActiveRootOpen(
  root: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    employeeInstanceId: string;
    threadId: string;
  },
  checkA2Freeze: boolean,
  sql: TransactionSql | ReturnType<typeof getDatabase> = getDatabase(),
): Promise<void> {
  const [row] = await sql<{ active: boolean; frozen: boolean }[]>`
    select
      exists (
        select 1 from allrice_chat_sessions s
        where s.id=${root.threadId}
          and s.organization_id=${root.organizationId}
          and s.workspace_id=${root.workspaceId}
          and s.owner_id=${root.personId}
          and s.employee_instance_id=${root.employeeInstanceId}
          and s.archived_at is null
          and s.visibility='private'
          and s.execution_generation='4.0'
      ) as active,
      (${checkA2Freeze} and exists (
        select 1 from allrice_employee_instances i
        join allrice_employee_assignments a on a.id=i.assignment_id
        where i.id=${root.employeeInstanceId}
          and i.organization_id=${root.organizationId}
          and i.workspace_id=${root.workspaceId}
          and i.owner_id=${root.personId}
          and exists (
            select 1 from allrice_d_entry_a2_revocation_freezes f
            where f.organization_id=i.organization_id and (
              (f.scope_kind='instance' and f.workspace_id=i.workspace_id and f.subject_id=i.id)
              or (f.scope_kind='assignment' and f.workspace_id=i.workspace_id and f.subject_id=a.employee_id)
              or (f.scope_kind='member' and f.subject_id=i.owner_id
                and (f.workspace_id is null or f.workspace_id=i.workspace_id))
            ) and (f.retry_until>clock_timestamp() or exists (
              select 1 from allrice_d_entry_a2_write_operations w
              where w.organization_id=f.organization_id and ${activeDEntryA2Write(sql, 'w')}
                and w.registration_seq<=f.cutoff and (
                  (f.scope_kind='instance' and w.workspace_id=f.workspace_id and w.employee_instance_id=f.subject_id)
                  or (f.scope_kind='assignment' and w.workspace_id=f.workspace_id and w.employee_id=f.subject_id)
                  or (f.scope_kind='member' and w.person_id=f.subject_id
                    and (f.workspace_id is null or w.workspace_id=f.workspace_id))
                )
            ))
          )
      )) as frozen`;
  if (!row?.active) return deny();
  if (row.frozen) throw new DEntryA2WriteFrozenError();
}

/** Single-transaction canonical FOR SHARE NOWAIT authorization for account
 * workspace file preview (root + optional same-workspace colleague).
 * Follows the exact publishDEntryAccountOutput lock order:
 *   Host (caller) -> org/workspace/user/session/membership -> release policy
 *   -> sorted employeeIds (assignments/instances/employees/deployments NOWAIT)
 *   -> chat_session -> fresh-snapshot A2 freeze check. */
export async function authorizeDEntryAccountPreviewTransaction(
  tx: TransactionSql,
  input: {
    organizationId: string;
    workspaceId: string;
    personId: string;
    loginSessionId: string;
    rootEmployeeInstanceId: string;
    rootThreadId: string;
    rootNativeSessionId: string;
    employeeIds: readonly string[];
    delegatedArtifact?: {
      vmId: string;
      referenceId: string;
      format: DeliveryFormat;
    };
  },
  signal: AbortSignal,
): Promise<{
  sources: DEntryAccountPublicationSource[];
  object?: StorageObject;
}> {
  const {
    organizationId,
    workspaceId,
    personId,
    loginSessionId,
    rootEmployeeInstanceId,
    rootThreadId,
    rootNativeSessionId,
  } = input;
  const ids = [...new Set(input.employeeIds)].sort();
  if (!ids.length || !ids.includes(rootEmployeeInstanceId)) return deny();

  const [principal] = await tx<{ ok: boolean }[]>`
    with organization as materialized (
      select id from allrice_organizations where id=${organizationId} and archived_at is null and slug<>'allrice-platform' for share
    ), workspace as materialized (
      select w.id from organization o join allrice_workspaces w on w.organization_id=o.id
      where w.id=${workspaceId} and w.archived_at is null for share of w
    ), person as materialized (
      select u.id from allrice_users u where u.id=${personId} and u.status='active'
        and exists(select from workspace) for share of u
    ), login as materialized (
      select s.id from person u join allrice_sessions s on s.user_id=u.id
      where s.id=${loginSessionId} and s.revoked_at is null
        and s.expires_at>clock_timestamp() for share of s
    ), member as materialized (
      select m.id from login cross join allrice_memberships m
      where m.organization_id=${organizationId} and m.user_id=${personId} and m.active
        and m.role in ('admin','member')
        and (m.workspace_id is null or m.workspace_id=${workspaceId})
      order by m.id limit 1 for share of m
    )
    select exists(select from member) as ok`;
  signal.throwIfAborted();
  if (!principal?.ok) return deny();

  const policy = await readDEntryReleasePolicy(tx, true, signal);
  signal.throwIfAborted();
  if (!hasDEntryPersonRelease(policy, { organizationId, personId }))
    return deny();

  const employees = await tx<
    { id: string; revision: number; version_id: string }[]
  >`
    with assigned as materialized (
      select a.id,a.employee_version_id
      from allrice_employee_assignments a
      where a.organization_id=${organizationId} and a.workspace_id=${workspaceId}
        and a.user_id=${personId} and a.active
        and a.id in (select i.assignment_id from allrice_employee_instances i
          where i.id=any(${ids}::uuid[]) and i.organization_id=a.organization_id
            and i.workspace_id=a.workspace_id and i.owner_id=a.user_id)
      order by a.id for share of a nowait
    ), locked as materialized (
      select i.id,i.assignment_id,i.revision
      from allrice_employee_instances i
      where i.assignment_id=any(array(select id from assigned))
        and i.id=any(${ids}::uuid[]) and i.organization_id=${organizationId}
        and i.workspace_id=${workspaceId} and i.owner_id=${personId}
        and i.archived_at is null
      order by i.id for share of i
    )
    select i.id,i.revision,a.employee_version_id as version_id
    from locked i join assigned a on a.id=i.assignment_id`;
  signal.throwIfAborted();
  if (employees.length !== ids.length) return deny();
  const byId = new Map(employees.map((row) => [row.id, row]));
  for (const id of ids) {
    const row = byId.get(id);
    if (
      !row ||
      selectDEntryGeneration(policy, {
        organizationId,
        workspaceId,
        personId,
        employeeInstanceId: id,
        employeeRevision: row.revision,
        employeeVersionId: row.version_id,
        threadId: null,
      }) !== '4.0'
    )
      return deny();
  }

  const [admitted] = await tx<{ eligible: boolean; thread_ok: boolean }[]>`
    with catalog as materialized (
      select e.id,e.organization_id,e.workspace_id,e.status
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      join allrice_employees e on e.id=a.employee_id
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      where i.id=any(${ids}::uuid[])
      order by e.id for share of e nowait
    ), deployments as materialized (
      select d.active from catalog e join allrice_platform_employee_tenant_assignments d
        on d.tenant_employee_id=e.id and d.organization_id=e.organization_id
        and d.workspace_id=e.workspace_id
      order by d.id for share of d nowait
    ), admission as materialized (
      select (select bool_and(status='active') from catalog) is true
        and (select coalesce(bool_and(active),true) from deployments) as eligible
    ), thread as materialized (
      select s.id from allrice_chat_sessions s
      where (select eligible from admission)
        and s.id=${rootThreadId} and s.organization_id=${organizationId}
        and s.workspace_id=${workspaceId} and s.owner_id=${personId}
        and s.employee_instance_id=${rootEmployeeInstanceId}
        and s.archived_at is null and s.visibility='private'
        and s.execution_generation='4.0'
      for share of s
    )
    select admission.eligible, exists(select from thread) as thread_ok
    from admission`;
  signal.throwIfAborted();
  if (!admitted?.eligible || !admitted.thread_ok) return deny();

  if (
    await hasDEntryAccountSourcesA2Freeze(
      tx,
      { organizationId, workspaceId, personId },
      ids,
    )
  )
    throw new DEntryA2WriteFrozenError();

  const rootEmployee = byId.get(rootEmployeeInstanceId)!;
  const delegated = input.delegatedArtifact;
  if (delegated && ids.length !== 1) return deny();
  const [artifact] = delegated
    ? await requireDEntryDelegatedArtifacts(
        tx,
        {
          organizationId,
          workspaceId,
          personId,
          vmId: delegated.vmId,
          employeeInstanceId: rootEmployeeInstanceId,
          threadId: rootThreadId,
          nativeSessionId: rootNativeSessionId,
        },
        [delegated.referenceId],
        { loginSessionId, lock: true, signal },
      )
    : [];
  if (delegated && artifact?.reference.format !== delegated.format)
    return deny();
  const sources: DEntryAccountPublicationSource[] = [
    {
      employeeInstanceId: rootEmployeeInstanceId,
      employeeVersionId: rootEmployee.version_id,
      employeeRevision: rootEmployee.revision,
      threadId: rootThreadId,
      nativeSessionId: rootNativeSessionId,
      a2WriteOpen: true,
      ...(artifact && { delegatedArtifactIds: [artifact.reference.id] }),
    },
  ];
  for (const id of ids) {
    if (id === rootEmployeeInstanceId) continue;
    const colleague = byId.get(id)!;
    sources.push({
      employeeInstanceId: id,
      employeeVersionId: colleague.version_id,
      employeeRevision: colleague.revision,
      a2WriteOpen: true,
    });
  }
  return { sources, ...(artifact && { object: artifact.object }) };
}

type AccountPublicationSourceScope = Pick<
  DEntryAccountPublication,
  'organizationId' | 'workspaceId' | 'personId' | 'owner'
> & { sources: readonly DEntryAccountPublicationSource[] };

export async function lockDEntryAccountPublicationSources(
  tx: TransactionSql,
  scope: AccountPublicationSourceScope,
  pageHistory = false,
) {
  const { organizationId, workspaceId, personId, sources, owner } = scope;
  if (!sources.length) return;
  const ids = [
    ...new Set(
      sources.map((source) => source.employeeInstanceId.toLowerCase()),
    ),
  ].sort();
  const employees = await tx<
    {
      id: string;
      revision: number;
      version_id: string;
      archived: boolean;
      employee_row: string;
      assignment_row: string;
    }[]
  >`
    with assigned as materialized (
      select a.id,a.employee_version_id,a.xmin::text as assignment_row
      from allrice_employee_assignments a
      where a.organization_id=${organizationId} and a.workspace_id=${workspaceId}
        and a.user_id=${personId} and a.active
        and a.id in (select i.assignment_id from allrice_employee_instances i
          where i.id=any(${ids}::uuid[]) and i.organization_id=a.organization_id
            and i.workspace_id=a.workspace_id and i.owner_id=a.user_id)
      order by a.id for share of a nowait
    ), locked as materialized (
      select i.id,i.assignment_id,i.revision,i.archived_at,i.xmin::text as employee_row
      from allrice_employee_instances i
      where i.assignment_id=any(array(select id from assigned))
        and i.id=any(${ids}::uuid[]) and i.organization_id=${organizationId}
        and i.workspace_id=${workspaceId} and i.owner_id=${personId}
      order by i.id for share of i
    )
    select i.id,i.revision,a.employee_version_id as version_id,
      i.archived_at is not null as archived,i.employee_row,a.assignment_row
    from locked i join assigned a on a.id=i.assignment_id`;
  const current = new Map(employees.map((employee) => [employee.id, employee]));
  for (const source of sources) {
    const employee = current.get(source.employeeInstanceId.toLowerCase());
    if (!employee || (employee.archived && !source.employeeArchived))
      throw new DEntryAccountPublicationSourceDenied('authorization_denied', {
        employeeInstanceId: source.employeeInstanceId,
      });
    if (
      employee.archived !== Boolean(source.employeeArchived) ||
      (source.employeeRowVersions !== undefined &&
        (source.employeeRowVersions[0] !== employee.employee_row ||
          source.employeeRowVersions[1] !== employee.assignment_row)) ||
      (source.employeeVersionId !== undefined &&
        source.employeeVersionId !== employee.version_id) ||
      (source.employeeRevision !== undefined &&
        source.employeeRevision !== employee.revision)
    )
      return deny();
  }
  const threads = sources.filter((source) => source.threadId !== undefined);
  if (
    sources.some(
      (source) =>
        source.directSubagentIds &&
        (!source.threadId || !source.nativeSessionId),
    )
  )
    return deny();
  const threadIds = [
    ...new Set(threads.map((source) => source.threadId!.toLowerCase())),
  ].sort();
  const roots = threads.filter(
    (source) => source.nativeSessionId !== undefined,
  );
  if (roots.length && !owner) return deny();
  const a2Ids = [
    ...new Set(
      sources
        .filter((source) => source.a2WriteOpen)
        .map((source) => source.employeeInstanceId),
    ),
  ].sort();
  // A2 still runs between the thread and native locks for write proofs.
  const batchedRoots = roots.length > 0 && a2Ids.length === 0;
  const nativeRows = batchedRoots
    ? readLockedNativeSources(
        tx,
        scope,
        owner!.vmId,
        roots,
        tx`and (select count(*) from bindings)=${threadIds.length}`,
      )
    : undefined;
  // A catalog writer may already hold the employee or deployment and be
  // about to update the assignment. Take these locks without waiting while
  // we hold the assignment. The publication budget retries a lock conflict
  // in a fresh transaction. A deployment-only write also orders with enqueue.
  const [locked] = await tx<
    {
      eligible: boolean;
      threads: {
        id: string;
        employee_instance_id: string | null;
        archived_at: string | null;
      }[];
      native: NativeSourceRow[] | null;
    }[]
  >`
    with catalog as materialized (
      select e.id,e.organization_id,e.workspace_id,e.status
      from allrice_employee_instances i
      join allrice_employee_assignments a on a.id=i.assignment_id
      join allrice_employees e on e.id=a.employee_id
        and e.organization_id=a.organization_id and e.workspace_id=a.workspace_id
      where i.id=any(${ids}::uuid[])
      order by e.id for share of e nowait
    ), deployments as materialized (
      select d.active from catalog e join allrice_platform_employee_tenant_assignments d
        on d.tenant_employee_id=e.id and d.organization_id=e.organization_id
        and d.workspace_id=e.workspace_id
      order by d.id for share of d nowait
    ), admission as materialized (
      select (select bool_and(status='active') from catalog) is true
        and (select coalesce(bool_and(active),true) from deployments) as eligible
    ), bindings as materialized (
      select s.id,
        ${pageHistory ? tx`coalesce(s.employee_instance_id,s.employee_assignment_id)` : tx`s.employee_instance_id`}
          as employee_instance_id,s.archived_at
      from allrice_chat_sessions s
      where (select eligible from admission)
        and s.id=any(${threadIds}::uuid[]) and s.organization_id=${organizationId}
        and s.workspace_id=${workspaceId} and s.owner_id=${personId}
        and (${pageHistory} or s.visibility='private') and s.execution_generation='4.0'
      order by s.id for share of s
    )
    ${nativeRows ? tx`, native as materialized (${nativeRows})` : tx``}
    select admission.eligible,
      coalesce((select jsonb_agg(to_jsonb(b)) from bindings b), '[]'::jsonb) as threads,
      ${
        nativeRows
          ? tx`coalesce((select jsonb_agg(to_jsonb(n)) from native n), '[]'::jsonb)`
          : tx`null`
      } as native
    from admission`;
  if (!locked?.eligible)
    throw new DEntryAccountPublicationSourceDenied(
      'authorization_denied',
      ids.length === 1 ? { employeeInstanceId: ids[0]! } : undefined,
    );
  const bindings = new Map(locked.threads.map((row) => [row.id, row]));
  for (const source of threads) {
    const binding = bindings.get(source.threadId!.toLowerCase());
    const archivedAt = binding?.archived_at
      ? new Date(binding.archived_at).toISOString()
      : null;
    if (
      binding?.employee_instance_id !==
        source.employeeInstanceId.toLowerCase() ||
      (archivedAt && !source.threadArchivedAt)
    )
      throw new DEntryAccountPublicationSourceDenied('authorization_denied', {
        employeeInstanceId: source.employeeInstanceId,
        threadId: source.threadId,
      });
    if (archivedAt !== (source.threadArchivedAt ?? null)) return deny();
  }
  if (
    a2Ids.length &&
    (await hasDEntryAccountSourcesA2Freeze(
      tx,
      { organizationId, workspaceId, personId },
      a2Ids,
    ))
  )
    return deny();
  if (roots.length)
    assertNativeSources(
      locked.native ??
        (await readLockedNativeSources(tx, scope, owner!.vmId, roots)),
      roots,
    );
  let issue:
    DEntryAccountModelPolicyBusy | DEntryAccountPublicationStale | undefined;
  for (const source of sources) {
    if (
      source.modelSelectionRevision === undefined &&
      !source.modelRoutes?.length
    )
      continue;
    const employee = {
      organizationId,
      workspaceId,
      personId,
      employeeInstanceId: source.employeeInstanceId,
    };
    // Draft catalog receipts bind the current employee version without a thread.
    const target =
      source.threadId && source.nativeSessionId
        ? { ...employee, threadId: source.threadId }
        : !source.threadId &&
            !source.nativeSessionId &&
            source.employeeVersionId
          ? { ...employee, employeeVersionId: source.employeeVersionId }
          : undefined;
    if (!target) return deny();
    if (source.modelSelectionRevision !== undefined) {
      // Serialize absence with the picker writer's first insert.
      await lockDEntryAccountModelSelection(tx, source);
      const selection = await readDEntryAccountModelSelection(target, tx, true);
      if ((selection?.revision ?? null) !== source.modelSelectionRevision)
        issue ??= new DEntryAccountPublicationStale();
    }
    if (!source.modelRoutes?.length) continue;
    // The actual model policies can change without editing the picker.
    const pool = await readDEntryAccountModelPool(
      target,
      tx,
      true,
      source.modelRoutes.some(
        ({ provider, credentialRevision }) =>
          provider === 'openai' && credentialRevision === undefined,
      ),
    ).catch((error: unknown) => {
      if (!(error instanceof DEntryAccountModelPolicyBusy)) throw error;
      issue = error;
      return undefined;
    });
    if (!pool) continue;
    for (const route of source.modelRoutes)
      if (
        !pool.some(
          (current) =>
            current.connectionId === route.connectionId &&
            current.provider === route.provider &&
            current.credentialRevision === route.credentialRevision &&
            (route.platformDefault === undefined ||
              current.platformDefault === route.platformDefault) &&
            (route.platformDefaultConfigured === undefined ||
              current.platformDefaultConfigured ===
                route.platformDefaultConfigured) &&
            (route.defaultEffort === undefined ||
              current.defaultEffort === route.defaultEffort) &&
            current.model === route.model &&
            route.efforts.every((effort) =>
              current.efforts.some((value) => value === effort),
            ),
        )
      )
        return deny();
  }
  return issue;
}

type NativeSourceRow = {
  thread_id: string;
  employee_instance_id: string;
  native_session_id: string;
  native_workspace_id: string;
  native_row: string;
  parent_native_session_id: string | null;
};

function readLockedNativeSources(
  tx: TransactionSql,
  { organizationId, workspaceId, personId }: AccountPublicationSourceScope,
  vmId: string,
  roots: DEntryAccountPublicationSource[],
  afterThreads = tx``,
) {
  const children = [
    ...new Set(roots.flatMap((root) => root.directSubagentIds ?? [])),
  ];
  return tx<
    NativeSourceRow[]
  >`select thread_id,employee_instance_id,native_session_id,native_workspace_id,
      xmin::text as native_row,parent_native_session_id
    from allrice_d_entry_employee_sessions
    where thread_id=any(${roots.map((root) => root.threadId!)}::uuid[]) and vm_id=${vmId}
      and organization_id=${organizationId} and person_id=${personId} and workspace_id=${workspaceId}
      and (parent_native_session_id is null or native_session_id=any(${children}::text[]))
      ${afterThreads}
    order by thread_id,parent_native_session_id nulls first,native_session_id for share`;
}

function assertNativeSources(
  native: NativeSourceRow[],
  roots: DEntryAccountPublicationSource[],
) {
  const byThread = new Map(
    native
      .filter(
        ({ parent_native_session_id }) => parent_native_session_id === null,
      )
      .map((row) => [row.thread_id, row]),
  );
  const byId = new Map(native.map((row) => [row.native_session_id, row]));
  if (
    roots.some((root) => {
      const threadId = root.threadId!.toLowerCase();
      const employeeInstanceId = root.employeeInstanceId.toLowerCase();
      const row = byThread.get(threadId);
      return (
        row?.native_session_id !== root.nativeSessionId ||
        row?.employee_instance_id !== employeeInstanceId ||
        (root.nativeRowVersion !== undefined &&
          row?.native_row !== root.nativeRowVersion) ||
        (root.nativeWorkspaceId !== undefined &&
          row?.native_workspace_id !== root.nativeWorkspaceId) ||
        root.directSubagentIds?.some((id) => {
          const child = byId.get(id);
          return (
            child?.parent_native_session_id !== root.nativeSessionId ||
            child?.thread_id !== threadId ||
            child?.employee_instance_id !== employeeInstanceId ||
            child?.native_workspace_id !== row.native_workspace_id
          );
        })
      );
    })
  )
    return deny();
}

/** The callback enqueues bytes synchronously. Waiting for a socket or a
 * downstream caller belongs outside this transaction. */
export async function publishDEntryAccountOutput(
  input: DEntryAccountHttpPublication,
  token: string,
  signal: AbortSignal,
  enqueue: (
    modelVisibility?: readonly boolean[],
    brandMediaBody?: string,
  ) => void,
  sql = getDatabase(),
  budget?: DEntryAccountReadBudget,
  streamTerminal?: true,
  timing?: DEntryAccountPublicationTiming,
) {
  const scope = DEntryAccountHttpPublicationSchema.parse(input);
  const portal = monotonicPortalDeadline(scope.portalExpiresAt);
  const portalExpired = () =>
    scope.portalExpiresAt !== undefined && Date.now() >= scope.portalExpiresAt;
  const { organizationId, workspaceId, personId, owner, brandMedia } = scope;
  const { delegation, delegationTeam, sources } = scope;
  const pageHistory = scope.pageHistory;
  const citation = scope.scienceCitation;
  const brandMediaPanel = scope.brandMediaPanel;
  if (
    brandMediaPanel &&
    (owner ||
      sources.length ||
      brandMedia ||
      citation ||
      pageHistory ||
      scope.modelDisclosure ||
      scope.navigation ||
      scope.renewedAccountId ||
      delegation ||
      delegationTeam ||
      streamTerminal)
  )
    return deny();
  if (
    pageHistory &&
    (owner ||
      citation ||
      delegation ||
      brandMedia ||
      sources.length !== 1 ||
      pageHistory.identity.organizationId !== organizationId ||
      pageHistory.identity.personId !== personId ||
      pageHistory.identity.workspaceId !== workspaceId ||
      pageHistory.identity.threadId !== sources[0]?.threadId ||
      pageHistory.identity.employeeInstanceId !==
        sources[0]?.employeeInstanceId ||
      !isDeepStrictEqual(scope.modelDisclosure, pageHistory.modelDisclosure))
  )
    return deny();
  if (
    citation &&
    (owner ||
      sources.length ||
      delegation ||
      delegationTeam ||
      brandMedia ||
      scope.navigation ||
      scope.renewedAccountId ||
      streamTerminal)
  )
    return deny();
  if (
    streamTerminal &&
    (!owner ||
      sources.length ||
      delegation ||
      delegationTeam ||
      brandMedia ||
      scope.navigation ||
      scope.renewedAccountId)
  )
    return deny();
  if (delegation && (!owner || !sources.length)) return deny();
  if (delegation && sources.some((source) => source.directSubagentIds))
    return deny();
  if (
    delegationTeam &&
    (!owner || (delegation !== 'team' && delegation !== 'team-with-grant'))
  )
    return deny();
  if (
    !delegation &&
    sources.some((source) => source.delegationWorkspaceId !== undefined)
  )
    return deny();
  const teamDelegation =
    delegation === 'team' || delegation === 'team-with-grant';
  if (teamDelegation) {
    const selected = sources[0];
    if (
      !selected ||
      !selected.threadId ||
      !selected.nativeSessionId ||
      selected.delegationWorkspaceId !== undefined
    )
      return deny();
    if (
      delegation === 'team-with-grant' &&
      delegationTeam &&
      selected.nativeSessionId !== delegationTeam.leadNativeSessionId
    )
      return deny();
    if (
      delegation === 'team-with-grant' &&
      !delegationTeam &&
      sources.some((source) => source.delegationWorkspaceId !== undefined)
    )
      return deny();
    if (
      delegationTeam?.targetThreadId &&
      (delegationTeam.targetThreadId === selected.threadId ||
        sources.length !== (delegation === 'team' ? 2 : 1))
    )
      return deny();
  }
  let confirmedLoginExpiry = Infinity;
  let confirmedDenial: DataAccessError | undefined;
  const isDenial = (error: unknown): error is DataAccessError =>
    error instanceof DataAccessError &&
    (error.code === 'authorization_denied' || error.code === 'not_found');
  async function authorize(tx: TransactionSql, active: AbortSignal) {
    try {
      if (owner) {
        const pinStarted = performance.now();
        await assertDEntryAccountHostReader(
          tx,
          {
            organizationId,
            personId,
            vmId: owner.vmId,
            instanceId: owner.instanceId,
            generation: owner.generation,
            leaseEpoch: owner.leaseEpoch,
          },
          owner.jobId,
          active,
        )
          .catch((error: unknown) => {
            // The reader already proved this exact VM and job before reporting
            // transient lease contention. A source-free terminal can still
            // reach its browser after the login and release checks below.
            if (
              !streamTerminal ||
              !(error instanceof DEntryAccountHostLeaseBusy)
            )
              throw error;
          })
          .finally(() => {
            if (timing)
              timing.hostPinMs =
                (timing.hostPinMs ?? 0) + performance.now() - pinStarted;
          });
      } else if (pageHistory) {
        const [vm] = await tx`select vm_id from person_virtual_machines
          where organization_id=${organizationId} and person_id=${personId}
            and vm_id=${pageHistory.vmId} and instance_id=${pageHistory.instanceId}
            and lease_epoch=${pageHistory.leaseEpoch} and phase='running'
            and lease_owner is null for share nowait`;
        if (!vm) return deny();
      } else if (!citation) {
        await assertDEntryCutoverAdmission(tx, 'account', active);
      }
      let targets = sources;
      let teamEvidence:
        | Pick<
            Awaited<ReturnType<typeof readDEntryDelegationTeamMembers>>,
            'legacyEpochs' | 'hasPreProof'
          >
        | undefined;
      if (teamDelegation && owner) {
        const selected = sources[0]!;
        let leadNativeSessionId = delegationTeam?.leadNativeSessionId;
        if (delegation === 'team') {
          const delegatedSources = sources
            .slice(1)
            .filter((source) => source.delegationWorkspaceId !== undefined);
          const leadSource = leadNativeSessionId
            ? delegatedSources.find(
                (source) =>
                  source.nativeSessionId === leadNativeSessionId &&
                  source.threadId !== selected.threadId,
              )
            : delegatedSources.length === 1
              ? delegatedSources[0]
              : undefined;
          if (
            !leadSource ||
            !leadSource.threadId ||
            !leadSource.nativeSessionId ||
            leadSource.threadId === selected.threadId ||
            leadSource.nativeSessionId === selected.nativeSessionId
          )
            throw new DEntryAccountPublicationSourceDenied();
          leadNativeSessionId ??= leadSource.nativeSessionId;
          if (
            !(await hasDEntryDelegationLink(
              tx,
              { vmId: owner.vmId, organizationId, personId, workspaceId },
              selected,
              leadNativeSessionId,
            ))
          )
            throw new DEntryAccountPublicationSourceDenied();
        }
        if (delegationTeam) {
          const { firstTaskId, digest, targetThreadId } = delegationTeam;
          const teamLeadId = delegationTeam.leadNativeSessionId;
          const isTaskRoot = ({
            threadId,
            nativeSessionId,
          }: Pick<
            DEntryAccountPublicationSource,
            'threadId' | 'nativeSessionId'
          >) =>
            threadId !== selected.threadId && nativeSessionId !== teamLeadId;
          const included = sources
            .filter(
              (source) =>
                source.delegationWorkspaceId !== undefined &&
                isTaskRoot(source),
            )
            .map((source) => {
              if (
                !source.threadId ||
                !source.nativeSessionId ||
                !source.delegationWorkspaceId
              )
                return deny();
              return {
                workspaceId: source.delegationWorkspaceId,
                employeeInstanceId: source.employeeInstanceId,
                threadId: source.threadId,
                nativeSessionId: source.nativeSessionId,
              };
            });
          if (targetThreadId && included.length)
            throw new DEntryAccountPublicationSourceDenied();
          // Rebuild the lead's evidence at the edge, including for an
          // already expanded roster. The later grant pin checks what it used.
          const team =
            !included.length || delegation === 'team-with-grant'
              ? await readDEntryDelegationTeamMembers(
                  tx,
                  { vmId: owner.vmId, organizationId, personId },
                  teamLeadId,
                  {
                    firstTaskId,
                    ...(targetThreadId && { targetThreadId }),
                    ...(delegation === 'team-with-grant' && {
                      legacyLead: {
                        employeeInstanceId: selected.employeeInstanceId,
                        workspaceId,
                      },
                    }),
                  },
                  () => active.throwIfAborted(),
                )
              : undefined;
          teamEvidence = team;
          const tasks = team?.tasks.filter(isTaskRoot);
          if (
            (targetThreadId && !tasks?.length) ||
            (tasks && dEntryDelegationTeamDigest(tasks) !== digest) ||
            (included.length && dEntryDelegationTeamDigest(included) !== digest)
          )
            throw new DEntryAccountPublicationSourceDenied();
          if (!included.length && tasks) {
            const uniqueTasks = new Map(
              tasks.map((task) => [task.threadId, task]),
            );
            const a2WriteOpen = sources.some(
              (source) => source.a2WriteOpen === true,
            );
            targets = [
              ...sources,
              ...[...uniqueTasks.values()].map(
                ({
                  workspaceId,
                  employeeInstanceId,
                  threadId,
                  nativeSessionId,
                }) => ({
                  delegationWorkspaceId: workspaceId,
                  employeeInstanceId,
                  threadId,
                  nativeSessionId,
                  ...(a2WriteOpen && { a2WriteOpen: true as const }),
                }),
              ),
            ];
          }
        }
      }
      const workspaceIds = [
        ...new Set([
          workspaceId,
          ...targets.map(
            (source) => source.delegationWorkspaceId ?? workspaceId,
          ),
        ]),
      ].sort();
      // DOI rechecks publish an existing Board read. They do not admit a
      // native account carrier or require write eligibility.
      const login = await lockBrowser(
        tx,
        scope,
        token,
        workspaceIds,
        !citation,
      );
      confirmedLoginExpiry = Math.min(
        confirmedLoginExpiry,
        login.confirmedExpiredAt,
      );
      if (citation) {
        const pack = await readEmployeeMaterialsSciencePackAuthority(
          {
            organizationId,
            workspaceId,
            ownerId: personId,
            employeeInstanceId: citation.employeeInstanceId,
          },
          tx,
          true,
          active,
        );
        if (!pack.enabled) {
          if (pack.reason === 'pack_not_enabled')
            throw new ScienceReviewBoardError('pack_not_enabled');
          if (pack.reason === 'authority_unavailable')
            throw Error('SCIENCE_PACK_PUBLICATION_AUTHORITY_UNAVAILABLE');
          throw new DEntryAccountPublicationSourceDenied();
        }
      }
      await lockDEntryAccountBrowserRelease(tx, scope, active);
      if (
        portalExpired() ||
        performance.now() >=
          Math.min(portal.confirmedExpiredAt, confirmedLoginExpiry)
      )
        throw new DataAccessError('authentication_required');
      if (brandMediaPanel) {
        return {
          publishBefore: login.publishBefore,
          issue: undefined,
          delegatedExpiresAt: Infinity,
          checkModelDisclosure: undefined,
          brandMediaResponse: await brandMediaPanel.read(tx, active),
        };
      }
      if (citation) {
        // Catalog NOWAIT locks serialize assignment and deployment changes
        // without waiting on a writer while the pack and instance are pinned.
        await lockDEntryAccountPublicationSources(tx, {
          ...scope,
          sources: [{ employeeInstanceId: citation.employeeInstanceId }],
        }).catch((error: unknown) => {
          if (isDenial(error)) throw new DEntryAccountPublicationSourceDenied();
          throw error;
        });
        // Keep the immutable receipt and live session/object pinned while
        // the HTTP server synchronously hands off the authorized bytes.
        const [receipt] = await tx<
          { thread_id: string; candidate_digest: string }[]
        >`
          select thread_id, candidate_digest from allrice_science_delivery_receipts
          where id=${citation.receiptId} and deliverable_version_id=${citation.versionId}
            and organization_id=${organizationId} and workspace_id=${workspaceId}
            and owner_id=${personId} for share`;
        if (!receipt)
          throw new DEntryAccountPublicationSourceDenied('not_found');
        const [source] = await tx`
          select v.id from allrice_deliverable_versions v
          join allrice_chat_sessions c on c.id=v.session_id and c.organization_id=v.organization_id
            and c.workspace_id=v.workspace_id and c.owner_id=v.owner_id
          join allrice_storage_objects o on o.id=v.object_id and o.organization_id=v.organization_id
            and o.workspace_id=v.workspace_id and o.owner_id=v.owner_id
          where v.id=${citation.versionId} and v.organization_id=${organizationId}
            and v.workspace_id=${workspaceId} and v.owner_id=${personId}
            and c.id=${receipt.thread_id} and c.execution_generation='4.0'
            and c.archived_at is null
            and coalesce(c.employee_instance_id,c.employee_assignment_id)=${citation.employeeInstanceId}
            and o.checksum=${receipt.candidate_digest} and o.state='ready' and o.deleted_at is null
            and (o.retention_until is null or o.retention_until>clock_timestamp())
          for share of c,o,v`;
        if (!source)
          throw new DEntryAccountPublicationSourceDenied('not_found');
      }
      const checkFreeze =
        delegation === 'status' ||
        Boolean(delegationTeam?.targetThreadId) ||
        targets.some((source) => source.a2WriteOpen === true);
      const pins =
        delegation && owner
          ? lockDEntryDelegationPublicationSources(
              tx,
              { organizationId, workspaceId, personId, vmId: owner.vmId },
              targets,
              workspaceIds,
              checkFreeze,
            )
          : lockDEntryAccountPublicationSources(
              tx,
              scope,
              pageHistory !== undefined,
            );
      const issue = await pins.catch((error: unknown) => {
        if (error instanceof DEntryAccountPublicationSourceDenied) throw error;
        if (isDenial(error)) throw new DEntryAccountPublicationSourceDenied();
        throw error;
      });
      const delegated = sources.filter(
        ({ delegatedArtifactIds }) => delegatedArtifactIds,
      );
      let delegatedExpiresAt = Infinity;
      if (delegated.length) {
        const [recipient] = delegated;
        if (
          delegated.length !== 1 ||
          !owner ||
          !recipient?.threadId ||
          !recipient.nativeSessionId ||
          (recipient.delegationWorkspaceId ?? workspaceId) !== workspaceId ||
          (delegation && delegation !== 'status')
        )
          return deny();
        const artifacts = await requireDEntryDelegatedArtifacts(
          tx,
          {
            organizationId,
            workspaceId,
            personId,
            vmId: owner.vmId,
            employeeInstanceId: recipient.employeeInstanceId,
            threadId: recipient.threadId,
            nativeSessionId: recipient.nativeSessionId,
          },
          recipient.delegatedArtifactIds!,
          { loginSessionId: scope.loginSessionId, lock: true, signal: active },
        );
        for (const { deadline } of artifacts)
          delegatedExpiresAt = Math.min(delegatedExpiresAt, deadline);
      }
      const fileProofRequests = sources.flatMap((source) => {
        if (!source.returnFileProofIds) return [];
        if (
          !owner ||
          !source.threadId ||
          !source.nativeSessionId ||
          delegation !== 'status'
        )
          return deny();
        return [
          {
            root: {
              organizationId,
              personId,
              vmId: owner.vmId,
              workspaceId: source.delegationWorkspaceId ?? workspaceId,
              employeeInstanceId: source.employeeInstanceId,
              threadId: source.threadId,
              nativeSessionId: source.nativeSessionId,
              parentNativeSessionId: null,
            },
            ids: [...new Set(source.returnFileProofIds)],
          },
        ];
      });
      if (fileProofRequests.length) {
        const proofs = await readDEntryReturnFileProofBatch(
          tx,
          fileProofRequests,
          true,
        );
        const now = Date.now();
        for (const { root, ids } of fileProofRequests)
          for (const id of ids) {
            const deadline =
              proofs.get(root.nativeSessionId)?.get(id)?.deadline ?? -Infinity;
            if (now >= deadline) return deny();
            delegatedExpiresAt = Math.min(delegatedExpiresAt, deadline);
          }
      }
      for (const source of sources) {
        if (!source.skillFence) continue;
        if (!owner || !source.threadId || delegation)
          throw new DEntryAccountPublicationSourceDenied();
        const matches = await matchesSkillDispatchFence(
          {
            organizationId,
            workspaceId,
            personId,
            employeeInstanceId: source.employeeInstanceId,
            threadId: source.threadId,
          },
          source.skillFence,
          active,
          tx,
        ).catch((error: unknown) => {
          if (error instanceof SkillAuthorityError || isDenial(error))
            throw new DEntryAccountPublicationSourceDenied();
          throw error;
        });
        if (!matches) throw new DEntryAccountPublicationSourceDenied();
      }
      if (delegation === 'team-with-grant') {
        const selected = sources[0]!;
        const access = await readDEntryTeamAccess(
          tx,
          {
            organizationId,
            personId,
            workspaceId,
            vmId: owner!.vmId,
            nativeSessionId: selected.nativeSessionId!,
            employeeInstanceId: selected.employeeInstanceId,
          },
          true,
        );
        if (
          (!access.available && !access.history) ||
          (teamEvidence?.hasPreProof && !access.legacy) ||
          [...(teamEvidence?.legacyEpochs ?? [])].some(
            (epoch) => epoch !== access.legacy,
          )
        )
          throw new DEntryAccountPublicationSourceDenied();
      }
      let checkModelDisclosure: (() => boolean[]) | undefined;
      if (pageHistory) {
        const pin = await readLockedDEntryNativeRootPin(
          tx,
          pageHistory.identity,
        );
        if (
          !pin ||
          pin.vmId !== pageHistory.vmId ||
          pin.rootNativeSessionId !== pageHistory.rootNativeSessionId ||
          pin.rootOriginDigest !== pageHistory.rootOriginDigest ||
          pin.rootBindingRef !== pageHistory.rootBindingRef
        )
          return deny();
        if (pageHistory.modelDisclosure) {
          if (
            pageHistory.modelDisclosure.sourceNativeSessionId !==
            pageHistory.nativeSessionId
          )
            return deny();
          const [host] = await tx<{ generation: string }[]>`
            select generation from allrice_d_entry_account_hosts
            where organization_id=${organizationId} and person_id=${personId}
              and vm_id=${pageHistory.vmId} and instance_id=${pageHistory.instanceId}
              and lease_epoch=${pageHistory.leaseEpoch} and phase='running'
              and job_id is not null for share nowait`;
          if (!host) return deny();
          checkModelDisclosure = await lockDEntryModelDisclosure(
            tx,
            {
              organizationId,
              personId,
              vmId: pageHistory.vmId,
              instanceId: pageHistory.instanceId,
              leaseEpoch: pageHistory.leaseEpoch,
              generation: host.generation,
            },
            scope.loginSessionId,
            {
              employeeInstanceId: pageHistory.identity.employeeInstanceId,
              workspaceId,
              threadId: pageHistory.identity.threadId,
              nativeSessionId: pageHistory.rootNativeSessionId,
            },
            pageHistory.modelDisclosure,
            active,
            login.publishBefore,
          );
        }
      } else if (scope.modelDisclosure) {
        const { sourceNativeSessionId } = scope.modelDisclosure;
        const source = targets.find(
          ({ nativeSessionId, directSubagentIds }) =>
            nativeSessionId === sourceNativeSessionId ||
            directSubagentIds?.includes(sourceNativeSessionId),
        );
        if (!owner || !source?.threadId || !source.nativeSessionId)
          throw new DEntryAccountPublicationSourceDenied();
        checkModelDisclosure = await lockDEntryModelDisclosure(
          tx,
          {
            organizationId,
            personId,
            vmId: owner.vmId,
            instanceId: owner.instanceId,
            leaseEpoch: owner.leaseEpoch,
            generation: owner.generation,
          },
          scope.loginSessionId,
          {
            employeeInstanceId: source.employeeInstanceId,
            workspaceId: source.delegationWorkspaceId ?? workspaceId,
            threadId: source.threadId,
            nativeSessionId: source.nativeSessionId,
          },
          scope.modelDisclosure,
          active,
          login.publishBefore,
        );
      }
      return {
        publishBefore: login.publishBefore,
        issue,
        delegatedExpiresAt,
        ...(checkModelDisclosure && { checkModelDisclosure }),
      };
    } catch (error) {
      if (isDenial(error)) confirmedDenial = error;
      throw error;
    }
  }

  function write({
    publishBefore,
    issue,
    delegatedExpiresAt,
    checkModelDisclosure,
    brandMediaResponse,
  }: Awaited<ReturnType<typeof authorize>>) {
    signal.throwIfAborted();
    if (confirmedDenial) throw confirmedDenial;
    const now = performance.now();
    if (now >= Math.min(portal.confirmedExpiredAt, confirmedLoginExpiry))
      throw new DataAccessError('authentication_required');
    if (now >= Math.min(portal.publishBefore, publishBefore))
      throw Error('D_ENTRY_ACCOUNT_LOGIN_WINDOW_UNCERTAIN');
    if (issue) throw issue;
    if (delegatedExpiresAt !== undefined && Date.now() >= delegatedExpiresAt)
      return deny();
    if (portalExpired()) throw new DataAccessError('authentication_required');
    brandMediaResponse?.assertCurrent?.();
    enqueue(checkModelDisclosure?.(), brandMediaResponse?.body);
  }

  try {
    if (brandMedia) {
      const { root, calendar, authenticatedAt, digest } = brandMedia;
      if (
        !owner ||
        root.vmId !== owner.vmId ||
        root.organizationId !== organizationId ||
        root.workspaceId !== workspaceId ||
        root.personId !== personId
      )
        return deny();
      let authority: Awaited<ReturnType<typeof authorize>> = {
        publishBefore: -Infinity,
        issue: undefined,
        delegatedExpiresAt: Infinity,
      };
      await publishDEntryBrandMediaBootstrap(
        {
          organizationId,
          workspaceId,
          sessionId: scope.loginSessionId,
          requestId: randomUUID(),
          authenticatedAt,
          actor: { type: 'user', id: personId },
          memberships: [],
        },
        root,
        calendar,
        signal,
        async (tx) => {
          await assertDEntryBrandMediaCutoverAdmission(tx);
          authority = await authorize(tx, signal);
        },
        (view, assertFresh) => {
          const body = JSON.stringify(
            BrandMediaWorkspaceBootstrapResultSchema.parse(view),
          );
          if (dEntryAccountPublicationDigest(body) !== digest) return deny();
          assertFresh();
          write(authority);
          return undefined;
        },
        sql,
      );
      return;
    }

    await withDEntryAccountReadPublication(
      sql,
      signal,
      async (tx, publication) => {
        const started = performance.now();
        const authority = await authorize(tx, publication.signal).finally(
          () => {
            if (timing)
              timing.authorityMs =
                (timing.authorityMs ?? 0) + performance.now() - started;
          },
        );
        publication.publish(() => write(authority));
      },
      {
        budget,
        checkedOut:
          timing &&
          ((ms) => {
            timing.pgCheckoutMs = (timing.pgCheckoutMs ?? 0) + ms;
            timing.pgAttempts = (timing.pgAttempts ?? 0) + 1;
          }),
      },
    );
  } catch (error) {
    // A disconnect can reject BEGIN before its callback returns. Use the
    // facts already established for this frame to decide its close reason.
    if (confirmedDenial instanceof DEntryAccountAuthorityRevoked)
      throw confirmedDenial;
    if (
      error instanceof DEntryAccountAuthorityRevoked ||
      (error instanceof IdentityError && error.code === 'account_disabled')
    )
      throw error;
    if (
      portalExpired() ||
      performance.now() >=
        Math.min(portal.confirmedExpiredAt, confirmedLoginExpiry)
    )
      throw new DataAccessError('authentication_required');
    if (confirmedDenial) throw confirmedDenial;
    throw error;
  }
}

/** Both the PG reads and a physical-lease retry spend the same frame budget. */
export async function publishDEntryAccountSocketOutput(
  publish: typeof publishDEntryAccountOutput,
  input: DEntryAccountPublication,
  token: string,
  signal: AbortSignal,
  enqueue: (modelVisibility?: readonly boolean[]) => void,
  streamTerminal?: true,
  options?: {
    timing?: DEntryAccountPublicationTiming;
    pinned?: true;
    isolate?: true;
  },
) {
  using budget = createDEntryAccountReadBudget(signal);
  for (;;) {
    let sent = false;
    try {
      budget.remaining();
      return await publish(
        input,
        token,
        budget.signal,
        (modelVisibility) => {
          sent = true;
          enqueue(modelVisibility);
        },
        undefined,
        budget,
        streamTerminal,
        options?.timing,
      );
    } catch (error) {
      if (sent || signal.aborted) throw error;
      if (
        options?.pinned ||
        !(error instanceof DEntryAccountHostLeaseBusy) ||
        !budget.canStart()
      ) {
        const reason = options?.isolate && transientReadFailure(error);
        if (reason)
          throw new DEntryAccountPublicationUnavailable(reason, error);
        throw error;
      }
      await delay(100, undefined, { signal: budget.signal, ref: false }).catch(
        (cause: unknown) => {
          signal.throwIfAborted();
          if (budget.signal.aborted) {
            if (options?.isolate)
              throw new DEntryAccountPublicationUnavailable('host-busy', error);
            throw error;
          }
          throw cause;
        },
      );
    }
  }
}

type HttpPublication = { scope?: DEntryAccountHttpPublication };
const webScopeKey = Symbol.for('allrice.account-http-publication');
const processScope = globalThis as typeof globalThis & {
  [webScopeKey]?: AsyncLocalStorage<HttpPublication>;
};
// Next's route bundle and the custom HTTP server share the same Node request.
const webScope = (processScope[webScopeKey] ??=
  new AsyncLocalStorage<HttpPublication>());
export function hasDEntryAccountHttpPublication() {
  return webScope.getStore() !== undefined;
}

export function withDEntryAccountHttpPublication<T>(
  run: (current: () => DEntryAccountHttpPublication | undefined) => T,
): T {
  const custody: HttpPublication = {};
  return webScope.run(custody, () => run(() => custody.scope));
}

export function bindDEntryAccountHttpPublication(
  scope: DEntryAccountHttpPublication,
) {
  const custody = webScope.getStore();
  if (!custody && (scope.scienceCitation || scope.brandMediaPanel))
    return deny();
  if (custody) custody.scope = DEntryAccountHttpPublicationSchema.parse(scope);
}
