import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type postgres from 'postgres';
import { z } from 'zod';
import {
  DEntryRolloutPolicySchema,
  hasDEntryPersonRelease,
  UuidSchema,
  type DEntryRolloutPolicy,
  type RequestContext,
} from '@allrice/contracts';
import {
  PersonVmError,
  type PersonVmDiskPreparationTarget,
} from '@allrice/person-vm';
import { readContentPrincipal } from './content-maintenance.ts';
import { createDedicatedDatabase, getDatabase } from './core/client.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { DataAccessError } from './data.ts';
import {
  EmployeeInstanceError,
  getEmployeeInstance,
  readEmployeeVersionPublication,
} from './employees/employee-instances.ts';
import { assertNativeWebRolloutCapacity } from './employees/native-web-capacity.ts';
import {
  isPlatformAdmin,
  requireCurrentPlatformAdmin,
} from './platform-authority.ts';

// The existing platform release store is shared by Web and Worker.
// Default policy admits all authorized organization members directly to 4.0/4.2
// without per-person allowlist registration.
export const dEntryReleasePolicyKey = 'd_entry_rollout_policy';
const defaultReleasePolicy = {
  revision: 'unpublished',
  defaultGeneration: '4.0' as const,
  selections: [],
};

async function readStoredReleasePolicy(
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql,
  lock = false,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  // A missing settings row cannot serialize with the first publication.
  if (lock)
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${dEntryReleasePolicyKey},0))`;
  signal?.throwIfAborted();
  const [row] = await sql<
    { value: string }[]
  >`select value::text as value from allrice_settings
    where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}
    ${lock ? sql`for share` : sql``}`;
  return row?.value ?? JSON.stringify(defaultReleasePolicy);
}

function parsePublishedPolicy(value: string) {
  try {
    const parsed = DEntryRolloutPolicySchema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data;
  } catch {
    return undefined;
  }
}

function recoveryRevision(value: string) {
  return `repair:${createHash('sha256').update(value).digest('hex')}`;
}

export async function isDEntryEligibleOrganization(
  organizationId: string,
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
): Promise<boolean> {
  const [row] = await sql<{ eligible: boolean }[]>`
    select exists (
      select 1 from allrice_organizations
      where id=${organizationId} and archived_at is null and slug<>'allrice-platform'
    ) as eligible`;
  return row?.eligible === true;
}

export async function hasDEntryEligibleRelease(
  policy: DEntryRolloutPolicy,
  target: { organizationId: string; personId: string },
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
): Promise<boolean> {
  if (!hasDEntryPersonRelease(policy, target)) return false;
  return isDEntryEligibleOrganization(target.organizationId, sql);
}

type DEntryOrganizationReleaseRow = { value: string | null; eligible: boolean };

/** The policy read can be composed with resource authorization in one snapshot. */
export function dEntryOrganizationReleaseQuery(
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql,
  organizationId: string,
  lock: boolean,
) {
  return sql<DEntryOrganizationReleaseRow[]>`
    with policy as materialized (
      select value::text as value from allrice_settings
      where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}
      ${lock ? sql`for share` : sql``}
    )
    select
      (select value from policy limit 1) as value,
      exists (
        select 1 from allrice_organizations
        where id=${organizationId} and archived_at is null and slug<>'allrice-platform'
      ) as eligible`;
}

export function resolveDEntryOrganizationRelease(
  row: DEntryOrganizationReleaseRow | undefined,
  target: { organizationId: string; personId: string },
) {
  const policy = parsePublishedPolicy(
    row?.value ?? JSON.stringify(defaultReleasePolicy),
  );
  if (!policy) throw new Error('D entry published policy is unavailable');
  return {
    policy,
    released: row?.eligible === true && hasDEntryPersonRelease(policy, target),
  };
}

export async function readDEntryOrganizationRelease(
  target: { organizationId: string; personId: string },
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
  lock = false,
  signal?: AbortSignal,
): Promise<{ policy: DEntryRolloutPolicy; released: boolean }> {
  signal?.throwIfAborted();
  // A missing settings row cannot serialize with the first publication.
  if (lock)
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${dEntryReleasePolicyKey},0))`;
  signal?.throwIfAborted();
  const [row] = await dEntryOrganizationReleaseQuery(
    sql,
    target.organizationId,
    lock,
  );
  return resolveDEntryOrganizationRelease(row, target);
}

/** Internal host read; callers establish current session/employee authority.
 * Missing configuration uses the default 4.0/4.2 policy. Invalid stored
 * configuration fails closed rather than silently changing a thread. */
export async function readDEntryReleasePolicy(
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql = getDatabase(),
  lock = false,
  signal?: AbortSignal,
) {
  const policy = parsePublishedPolicy(
    await readStoredReleasePolicy(sql, lock, signal),
  );
  if (!policy) throw new Error('D entry published policy is unavailable');
  return policy;
}

export async function assertLegacyBrowserWriter(
  context: Pick<RequestContext, 'actor' | 'organizationId'>,
  tx?: postgres.TransactionSql,
  lock = !!tx,
) {
  if (context.actor.type !== 'user')
    throw new DataAccessError('authentication_required');
  if (
    hasDEntryPersonRelease(await readDEntryReleasePolicy(tx, lock), {
      organizationId: context.organizationId,
      personId: context.actor.id,
    })
  )
    throw new DataAccessError('authorization_denied');
}

/** BrandMedia is an employee surface even on hosts with unified login. */
export async function assertLegacyBrandMediaWriter(
  context: Pick<RequestContext, 'actor' | 'organizationId'>,
  tx?: postgres.TransactionSql,
  lock = !!tx,
) {
  if (await isPlatformAdmin(context, tx))
    throw new DataAccessError('authorization_denied');
  await assertLegacyBrowserWriter(context, tx, lock);
}

export async function getDEntryReleasePolicy(context: RequestContext) {
  const db = getDatabase();
  await requireCurrentPlatformAdmin(context, db, false);
  const stored = await readStoredReleasePolicy(db);
  const policy = parsePublishedPolicy(stored);
  await requireCurrentPlatformAdmin(context, db, false);
  // The repair revision is only accepted by the full platform replacement.
  return (
    policy ?? { ...defaultReleasePolicy, revision: recoveryRevision(stored) }
  );
}

/** Published by the same platform-admin authority as native_question_mode.
 * Default generation is 4.0/4.2; explicit 3.x policies still use per-person selections. */
export async function updateDEntryReleasePolicy(
  context: RequestContext,
  input: unknown,
  options: { compareRevision?: true } = {},
) {
  const parsed = DEntryRolloutPolicySchema.parse(input);
  const policy = { ...parsed, revision: randomUUID() };
  await getDatabase().begin(async (tx) => {
    const actor = await requireCurrentPlatformAdmin(context, tx);
    await tx`select pg_advisory_xact_lock(hashtextextended(${dEntryReleasePolicyKey},0))`;
    await requireCurrentPlatformAdmin(context, tx, false);
    const stored = await readStoredReleasePolicy(tx);
    const current = parsePublishedPolicy(stored);
    if (options.compareRevision) {
      if ((current?.revision ?? recoveryRevision(stored)) !== parsed.revision)
        throw new DEntryPersonRolloutConflict();
    }
    // An unreadable policy has no trusted previous release set to carry forward.
    const settingId = await writeReleasePolicy(
      tx,
      actor,
      current ?? {
        revision: 'unreadable',
        defaultGeneration: '3.x',
        selections: [],
      },
      policy,
    );
    await tx`insert into allrice_audit_events
      (organization_id,workspace_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${context.organizationId},${context.workspaceId},${actor},'d_entry_release.update',
        'setting',${settingId},'recorded','platform_admin',${context.requestId},
        ${tx.json({ revision: policy.revision })})`;
  });
  return policy;
}

async function writeReleasePolicy(
  tx: postgres.TransactionSql,
  actor: string,
  previous: DEntryRolloutPolicy,
  policy: DEntryRolloutPolicy,
) {
  await assertNativeWebRolloutCapacity(tx, previous, policy);
  const [setting] = await tx<{ id: string }[]>`
    insert into allrice_settings(scope_type,key,value,updated_by)
    values('system',${dEntryReleasePolicyKey},${tx.json(policy)},${actor})
    on conflict(scope_type,scope_id,key) do update
    set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()
    returning id`;
  if (!setting) throw new Error('Rollout publication missing receipt');
  return setting.id;
}

const identifier = UuidSchema.transform((id) => id.toLowerCase());
const rolloutTarget = z.strictObject({
  organizationId: identifier,
  personId: identifier,
});
const rolloutChange = rolloutTarget.extend({
  enabled: z.boolean(),
  expectedRevision: DEntryRolloutPolicySchema.shape.revision,
});

export class DEntryPersonRolloutConflict extends Error {}

async function requireRolloutMember(
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql,
  target: z.infer<typeof rolloutTarget>,
  lock = false,
) {
  if (lock)
    await sql`select id from allrice_organizations where id=${target.organizationId} for share`;
  const [member] = await sql`
    select m.id from allrice_memberships m
    join allrice_organizations o on o.id=m.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
    join allrice_users u on u.id=m.user_id and u.status='active'
    where m.organization_id=${target.organizationId} and m.user_id=${target.personId} and m.active
      and (m.workspace_id is null or exists (
        select 1 from allrice_workspaces w
        where w.id=m.workspace_id and w.organization_id=m.organization_id and w.archived_at is null
        ${lock ? sql`for share` : sql``}
      ))
    order by m.id limit 1
    ${lock ? sql`for share of o,u,m` : sql``}`;
  if (!member) throw new DataAccessError('not_found');
}

export async function getDEntryPersonRollout(
  context: RequestContext,
  input: { organizationId: string; personId: string },
) {
  const target = rolloutTarget.parse(input);
  const db = getDatabase();
  await requireCurrentPlatformAdmin(context, db, false);
  await requireRolloutMember(db, target);
  const policy = await readDEntryReleasePolicy(db);
  await requireRolloutMember(db, target);
  await requireCurrentPlatformAdmin(context, db, false);
  return {
    ...target,
    enabled: hasDEntryPersonRelease(policy, target),
    revision: policy.revision,
  };
}

/** Same setting and advisory lock as the existing platform publication. */
export async function updateDEntryPersonRollout(
  context: RequestContext,
  input: unknown,
) {
  const { organizationId, personId, enabled, expectedRevision } =
    rolloutChange.parse(input);
  const target = { organizationId, personId };
  return getDatabase().begin(async (tx) => {
    const actor = await requireCurrentPlatformAdmin(context, tx);
    // Native admission locks the subject before reading the rollout policy.
    // Take the subject lock here before the exclusive policy lock as well.
    if (enabled) await requireRolloutMember(tx, target, true);
    await tx`select pg_advisory_xact_lock(hashtextextended(${dEntryReleasePolicyKey},0))`;
    await requireCurrentPlatformAdmin(context, tx, false);
    const current = await readDEntryReleasePolicy(tx);
    if (current.revision !== expectedRevision)
      throw new DEntryPersonRolloutConflict();
    const wasEnabled = hasDEntryPersonRelease(current, target);
    // When defaultGeneration is 4.0, everyone is admitted by default; removing
    // an individual allowlist entry cannot disable a person without account/membership revocation.
    if (current.defaultGeneration === '4.0' && !enabled)
      throw new DataAccessError('authorization_denied');
    // A platform administrator may withdraw a stale selection after offboarding.
    if (!enabled && !wasEnabled) await requireRolloutMember(tx, target);
    let revision = current.revision;
    if (current.defaultGeneration !== '4.0' && enabled !== wasEnabled) {
      revision = randomUUID();
      await writeReleasePolicy(tx, actor, current, {
        ...current,
        revision,
        selections: enabled
          ? [...current.selections, target]
          : current.selections.filter(
              (s) =>
                s.organizationId !== organizationId || s.personId !== personId,
            ),
      });
    }
    const [receipt] = await tx<{ id: string; occurred_at: Date }[]>`
      insert into allrice_audit_events
        (organization_id,actor_id,action,resource_type,resource_id,decision,reason,request_id,metadata)
      values(${organizationId},${actor},'d_entry_release.person.update','user',${personId},
        'recorded','platform_admin',${context.requestId},
        ${tx.json({ previousRevision: current.revision, revision, previousEnabled: wasEnabled, enabled })})
      returning id, occurred_at`;
    if (!receipt) throw new Error('Rollout publication missing audit');
    return {
      ...target,
      enabled,
      revision,
      audit: { id: receipt.id, occurredAt: receipt.occurred_at.toISOString() },
    };
  });
}

/** Background reads stay off the request pool. The single owned connection
 * can be ended without letting the driver's native transaction scope try to
 * send a rollback on the socket that just disconnected. */
async function readDedicatedEntryFacts<T>(
  mode: 'read only' | 'isolation level repeatable read read only',
  signal: AbortSignal,
  read: (sql: postgres.Sql, active: AbortSignal) => Promise<T>,
  connectionLost = 'DISK_PREPARATION_CONNECTION_CLOSED',
): Promise<T> {
  const lost = new AbortController();
  const active = AbortSignal.any([
    signal,
    lost.signal,
    AbortSignal.timeout(8_000),
  ]);
  active.throwIfAborted();
  // postgres 3.4.9 can reject its internal type discovery outside the caller
  // when the owned connection is ended mid-startup. These reads use scalar
  // parameters and infer all built-in result types without that extra query.
  const options = getDatabase().options;
  let confirmSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolve) => {
    confirmSocketClosed = resolve;
  });
  let closing: Promise<void> | undefined;
  const client = createDedicatedDatabase({
    options: {
      ...options,
      fetch_types: false,
      // This connection is bounded by the preparation signal and must not
      // rotate between its BEGIN and reservation.
      max_lifetime: 0,
      onclose(id) {
        confirmSocketClosed();
        if (!closing) lost.abort(Error(connectionLost));
        options.onclose?.(id);
      },
    },
  });
  const close = () =>
    (closing ??= Promise.resolve().then(async () => {
      await client.end({ timeout: 0 });
      // The end timeout can initiate a half-close. Join the driver's actual
      // socket-close event before the scanner may finish or replace its feed.
      const deadline = new AbortController();
      try {
        await Promise.race([
          socketClosed,
          sleep(6_000, undefined, { signal: deadline.signal, ref: false }).then(
            () => {
              throw new PersonVmError('CLEANUP_INCOMPLETE');
            },
          ),
        ]);
      } finally {
        deadline.abort();
      }
    }));
  const abort = () => void close().catch(() => {});
  active.addEventListener('abort', abort, { once: true });
  let result: T;
  try {
    // Start on the only connection before reserving it. postgres.js 3.4.9
    // does not finish a cold reserve when type discovery is disabled.
    const begin =
      mode === 'read only'
        ? client`begin read only`
        : client`begin isolation level repeatable read read only`;
    // Enqueue the initial operation before an abort in this same turn can
    // end the otherwise unused pool and leave no socket event to join.
    await begin.execute();
    active.throwIfAborted();
    // A lost session may never continue this transaction on a new socket.
    const sql = new Proxy(await client.reserve(), {
      apply(target, receiver, args) {
        active.throwIfAborted();
        return Reflect.apply(target, receiver, args);
      },
    });
    await sql`set local transaction_timeout = '5s'`;
    active.throwIfAborted();
    result = await read(sql, active);
    await sql`commit`;
  } finally {
    active.removeEventListener('abort', abort);
    // If the query or commit failed, closing this read-only session is enough.
    // Never issue more SQL on a connection whose state cannot be verified.
    await close();
  }
  active.throwIfAborted();
  return result;
}

/** A live browser socket has already authenticated its exact login and
 * document. Re-read that scope with cutover and rollout in one bounded
 * read-only connection. This observation carries no execution grant. */
export async function assertDEntryAccountBrowserRelease(
  context: RequestContext,
  signal: AbortSignal,
) {
  if (
    context.actor.type !== 'user' ||
    !context.sessionId ||
    !context.workspaceId
  )
    throw new DataAccessError('authorization_denied');
  const actor = context.actor.id;
  await readDedicatedEntryFacts(
    'isolation level repeatable read read only',
    signal,
    async (sql) => {
      await assertDEntryCutoverAdmission(sql, 'account');
      if (
        !(
          await readDEntryOrganizationRelease(
            {
              organizationId: context.organizationId,
              personId: actor,
            },
            sql,
          )
        ).released
      )
        throw new DataAccessError('authorization_denied');
      const principal = await readContentPrincipal(context, sql);
      if (!principal) {
        const subject = await readContentPrincipal(
          {
            actor: context.actor,
            organizationId: context.organizationId,
            workspaceId: context.workspaceId,
          },
          sql,
        );
        if (subject?.writable)
          throw new DataAccessError('authentication_required');
      }
      if (!principal?.writable)
        throw new DataAccessError('authorization_denied');
    },
    'ACCOUNT_BROWSER_PRESENCE_CONNECTION_CLOSED',
  );
}

/** One committed roster per sweep. Pages are scheduling hints only. */
export async function readPersonVmDiskPreparationRoster(signal: AbortSignal) {
  const people = await readDedicatedEntryFacts(
    'read only',
    signal,
    async (sql) => {
      const policy = await readDEntryReleasePolicy(sql);
      if (policy.defaultGeneration === '4.0') {
        const rows = await sql<{ person_id: string }[]>`
          select distinct i.owner_id as person_id
          from allrice_employee_instances i
          join allrice_employee_assignments a
            on a.id=i.assignment_id
            and a.organization_id=i.organization_id
            and a.workspace_id=i.workspace_id
            and a.user_id=i.owner_id
            and a.active
          join allrice_organizations o
            on o.id=i.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
          join allrice_workspaces w
            on w.id=i.workspace_id and w.organization_id=o.id and w.archived_at is null
          join allrice_users u
            on u.id=i.owner_id and u.status='active'
          where i.archived_at is null
            and exists (
              select 1 from allrice_memberships m
              where m.organization_id=o.id and m.user_id=u.id
                and m.active and m.role in ('admin','member')
                and (m.workspace_id is null or m.workspace_id=w.id)
            )
            and not exists (
              select 1 from person_virtual_machines vm
              where vm.person_id=i.owner_id
                and (
                  not vm.disk_retained
                  or vm.native_created
                  or vm.instance_id is not null
                  or vm.phase in ('deleted','running')
                )
            )
          order by i.owner_id
          limit 1000`;
        return rows.map(({ person_id }) => person_id.toLowerCase());
      }
      return [
        ...new Set(policy.selections.map(({ personId }) => personId)),
      ].sort();
    },
  );
  return Object.freeze({
    page(offset: number, limit: number) {
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 100
      )
        throw new RangeError('Invalid disk preparation page');
      const personIds = people.slice(offset, offset + limit);
      const next = offset + personIds.length;
      return { personIds, nextOffset: next < people.length ? next : null };
    },
  });
}

/** Advisory preflight only. The provider owns physical lease arbitration. */
export async function readPersonVmDiskPreparationForegroundBusy(
  personId: string,
  signal: AbortSignal,
): Promise<boolean> {
  return readDedicatedEntryFacts('read only', signal, async (sql) => {
    const [row] = await sql<{ busy: boolean }[]>`
      select lease_owner is not null or instance_id is not null
        or holds <> '[]'::jsonb as busy
      from person_virtual_machines where person_id=${UuidSchema.parse(personId)}`;
    return row?.busy ?? false;
  });
}

/** Tenant and personal provenance must come from the exact version's creation
 * transaction. A missing platform mapping also describes old materializations. */
async function hasDiskPreparationVersionProvenance(
  sql: postgres.Sql,
  identity: Pick<
    PersonVmDiskPreparationTarget,
    | 'organizationId'
    | 'workspaceId'
    | 'employeeVersionId'
    | 'employeeInstanceId'
    | 'personId'
  >,
  employeeId: string,
) {
  const [proof] = await sql<{ verified: boolean }[]>`
    select exists (
      select 1 from allrice_employee_versions v
      join allrice_audit_events audit
        on audit.organization_id=v.organization_id and audit.workspace_id=v.workspace_id
      where v.organization_id=${identity.organizationId} and v.workspace_id=${identity.workspaceId}
        and v.employee_id=${employeeId} and v.id=${identity.employeeVersionId}
        and audit.decision='allowed' and audit.occurred_at=v.published_at
        and (
          (v.version=1 and audit.action='employee.create' and audit.resource_type='employee'
            and audit.resource_id=v.employee_id and audit.reason='admin_created_employee_definition')
          or
          (audit.action='employee.version.publish' and audit.resource_type='employee_version'
            and audit.resource_id=v.id
            and audit.reason in ('admin_published_immutable_candidate', 'admin_published_immutable_manifest')
            and audit.metadata->>'checksum'=v.config_checksum)
          or
          (v.version=1 and audit.action='employee.instance.create' and audit.resource_type='employee_instance'
            and audit.resource_id=${identity.employeeInstanceId} and audit.actor_id=${identity.personId}
            and audit.reason='d_entry_personal_employee_create'
            and exists (select 1 from allrice_employee_instances i
              where i.id=audit.resource_id and i.assignment_id=i.id and i.kind='custom'
                and i.organization_id=v.organization_id and i.workspace_id=v.workspace_id
                and i.owner_id=audit.actor_id and i.creation_version_id=v.id))
        )
    ) as verified`;
  return proof?.verified === true;
}

/** Rebuild current storage eligibility from committed data in one short read.
 * The returned facts authorize neither a logged-in principal nor VM startup. */
export async function readPersonVmDiskPreparationTarget(
  personId: string,
  signal: AbortSignal,
): Promise<PersonVmDiskPreparationTarget | null | 'version-source-unverified'> {
  const ownerId = UuidSchema.parse(personId).toLowerCase();
  signal.throwIfAborted();
  return readDedicatedEntryFacts(
    'isolation level repeatable read read only',
    signal,
    async (sql, active) => {
      const policy = await readDEntryReleasePolicy(sql);
      const [vm] = await sql<
        {
          organization_id: string;
          phase: string;
          disk_retained: boolean;
          native_created: boolean;
          instance_id: string | null;
        }[]
      >`
        select organization_id,phase,disk_retained,native_created,instance_id
        from person_virtual_machines where person_id=${ownerId}`;
      if (
        vm &&
        (!vm.disk_retained ||
          vm.native_created ||
          vm.instance_id !== null ||
          vm.phase === 'deleted' ||
          vm.phase === 'running')
      )
        return null;

      let organizations: string[];
      if (policy.defaultGeneration === '4.0') {
        const rows = await sql<{ organization_id: string }[]>`
          select distinct m.organization_id
          from allrice_memberships m
          join allrice_organizations o
            on o.id=m.organization_id and o.archived_at is null and o.slug<>'allrice-platform'
          join allrice_users u
            on u.id=m.user_id and u.status='active'
          where m.user_id=${ownerId} and m.active and m.role in ('admin','member')
            ${vm ? sql`and m.organization_id=${vm.organization_id}` : sql``}
            and (m.workspace_id is null or exists (
              select 1 from allrice_workspaces w
              where w.id=m.workspace_id and w.organization_id=m.organization_id and w.archived_at is null
            ))
          order by m.organization_id`;
        organizations = rows.map(({ organization_id }) =>
          organization_id.toLowerCase(),
        );
      } else {
        organizations = policy.selections
          .filter(
            (entry) =>
              entry.personId === ownerId &&
              (!vm || entry.organizationId === vm.organization_id),
          )
          .map(({ organizationId }) => organizationId);
      }
      if (!organizations.length) return null;

      // The rollout grants a person in an organization. Resolve their current
      // employee instances inside this snapshot to retain publication checks.
      const employees = await sql<
        {
          id: string;
          organization_id: string;
          workspace_id: string;
          employee_id: string;
          platform_version: boolean;
        }[]
      >`
          select i.id,i.organization_id,i.workspace_id,a.employee_id,
            exists (select 1 from allrice_platform_employee_tenant_assignments d
              where d.organization_id=i.organization_id and d.workspace_id=i.workspace_id
                and d.tenant_employee_id=a.employee_id
                and d.tenant_employee_version_id=a.employee_version_id) as platform_version
          from allrice_employee_instances i
          join allrice_employee_assignments a on a.id=i.assignment_id
            and a.organization_id=i.organization_id and a.workspace_id=i.workspace_id
            and a.user_id=i.owner_id and a.active
          where i.organization_id=any(string_to_array(${organizations.join(',')}, ',')::uuid[])
            and i.owner_id=${ownerId}
            and i.archived_at is null
          order by i.organization_id,i.id`;
      let eligible: PersonVmDiskPreparationTarget | null = null;
      let organizationConflict = false;
      for (const instance of employees) {
        active.throwIfAborted();
        // A read-only subject projection, deliberately without a session.
        const subject = {
          actor: { type: 'user' as const, id: ownerId },
          organizationId: instance.organization_id,
          workspaceId: instance.workspace_id,
        };
        if (!(await readContentPrincipal(subject, sql))?.writable) continue;
        try {
          const employee = await getEmployeeInstance(subject, instance.id, sql);
          active.throwIfAborted();
          const identity = {
            personId: ownerId,
            organizationId: instance.organization_id,
            workspaceId: employee.workspaceId,
            employeeInstanceId: employee.id,
            employeeRevision: employee.revision,
            employeeVersionId: employee.source.employeeVersionId,
          };
          const source = employee.source;
          if (
            source.kind === 'tenant_version' &&
            (instance.platform_version ||
              !(await hasDiskPreparationVersionProvenance(
                sql,
                identity,
                instance.employee_id,
              )))
          )
            return 'version-source-unverified';
          const platformRevisionId =
            source.kind === 'platform' ? source.templateRevisionId : null;
          if (platformRevisionId) {
            const publication = await readEmployeeVersionPublication(
              {
                organizationId: identity.organizationId,
                workspaceId: identity.workspaceId,
                employeeId: instance.employee_id,
                versionId: identity.employeeVersionId,
              },
              sql,
            );
            if (publication?.revision_id !== platformRevisionId) continue;
          }
          active.throwIfAborted();
          if (eligible) {
            organizationConflict ||=
              eligible.organizationId !== identity.organizationId;
            continue;
          }
          eligible = Object.freeze({
            ...identity,
            platformRevisionId,
            policyRevision: policy.revision,
          });
        } catch (error) {
          if (
            (error instanceof DataAccessError &&
              ['not_found', 'authorization_denied'].includes(error.code)) ||
            (error instanceof EmployeeInstanceError &&
              error.code === 'instance_archived')
          )
            continue;
          throw error;
        }
      }
      active.throwIfAborted();
      if (organizationConflict)
        throw new PersonVmError('ORGANIZATION_CONFLICT');
      return eligible;
    },
  );
}
