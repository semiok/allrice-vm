import { createHash } from 'node:crypto';
import {
  CloudProjectCommandSchema,
  ProjectExecuteInputSchema,
  ProjectServiceStartInputSchema,
  cloudPlatform,
  cloudPythonImageV1,
  cloudToolchainImageV1,
  projectRuntimeCacheIdentity,
  runtimeContractEqual,
  projectServiceLimits,
  type CloudExecutionProfile,
  type CloudProjectCommand,
  type RuntimeTaskRef,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { z } from 'zod';
import { executionRequestConstraints } from './browser-execution-choice.ts';
import { cloudStableId } from './cloud-execution.ts';
import {
  readDEntryProjectSourceFact,
  readDEntryRecordedProjectSource,
} from './d-entry-project-workspace.ts';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest as digest,
} from './runtime-policy-digest.ts';

const denied = () => new RuntimePolicyError('cloud_project_identity_changed');
type NativeCall = Omit<
  DEntryToolOperationClaim,
  'operationId' | 'operationDigest'
>;
const projectCommand = z.union([
  ProjectExecuteInputSchema,
  ProjectServiceStartInputSchema,
]);
type Args = z.infer<typeof projectCommand>;
type Document = CloudProjectCommand['arguments']['projectSource']['snapshot'];

async function requireOfflineCloudProject(
  tx: TransactionSql,
  original: unknown,
  claim: NativeCall,
  continuingService = false,
) {
  const args = projectCommand.parse(original);
  if (
    claim.tool !== 'workspace.project' ||
    digest(original) !== claim.argumentsDigest ||
    args.location === 'local' ||
    (args.action === 'execute' && (args.network || args.execution)) ||
    !args.projectPreparation.offline
  )
    throw denied();
  const [prompt] = await tx<{ proof: unknown }[]>`
    select input->'request' as proof from allrice_d_entry_task_queue
    where id=${claim.taskId} and source='prompt'
      and (claim_id=${claim.taskClaimId} or (${continuingService}
        and state='succeeded' and native_attempt_id=${claim.taskClaimId} and native_receipt_id is not null))
      and organization_id=${claim.session.organizationId} and workspace_id=${claim.session.workspaceId}
      and person_id=${claim.session.personId} and employee_instance_id=${claim.session.employeeInstanceId}
      and thread_id=${claim.session.threadId} and native_session_id=${claim.session.nativeSessionId} for share`;
  const request = z
    .object({
      sessionId: z.string(),
      content: z.array(
        z.object({ type: z.string(), text: z.string().optional() }),
      ),
    })
    .safeParse(prompt?.proof);
  if (
    !request.success ||
    request.data.sessionId !== claim.session.nativeSessionId
  )
    throw denied();
  const constraints = executionRequestConstraints(
    request.data.content
      .flatMap((part) => (part.type === 'text' ? [part.text ?? ''] : []))
      .join('\n'),
  );
  if (constraints.localOnly || constraints.location === 'local') throw denied();
  return args;
}

function command(
  args: Args,
  document: Document,
  profile: CloudExecutionProfile,
  task: RuntimeTaskRef,
  claim: NativeCall,
  pin: { operationId: string; callId: string },
) {
  const spec = args.projectPreparation;
  if (
    document.projectId !== args.project.projectId ||
    document.sourceDigest !== spec.sourceDigest ||
    document.files.find(({ path }) => path === spec.lockPath)?.sha256 !==
      spec.lockChecksum
  )
    throw denied();
  const imageDigest =
    spec.manager === 'uv' ? cloudPythonImageV1 : cloudToolchainImageV1;
  const cacheIdentity = projectRuntimeCacheIdentity({
    spec,
    scope: {
      organizationId: task.scope.organizationId,
      workspaceId: task.scope.workspaceId,
      ownerId: claim.session.personId,
    },
    image: imageDigest,
    architecture: cloudPlatform.architecture,
  });
  return CloudProjectCommandSchema.parse({
    kind: 'project',
    capability: 'cloud.process.execute',
    imageDigest,
    backend: profile.backend,
    runtime: profile.runtime,
    network: 'none',
    arguments: {
      executable: args.executable,
      args: args.args,
      path: args.path,
      projectPreparation: spec,
      ...(args.action === 'execute' && args.outputs
        ? { outputs: args.outputs }
        : {}),
      ...(args.action === 'service_start'
        ? {
            background: {
              durationMs: projectServiceLimits.maximumLifetimeMs,
              readiness: {
                kind: 'http',
                port: args.service.port,
                path: args.service.path,
                timeoutMs: args.service.readinessTimeoutMs,
              },
              stdin: {
                mode: 'none',
                maxRequests: 1,
                maxBytes: 1,
                requestTimeoutMs: 1000,
              },
              projectService: args.service,
            },
          }
        : {}),
      limits: args.limits,
      imageDigest,
      files: document.files.map(({ path, sha256 }) => ({ path, sha256 })),
      projectSource: {
        version: 1,
        project: args.project,
        snapshot: document,
        architecture: cloudPlatform.architecture,
        cacheKey:
          'sha256:' +
          createHash('sha256')
            .update(JSON.stringify(cacheIdentity))
            .digest('hex'),
        origin: {
          source: 'd-entry-a5',
          runId: task.runId,
          ...pin,
          // Stable provenance excludes the outer binding digest, which in turn
          // covers this entire payload and the originating claim.
          policyDigest: digest({
            session: claim.session,
            witnessId: claim.witnessId,
            argumentsDigest: claim.argumentsDigest,
            skillPins: claim.skillPins,
          }),
        },
        executionOrigin: {
          toolName: 'workspace.project',
          callId: claim.callId,
          argumentsDigest: claim.argumentsDigest,
          selectionId: cloudStableId(
            pin.operationId + ':native-project-selection',
          ),
        },
      },
    },
  });
}

async function assertProjectOpened(
  tx: TransactionSql,
  task: RuntimeTaskRef,
  claim: NativeCall,
  projectId: string,
) {
  const [head] = await tx`select project_id from allrice_project_workspace_heads
    where root_run_id=${task.rootRunId} and project_id=${projectId}
      and organization_id=${task.scope.organizationId} and workspace_id=${task.scope.workspaceId}
      and owner_id=${claim.session.personId} for share`;
  if (!head) throw denied();
}

export async function prepareDEntryCloudProject(
  tx: TransactionSql,
  input: {
    arguments: unknown;
    claim: NativeCall;
    task: RuntimeTaskRef;
    profile: CloudExecutionProfile;
    pin: { operationId: string; callId: string };
    storage: StoragePort;
  },
) {
  const args = await requireOfflineCloudProject(
    tx,
    input.arguments,
    input.claim,
  );
  await assertProjectOpened(
    tx,
    input.task,
    input.claim,
    args.project.projectId,
  );
  const { document } = await readDEntryRecordedProjectSource(
    tx,
    input.claim.session,
    args.project.snapshot,
    input.storage,
  );
  return command(
    args,
    document,
    input.profile,
    input.task,
    input.claim,
    input.pin,
  );
}

export async function assertDEntryCloudProject(
  tx: TransactionSql,
  input: {
    arguments: unknown;
    claim: DEntryToolOperationClaim;
    task: RuntimeTaskRef;
    profile: CloudExecutionProfile;
    pin: { operationId: string; callId: string };
    payload: CloudProjectCommand;
    continuingService?: boolean;
  },
) {
  const args = await requireOfflineCloudProject(
    tx,
    input.arguments,
    input.claim,
    input.continuingService,
  );
  await assertProjectOpened(
    tx,
    input.task,
    input.claim,
    args.project.projectId,
  );
  const { object, projectId } = await readDEntryProjectSourceFact(
    tx,
    input.claim.session,
    args.project.snapshot,
  );
  const snapshot = input.payload.arguments.projectSource.snapshot;
  const sha256 =
    'sha256:' +
    createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  if (
    projectId !== snapshot.projectId ||
    object.checksum !== sha256 ||
    !runtimeContractEqual(
      input.payload,
      command(
        args,
        snapshot,
        input.profile,
        input.task,
        input.claim,
        input.pin,
      ),
    )
  )
    throw denied();
}
