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

// These seven suites accounted for 470 of the 850 test seconds on the
// original PostgreSQL runner. The other runner keeps the explicit UI batches.
const postgresSecond = new Set([
  'packages/database/src/native-schedule-monthly.integration.test.ts',
  'apps/web/lib/reference-publications.integration.test.ts',
  'apps/web/lib/brand-media.integration.test.ts',
  'packages/person-vm/src/admission.integration.test.ts',
  'apps/worker/src/person-vm/production-delete.integration.test.ts',
  'packages/database/src/approval-migration-runner.integration.test.ts',
  'packages/database/src/met150-chat-stability.integration.test.ts',
]);

export function postgresShard(file) {
  return postgresSecond.has(file) ? 'postgres-b' : 'postgres';
}

export const standaloneShards = ['standalone-a', 'standalone-b'];
// The six longest files accounted for 1,098 of 2,130 test seconds in
// GitHub run 46613048884. A also runs the original short explicit batches.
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

export const layoutFile =
  'apps/web/app/chatflow/workbench-layout.browser.test.ts';
export const layoutShards = ['layout-a', 'layout-b'];
// Balance the two groups using the original serial suite in run 46584351794.
const layoutFirstCases = String.raw`^MET-147 UX01-A full tenant workbench \(synthetic HTTP, no model\) (?:MET\d|keeps )`;

export function layoutPattern(shard) {
  return shard === 'layout-a' ? layoutFirstCases : `^(?!${layoutFirstCases})`;
}
