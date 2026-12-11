/** Test-only helper; never imported by a production entrypoint. */
import { randomUUID } from 'node:crypto';
import type postgres from 'postgres';
import { dEntryReleasePolicyKey } from './d-entry-release-policy.ts';

type FixtureDb = ReturnType<typeof postgres>;
type Selection = { organizationId: string; personId: string };

/** Explicitly opt an isolated test schema into legacy 3.x rollout policy when
 * testing 3.x-era behavior (assignment copying, default-rice auto-provisioning,
 * legacy 3.x browser writers, or pre-0242 historical migration fixtures). */
export async function seedLegacy3xRolloutPolicy(
  db: FixtureDb,
  selections: readonly Selection[] = [],
) {
  const policy = {
    revision: `fixture-legacy-3x-${randomUUID()}`,
    defaultGeneration: '3.x' as const,
    selections: [...selections],
  };
  await db`insert into allrice_settings(scope_type,key,value)
    values('system',${dEntryReleasePolicyKey},${db.json(policy)})
    on conflict(scope_type,scope_id,key) do update
    set value=excluded.value,updated_at=clock_timestamp()`;
  return policy;
}

/** Temporarily run a legacy 3.x fixture setup step (e.g. seeding a historical
 * default-rice assignment or assignment-forked custom instance) and restore the
 * schema's prior rollout policy state immediately afterwards. */
export async function withLegacy3xRolloutPolicy<T>(
  db: FixtureDb,
  run: () => Promise<T>,
  selections: readonly Selection[] = [],
): Promise<T> {
  const [previous] = await db<{ value: postgres.JSONValue }[]>`
    select value from allrice_settings
    where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
  await seedLegacy3xRolloutPolicy(db, selections);
  try {
    return await run();
  } finally {
    if (previous) {
      await db`insert into allrice_settings(scope_type,key,value)
        values('system',${dEntryReleasePolicyKey},${db.json(previous.value)})
        on conflict(scope_type,scope_id,key) do update
        set value=excluded.value,updated_at=clock_timestamp()`;
    } else {
      await db`delete from allrice_settings
        where scope_type='system' and scope_id is null and key=${dEntryReleasePolicyKey}`;
    }
  }
}
