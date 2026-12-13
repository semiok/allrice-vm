import { repositoryDigest, technicalDigest } from '@allrice/database';
import {
  RepositoryPublicationCiSchema,
  repositoryRequiredChecks,
  platformRepository,
} from '@allrice/database/technical-contracts';
import { readRepositoryCiArtifact } from './ci-artifact.js';
import type { RepositoryCiInspector } from './publisher.js';
type ObjectRow = Record<string, unknown>;
export const legacyCiShardJobs = [
  'pr-scope',
  'tenant-workbench-browser / layout',
  'tenant-workbench-browser / standalone',
  'tenant-workbench-browser / mixed',
  'tenant-workbench-browser / postgres',
  'developer-bootstrap / setup',
  'developer-bootstrap / dispatch',
  'developer-bootstrap / schedules',
  'developer-bootstrap / business',
] as const;
export const previousCiShardJobs = [
  'pr-scope',
  'ci-build-inputs',
  'validate / static',
  'validate / native',
  'validate / unit-1',
  'validate / unit-2',
  'validate / unit-3',
  'tenant-workbench-browser / layout-a',
  'tenant-workbench-browser / layout-b',
  'tenant-workbench-browser / standalone',
  'tenant-workbench-browser / companions',
  'tenant-workbench-browser / mixed',
  'tenant-workbench-browser / tenant-admin',
  'tenant-workbench-browser / postgres',
  'developer-bootstrap / setup',
  'developer-bootstrap / dispatch',
  'developer-bootstrap / schedules',
  'developer-bootstrap / business',
] as const;
export const preSplitCiShardJobs = [
  'pr-scope',
  'ci-build-inputs',
  'ci-test-plan',
  'validate / static',
  'validate / native',
  'validate / unit',
  'tenant-workbench-browser / standalone',
  'tenant-workbench-browser / postgres',
  'tenant-workbench-browser / postgres-b',
  'tenant-workbench-browser / layout-a',
  'tenant-workbench-browser / layout-b',
  'tenant-workbench-browser / tenant-admin',
  'tenant-workbench-browser / mixed',
  'developer-bootstrap / dispatch',
  'developer-bootstrap / dispatch-b',
  'developer-bootstrap / schedules',
  'developer-bootstrap / setup',
  'developer-bootstrap / business',
] as const;
export const twoStandaloneCiShardJobs = preSplitCiShardJobs.flatMap<string>(
  (job) =>
    job === 'tenant-workbench-browser / standalone'
      ? ([
          'tenant-workbench-browser / standalone-a',
          'tenant-workbench-browser / standalone-b',
        ] as const)
      : [job],
);
export const ciShardJobs = twoStandaloneCiShardJobs.flatMap((job) => {
  switch (job) {
    case 'tenant-workbench-browser / postgres-b':
      return [job, 'tenant-workbench-browser / postgres-c'];
    case 'tenant-workbench-browser / layout-a':
      return ['tenant-workbench-browser / companions'];
    case 'tenant-workbench-browser / layout-b':
      return [];
    default:
      return [job];
  }
});
const preSplitBrowserPartition =
  'Verify complete browser and PostgreSQL partitions';
const twoStandaloneBrowserPartition =
  'Verify complete browser partitions including both standalone shards';
const partitionSteps = {
  validate: 'Verify complete validate partitions',
  'tenant-workbench-browser':
    'Verify complete browser and three PostgreSQL partitions',
  'developer-bootstrap': 'Verify complete bootstrap partitions',
};
function row(value: unknown): ObjectRow {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw Error('CI_REMOTE_IDENTITY');
  return value as ObjectRow;
}
function number(value: unknown) {
  if (!Number.isSafeInteger(value) || Number(value) < 1)
    throw Error('CI_REMOTE_IDENTITY');
  return Number(value);
}
function successfulStep(job: ObjectRow, name: string) {
  return (
    Array.isArray(job.steps) &&
    job.steps.some(
      (step) => row(step).name === name && row(step).conclusion === 'success',
    )
  );
}
function validRun(
  run: ObjectRow,
  workflowId: number,
  head: string,
  branch: string,
) {
  if (
    run.workflow_id !== workflowId ||
    run.head_sha !== head ||
    run.head_branch !== branch ||
    run.event !== 'pull_request' ||
    run.path !== '.github/workflows/ci.yml' ||
    row(run.repository).id !== platformRepository.id ||
    row(run.head_repository).id !== platformRepository.id
  )
    throw Error('CI_REMOTE_IDENTITY');
  number(run.id);
  number(run.run_attempt);
}
export const inspectRepositoryCi: RepositoryCiInspector = async (
  github,
  action,
  signal,
) => {
  const metadata = action.metadata,
    remote = action.remote,
    source = action.source;
  let observation = RepositoryPublicationCiSchema.parse({
    state: 'unknown',
    observedAt: new Date().toISOString(),
    workflowRunId: null,
    runAttempt: null,
    headSha: metadata?.commit ?? null,
    checkoutSha: null,
    checkoutTree: null,
    materialDigest: null,
    checks: [],
    receipts: [],
  });
  const result = () => ({ observation, evidence: [] });
  if (!metadata || !remote) return result();
  try {
    signal.throwIfAborted();
    const branch = `allrice/repairs/${action.id}`;
    const workflow = await github.workflow();
    if (
      workflow.path !== '.github/workflows/ci.yml' ||
      workflow.state !== 'active'
    )
      return result();
    const workflowId = number(workflow.id),
      runs = await github.workflowRuns(metadata.commit);
    if (!runs.length) {
      observation.state = 'pending';
      return result();
    }
    for (const run of runs) validRun(run, workflowId, metadata.commit, branch);
    const newest = [...runs].sort((a, b) => number(b.id) - number(a.id))[0]!,
      run = await github.workflowRun(number(newest.id));
    validRun(run, workflowId, metadata.commit, branch);
    observation.workflowRunId = number(run.id);
    observation.runAttempt = number(run.run_attempt);
    const jobs = await github.workflowJobs(
      observation.workflowRunId,
      observation.runAttempt,
    );
    // Old releases have the four original jobs. Sharded releases still issue
    // exactly four gate receipts and must also account for every shard.
    const names = new Set(jobs.map((job) => job.name));
    const sharded = jobs.some(
      (job) =>
        Array.isArray(job.steps) &&
        job.steps.some((step) =>
          [
            'Require successful integration shards',
            'Require successful validate shards',
            'Verify complete browser partitions',
            preSplitBrowserPartition,
            twoStandaloneBrowserPartition,
            ...Object.values(partitionSteps),
          ].includes(String(row(step).name)),
        ),
    );
    const auxiliary = [
      ciShardJobs,
      twoStandaloneCiShardJobs,
      preSplitCiShardJobs,
      previousCiShardJobs,
      legacyCiShardJobs,
      [],
    ].find((plan) => {
      const expected = [...repositoryRequiredChecks, ...plan];
      return (
        (plan.length > 0 || !sharded) &&
        jobs.length === expected.length &&
        names.size === expected.length &&
        expected.every((name) => names.has(name))
      );
    });
    if (
      !auxiliary ||
      new Set(jobs.map((job) => number(job.id))).size !== jobs.length ||
      jobs.some(
        (job) =>
          job.run_id !== observation.workflowRunId ||
          job.run_attempt !== observation.runAttempt ||
          job.head_sha !== metadata.commit,
      )
    )
      return result();
    const shardJobs = jobs.filter((job) =>
      auxiliary.some((name) => name === job.name),
    );
    observation.checks = repositoryRequiredChecks.map((name) => {
      const j = jobs.find((j) => j.name === name)!;
      return {
        name,
        id: number(j.id),
        conclusion:
          j.status !== 'completed'
            ? 'pending'
            : j.conclusion === 'success'
              ? 'success'
              : j.conclusion === 'cancelled'
                ? 'cancelled'
                : j.conclusion === 'skipped'
                  ? 'skipped'
                  : j.conclusion === 'failure' || j.conclusion === 'timed_out'
                    ? 'failure'
                    : 'unknown',
      };
    });
    if (
      run.status !== 'completed' ||
      observation.checks.some((c) => c.conclusion === 'pending') ||
      shardJobs.some((job) => job.status !== 'completed')
    ) {
      observation.state = 'pending';
      return result();
    }
    if (
      run.conclusion !== 'success' ||
      observation.checks.some((c) => c.conclusion !== 'success') ||
      shardJobs.some((job) => job.conclusion !== 'success')
    ) {
      observation.state = 'failed';
      return result();
    }
    for (const name of repositoryRequiredChecks) {
      const job = jobs.find((job) => job.name === name)!;
      if (!successfulStep(job, 'Record complete original CI gate'))
        return result();
    }
    const validate = jobs.find((job) => job.name === 'validate')!;
    const workspace = jobs.find((job) => job.name === 'ci-build-inputs');
    const sharedBuild =
      auxiliary === ciShardJobs ||
      auxiliary === twoStandaloneCiShardJobs ||
      auxiliary === preSplitCiShardJobs;
    if (sharedBuild) {
      const web = jobs.find(
        (job) => job.name === 'tenant-workbench-browser / mixed',
      )!;
      if (
        !successfulStep(
          workspace!,
          'Build workspace production dependencies',
        ) ||
        !successfulStep(
          workspace!,
          'Verify workspace build source before archiving',
        ) ||
        !successfulStep(web, 'Build production Web package') ||
        !successfulStep(web, 'Inventory actual production build outputs')
      )
        return result();
    } else if (auxiliary === previousCiShardJobs) {
      if (
        !successfulStep(
          workspace!,
          'Build all workspace production packages',
        ) ||
        !successfulStep(
          workspace!,
          'Inventory actual production build outputs',
        ) ||
        !successfulStep(validate, 'Require successful validate shards')
      )
        return result();
    } else if (
      !successfulStep(validate, 'Build all workspace production packages')
    ) {
      return result();
    }
    const browserPartitionStep =
      auxiliary === preSplitCiShardJobs
        ? preSplitBrowserPartition
        : auxiliary === twoStandaloneCiShardJobs
          ? twoStandaloneBrowserPartition
          : partitionSteps['tenant-workbench-browser'];
    if (
      sharedBuild &&
      (!successfulStep(
        jobs.find((job) => job.name === 'ci-test-plan')!,
        'Check environment-aware integration collection',
      ) ||
        Object.entries(partitionSteps).some(
          ([gate, step]) =>
            !successfulStep(
              jobs.find((job) => job.name === gate)!,
              gate === 'tenant-workbench-browser' ? browserPartitionStep : step,
            ),
        ))
    )
      return result();
    const artifacts = await github.workflowArtifacts(observation.workflowRunId),
      evidence = [];
    for (const name of repositoryRequiredChecks) {
      signal.throwIfAborted();
      const entries = artifacts.filter(
        (a) => a.name === `repository-ci-${name}-${observation.runAttempt}`,
      );
      if (entries.length !== 1) return result();
      const artifact = entries[0]!,
        owner = row(artifact.workflow_run),
        artifactId = number(artifact.id);
      if (
        artifact.expired !== false ||
        !Number.isSafeInteger(artifact.size_in_bytes) ||
        Number(artifact.size_in_bytes) > 400000 ||
        owner.id !== observation.workflowRunId ||
        owner.repository_id !== platformRepository.id ||
        owner.head_repository_id !== platformRepository.id ||
        owner.head_sha !== metadata.commit ||
        typeof artifact.digest !== 'string' ||
        !/^sha256:[a-f0-9]{64}$/.test(artifact.digest)
      )
        return result();
      const bytes = await github.downloadArtifact(artifactId);
      if (repositoryDigest(bytes) !== artifact.digest) return result();
      const receipt = await readRepositoryCiArtifact(bytes);
      if (
        receipt.job !== name ||
        receipt.workflowRunId !== observation.workflowRunId ||
        receipt.runAttempt !== observation.runAttempt ||
        receipt.event !== 'pull_request' ||
        receipt.pullRequest !== remote.number ||
        receipt.headSha !== metadata.commit ||
        receipt.baseSha !== source.baseSha ||
        receipt.workflowBlob !== metadata.workflowBlob
      )
        return result();
      if (
        receipt.checkoutTree !== metadata.tree ||
        receipt.materialDigest !== source.candidateMaterialDigest ||
        receipt.rootLockChecksum !== source.rootLockChecksum ||
        receipt.dependencyConfigurationDigest !==
          source.dependencyConfigurationDigest
      ) {
        observation.state = 'stale';
        return result();
      }
      if (
        evidence.length &&
        receipt.checkoutSha !== evidence[0]!.receipt.checkoutSha
      ) {
        observation.state = 'stale';
        return result();
      }
      evidence.push({ artifactId, archiveDigest: artifact.digest, receipt });
    }
    const after = await github.workflowRun(observation.workflowRunId),
      latest = await github.workflowRuns(metadata.commit);
    validRun(after, workflowId, metadata.commit, branch);
    if (
      after.run_attempt !== observation.runAttempt ||
      after.status !== 'completed' ||
      after.conclusion !== 'success' ||
      latest.some((r) => number(r.id) > observation.workflowRunId!)
    ) {
      observation.state = 'pending';
      return result();
    }
    const pulls = await github.pulls(branch),
      main = await github.main(),
      head = await github.branch(branch);
    if (
      pulls.length !== 1 ||
      pulls[0]!.number !== remote.number ||
      pulls[0]!.state !== 'open' ||
      pulls[0]!.headSha !== metadata.commit ||
      pulls[0]!.baseSha !== source.baseSha ||
      head !== metadata.commit ||
      main !== source.baseSha
    ) {
      observation.state = 'stale';
      return result();
    }
    const receipt = evidence[0]!.receipt;
    observation = {
      ...observation,
      state: 'passed',
      checkoutSha: receipt.checkoutSha,
      checkoutTree: receipt.checkoutTree,
      materialDigest: receipt.materialDigest,
      receipts: evidence.map((e) => ({
        name: e.receipt.job,
        artifactId: e.artifactId,
        archiveDigest: e.archiveDigest,
        receiptDigest: technicalDigest(e.receipt),
      })),
    };
    return {
      observation: RepositoryPublicationCiSchema.parse(observation),
      evidence,
    };
  } catch {
    signal.throwIfAborted();
    observation.state = 'unknown';
    observation.receipts = [];
    return result();
  }
};
