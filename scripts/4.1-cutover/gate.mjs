// Local machine protocol for production.py. Only the release operator runs it.
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { createDEntryCutoverGateStore } from '../../packages/database/dist/d-entry-account-cutover.js';
import { readDEntryReleasePolicy } from '../../packages/database/dist/d-entry-release-policy.js';

const require = createRequire(
  new URL('../../packages/database/package.json', import.meta.url),
);
const postgres = require('postgres');
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const lines = input[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const send = (message) => process.stdout.write(JSON.stringify(message) + '\n');

const empty = [
  'allrice_chat_sessions',
  'allrice_messages',
  'allrice_runs',
  'allrice_automations',
  'allrice_automation_runs',
  'allrice_workflow_runs',
  'person_virtual_machines',
  'person_vm_admission_permits',
  'person_vm_scheduled_wakes',
  'allrice_native_schedule_observation_receipts',
  'allrice_d_entry_employee_presets',
  'allrice_d_entry_employee_sessions',
  'allrice_d_entry_employee_root_claims',
  'allrice_d_entry_account_hosts',
  'allrice_d_entry_account_execution_fences',
  'allrice_d_entry_task_queue',
  'allrice_d_entry_task_quotas',
  'allrice_d_entry_retired_session_addresses',
  'allrice_d_entry_a2_revocation_freezes',
  'allrice_d_entry_a2_write_operations',
];
let db;
try {
  const { operation, connection, scope, activation, identity } =
    await receive();
  db = postgres({
    host: connection.socket,
    port: connection.port,
    database: connection.candidate,
    user: connection.operator,
    max: 1,
    connect_timeout: 5,
    connection: {
      application_name: 'allrice-a8-operator',
      statement_timeout: 30000,
      lock_timeout: 5000,
      idle_in_transaction_session_timeout: 0,
      search_path: 'pg_catalog,public',
    },
  });
  const store = createDEntryCutoverGateStore(db);
  if (operation === 'read') {
    send(await store.read());
  } else if (operation === 'freeze') {
    send({ gate: await store.freeze(scope) });
  } else if (operation === 'open') {
    const gate = await store.openOnce(scope, activation, async (tx) => {
      // The shared application gate serializes legitimate admissions. Table
      // locks also fence independent SQL writers until the activation commits.
      for (const name of empty)
        await tx`lock table ${tx('public.' + name)} in share mode`;
      for (const name of empty) {
        const [row] = await tx`select 1 from ${tx('public.' + name)} limit 1`;
        if (row) throw Error('CANDIDATE_HAS_OLD_STATE');
      }
      const [member] = await tx`
        select 1 from public.allrice_users u
        join public.allrice_memberships m on m.user_id=u.id
        join public.allrice_organizations o on o.id=m.organization_id
        where u.id=${scope.account.personId} and u.username=${identity.username}
          and u.status='active' and m.organization_id=${scope.account.organizationId}
          and m.active and o.archived_at is null
        limit 1 for share of u,m,o`;
      const policy = await readDEntryReleasePolicy(tx, true);
      const [selection] = policy.selections;
      if (
        !member ||
        policy.selections.length !== 1 ||
        selection.personId !== scope.account.personId ||
        selection.organizationId !== scope.account.organizationId
      )
        throw Error('WRONG_PILOT_ROLLOUT');

      // Re-run physical and filesystem proofs only after the gate and tables
      // are locked. A broken pipe or a different digest rolls back the commit.
      send({ audit: true });
      return (await receive()).activation;
    });
    send({ gate });
  } else {
    throw Error('UNKNOWN_CUTOVER_OPERATION');
  }
} catch (error) {
  const safeCodes = new Set([
    'CANDIDATE_HAS_OLD_STATE',
    'WRONG_PILOT_ROLLOUT',
    'UNKNOWN_CUTOVER_OPERATION',
  ]);
  send({
    error: safeCodes.has(error?.message) ? error.message : 'GATE_REFUSED',
  });
  process.exitCode = 1;
} finally {
  input.close();
  process.stdin.pause();
  await db?.end({ timeout: 1 });
}
