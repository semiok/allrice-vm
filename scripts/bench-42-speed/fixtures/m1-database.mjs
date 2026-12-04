import { randomUUID } from 'node:crypto';
import {
  closeDatabase,
  createDEntryCutoverGateStore,
  createSession,
  ensureBootstrapPortalPrincipal,
  getDatabase,
  revokeSession,
} from '../../../packages/database/dist/index.js';

const [action, runId] = process.argv.slice(2);
const url = new URL(process.env.DATABASE_URL);
if (
  !/^[0-9a-f]{32}$/u.test(runId) ||
  url.hostname !== '127.0.0.1' ||
  url.pathname !== '/bench42_' + runId ||
  url.username !== 'qa_bench_' + runId.slice(0, 16)
)
  throw Error('BENCH_M1_DATABASE_IDENTITY');

const email = 'qa-bench-' + runId + '@example.invalid';
const db = getDatabase();
try {
  if (action === 'seed') {
    const [before] =
      await db`select count(*)::int as count from person_virtual_machines`;
    if (before.count !== 0) throw Error('BENCH_M1_DATABASE_NOT_EMPTY');
    const account = await ensureBootstrapPortalPrincipal({
      organizationSlug: 'qa-bench-' + runId,
      organizationName: 'Isolated benchmark',
      workspaceSlug: 'default',
      workspaceName: 'Default',
      email,
      displayName: 'Bench 42',
      role: 'member',
    });
    if (!account.created || account.user.email !== email)
      throw Error('BENCH_M1_PRINCIPAL');
    const choice = {
      personId: account.user.id,
      organizationId: account.organizationId,
    };
    const cutover = createDEntryCutoverGateStore(db);
    const plan = {
      cutoverId: randomUUID(),
      fence: runId,
      generation: '41',
      plan: '1'.repeat(64),
    };
    await cutover.freeze(plan);
    const opened = await cutover.openOnce(plan, '2'.repeat(64), async () =>
      '2'.repeat(64),
    );
    if (opened.state !== 'new-open') throw Error('BENCH_M1_CUTOVER');
    await db.begin(async (tx) => {
      await tx`insert into allrice_settings(scope_type,key,value)
        values ('system','d_entry_rollout_policy',${tx.json({
          revision: randomUUID(),
          defaultGeneration: '3.x',
          selections: [choice],
        })}) on conflict(scope_type,scope_id,key) do update set value=excluded.value`;
      await tx`update allrice_platform_model_settings set
        configuration=configuration || '{"workModel":"gpt-6.2-sol","reasoningEffort":"high"}'::jsonb where singleton`;
    });
    const login = await createSession(account.user.id);
    process.stdout.write(
      JSON.stringify({ ...choice, workspaceId: account.workspaceId, login }),
    );
  } else if (action === 'release-identities') {
    const rows = await db`select v.vm_id id, u.email, u.username
      from person_virtual_machines v join allrice_users u on u.id=v.person_id`;
    if (
      rows.some(
        (row) =>
          row.email !== email ||
          (row.username && row.username !== 'qa-bench-' + runId),
      )
    )
      throw Error('BENCH_M1_FOREIGN_VM');
    if (process.env.ALLRICE_BENCH_LOGIN)
      await revokeSession(process.env.ALLRICE_BENCH_LOGIN);
    process.stdout.write(JSON.stringify(rows.map(({ id }) => id)));
  } else throw Error('BENCH_M1_UNKNOWN_DB_ACTION');
} finally {
  await closeDatabase();
}
