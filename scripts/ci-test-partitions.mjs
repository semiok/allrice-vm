import { createHash } from 'node:crypto';

export const validationShards = ['native', 'unit-1', 'unit-2', 'unit-3'];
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
  const bucket = createHash('sha256').update(file).digest()[0] % 3;
  return validationShards[bucket + 1];
}

export const layoutFile =
  'apps/web/app/chatflow/workbench-layout.browser.test.ts';
export const layoutShards = ['layout-a', 'layout-b'];
// Balance the two groups using the original serial suite in run 46584351794.
const layoutFirstCases = String.raw`^MET-147 UX01-A full tenant workbench \(synthetic HTTP, no model\) (?:MET\d|keeps )`;

export function layoutPattern(shard) {
  return shard === 'layout-a' ? layoutFirstCases : `^(?!${layoutFirstCases})`;
}
