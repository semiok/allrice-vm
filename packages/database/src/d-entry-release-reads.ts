import type postgres from 'postgres';
import {
  DEntryRolloutPolicySchema,
  hasDEntryPersonRelease,
  type DEntryRolloutPolicy,
} from '@allrice/contracts';
import { getDatabase } from './core/client.ts';

// The existing platform release store is shared by Web and Worker.
// Default policy admits all authorized organization members directly to 4.0/4.2
// without per-person allowlist registration.
export const dEntryReleasePolicyKey = 'd_entry_rollout_policy';
export const defaultReleasePolicy = {
  revision: 'unpublished',
  defaultGeneration: '4.0' as const,
  selections: [],
};

type ReleaseDatabase = ReturnType<typeof getDatabase> | postgres.TransactionSql;

async function lockReleasePolicy(sql: ReleaseDatabase, nowait: boolean) {
  // The advisory pin also serializes with publication of the first row.
  if (!nowait) {
    await sql`select pg_advisory_xact_lock_shared(hashtextextended(${dEntryReleasePolicyKey},0))`;
    return;
  }
  const [row] = await sql<{ locked: boolean }[]>`
    select pg_try_advisory_xact_lock_shared(hashtextextended(${dEntryReleasePolicyKey},0)) as locked`;
  if (!row?.locked)
    throw Object.assign(
      new Error('D entry release policy is being published'),
      {
        code: '55P03',
      },
    );
}

function releaseRowLock(sql: ReleaseDatabase, lock: boolean, nowait: boolean) {
  if (!lock) return sql``;
  return nowait ? sql`for share nowait` : sql`for share`;
}

export async function readStoredReleasePolicy(
  sql: ReturnType<typeof getDatabase> | postgres.TransactionSql,
  lock = false,
  signal?: AbortSignal,
  nowait = false,
) {
  signal?.throwIfAborted();
  if (lock) await lockReleasePolicy(sql, nowait);
  signal?.throwIfAborted();
  const [row] = await sql<
    { value: string }[]
  >`select value::text as value from allrice_settings
    where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}
    ${releaseRowLock(sql, lock, nowait)}`;
  return row?.value ?? JSON.stringify(defaultReleasePolicy);
}

export function parsePublishedPolicy(value: string) {
  try {
    const parsed = DEntryRolloutPolicySchema.safeParse(JSON.parse(value));
    if (parsed.success) return parsed.data;
  } catch {
    return undefined;
  }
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
  nowait = false,
) {
  return sql<DEntryOrganizationReleaseRow[]>`
    with policy as materialized (
      select value::text as value from allrice_settings
      where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}
      ${releaseRowLock(sql, lock, nowait)}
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
  nowait = false,
): Promise<{ policy: DEntryRolloutPolicy; released: boolean }> {
  signal?.throwIfAborted();
  if (lock) await lockReleasePolicy(sql, nowait);
  signal?.throwIfAborted();
  const [row] = await dEntryOrganizationReleaseQuery(
    sql,
    target.organizationId,
    lock,
    nowait,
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
