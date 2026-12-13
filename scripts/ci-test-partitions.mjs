export const validationShards = ['native', 'unit'];
// These deterministic scenario files live outside the native path rules.
// The registry coverage test keeps the bare-Node collector aligned with them.
const qualityFiles = new Set([
  'apps/web/app/chatflow/session-run-stream.test.ts',
  'apps/web/lib/runtime/artifact-http.test.ts',
  'apps/worker/src/jobs/document-delivery.test.ts',
  'apps/worker/src/office/quality.test.ts',
  'packages/database/src/platform-repository-publication-source.test.ts',
  'packages/database/src/task-next-steps-projector.test.ts',
]);

export function validationShard(file) {
  if (
    qualityFiles.has(file) ||
    /^(?:apps\/worker\/(?:dsh|test|src\/(?:d-entry|native-web))|packages\/(?:person-vm|d-entry-principal|dsh-native-history-source))\//.test(
      file,
    ) ||
    /(?:[/.-]native(?:[.-]|$)|\/dsh-[^/]*\.test\.)/.test(file)
  )
    return 'native';
  return 'unit';
}

const dispatchDelivery =
  'apps/worker/test/p25/run-delivery-worker.integration.test.ts';
const dispatchFiles = new Set([
  'packages/database/src/assistant-configuration-retirement.integration.test.ts',
  'packages/database/src/route-usage-unknown.integration.test.ts',
  'apps/web/lib/execution/native-subagent-authorized-query.integration.test.mjs',
]);

export function dispatchShard(file) {
  if (file === dispatchDelivery) return 'dispatch-b';
  if (dispatchFiles.has(file) || file.startsWith('apps/worker/test/p25/'))
    return 'dispatch';
}

export const postgresShards = ['postgres', 'postgres-b', 'postgres-c'];
// CI run 49089104832 spent 322 s in client, 222 s in queue, 119 s in
// account idle and 90 s in execution records. Spread these across the two
// database-only runners; postgres keeps the explicit sealed and browser cases.
const postgresSecond = new Set([
  'packages/database/src/core/client.integration.test.ts',
  'apps/worker/src/person-vm/native-model-turn/execution-record.integration.test.ts',
  'packages/database/src/native-schedule-monthly.integration.test.ts',
  'apps/web/lib/reference-publications.integration.test.ts',
  'apps/web/lib/brand-media.integration.test.ts',
  'packages/person-vm/src/admission.integration.test.ts',
  'apps/worker/src/person-vm/production-delete.integration.test.ts',
  'packages/database/src/approval-migration-runner.integration.test.ts',
  'packages/database/src/met150-chat-stability.integration.test.ts',
]);

const postgresThird = new Set([
  'apps/worker/src/native-web/employee-task-queue.integration.test.ts',
  'apps/worker/src/person-vm/production-account-idle.integration.test.ts',
  'apps/worker/src/native-web/account-subagent.integration.test.ts',
  'apps/worker/src/native-web/a5-vocational-backends.integration.test.ts',
  'apps/web/lib/identity/d-entry.integration.test.ts',
  'apps/worker/test/account-read-publication.integration.test.ts',
  'packages/database/src/employees/personal-scene-reads.integration.test.ts',
]);

export function postgresShard(file) {
  if (postgresSecond.has(file)) return 'postgres-b';
  if (postgresThird.has(file)) return 'postgres-c';
  return 'postgres';
}

export const standaloneShards = ['standalone-a', 'standalone-b'];
// Keep historical file assignments so old standalone receipts remain verifiable.
const standaloneSecond = new Set([
  'packages/dsh-web-composition/tests/employee-panels.browser.test.ts',
  'apps/web/app/chatflow/employee-scene-host.browser.test.ts',
  'apps/web/app/chatflow/brand-media.browser.test.ts',
  'apps/web/app/chatflow/native-subagent-directory.browser.test.ts',
  'packages/dsh-web-composition/tests/employee-plugin-carrier.browser.test.ts',
  'apps/web/app/chatflow/employee-archive.browser.test.ts',
]);

export function standaloneShard(file) {
  return standaloneSecond.has(file) ? 'standalone-b' : 'standalone-a';
}
