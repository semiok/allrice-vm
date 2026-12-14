import { z } from 'zod';
import {
  vocationalManagedTools,
  type OfficialSkillSource,
} from '@allrice/contracts';
import type { ContentIdentity } from '../content-maintenance.ts';
import { readDEntryCutoverState } from '../d-entry-account-cutover.ts';
import { readSealedOfficialSkillSources } from '../platform-content/vocational-skill-sources.ts';
import type { ContentSql } from './employee-content-model.ts';
import { owner } from './personal-skill-model.ts';

const selection = z.strictObject({
  revision: z.int().positive(),
  installed: z.boolean(),
  defaultEnabled: z.boolean(),
  installationRevision: z.int().nonnegative(),
  employees: z.record(
    z.uuid(),
    z.strictObject({
      enabled: z.boolean(),
      revision: z.int().positive(),
    }),
  ),
});
const stored = z.record(z.uuid(), selection);
type Stored = z.infer<typeof stored>;
export type Selection = z.infer<typeof selection>;
export const userKey = (context: ContentIdentity) =>
  'vocational-skill-v1:' + context.organizationId;

export function parseSelections(value: unknown): Stored {
  return value == null ? {} : stored.parse(value);
}

export async function readSelections(tx: ContentSql, context: ContentIdentity) {
  const [row] = await tx<{ value: unknown }[]>`
    select value from allrice_settings where scope_type='user'
      and scope_id=${owner(context)} and key=${userKey(context)}`;
  return parseSelections(row?.value);
}

export function current(
  source: Pick<OfficialSkillSource, 'id' | 'tier'>,
  states: Stored,
) {
  return (
    states[source.id] ?? {
      revision: 0,
      installed: source.tier === 'preinstalled',
      defaultEnabled: source.tier === 'preinstalled',
      installationRevision: 0,
      employees: {},
    }
  );
}

export function active(
  source: Pick<OfficialSkillSource, 'tier'>,
  state: Selection,
  instanceId: string,
) {
  return (
    source.tier === 'builtin' ||
    (state.installed &&
      (state.employees[instanceId]?.enabled ?? state.defaultEnabled))
  );
}

export async function activeOfficialSkillNames(
  tx: ContentSql,
  context: ContentIdentity,
  instanceId: string,
) {
  if ((await readDEntryCutoverState(tx)) !== 'new-open') return [];
  const { skills } = readSealedOfficialSkillSources(vocationalManagedTools);
  const states = await readSelections(tx, context);
  return skills
    .filter((source) => active(source, current(source, states), instanceId))
    .map(({ name }) => name);
}

export async function writeSelections(
  tx: ContentSql,
  context: ContentIdentity,
  states: Awaited<ReturnType<typeof readSelections>>,
) {
  const personId = owner(context);
  await tx`
    insert into allrice_settings(scope_type,scope_id,key,value,updated_by)
    values ('user',${personId},${userKey(context)},${tx.json(states)},${personId})
    on conflict(scope_type,scope_id,key) do update
      set value=excluded.value,updated_by=excluded.updated_by,updated_at=clock_timestamp()
  `;
}
