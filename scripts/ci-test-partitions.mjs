import { createHash } from 'node:crypto';
import { qualityRegressionScenarios } from '../packages/database/src/platform-quality-scenarios.ts';

export const validationShards = ['native', 'unit-1', 'unit-2', 'unit-3'];
const qualityFiles = new Set(
  qualityRegressionScenarios
    .filter((scenario) => scenario.group === 'native')
    .flatMap((scenario) => scenario.files),
);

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
