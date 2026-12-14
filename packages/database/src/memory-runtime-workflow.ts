/** Private projections from the original Workflow ledger into the memory
 * caller. Authorizing reads never use a pool checkout separate from the
 * original transaction. The root/tool facts are locators, not authority. */
import { isDeepStrictEqual } from 'node:util';
import {
  UuidSchema,
  ApplicationBuiltinModulesProjectionSchema,
  nativeMemoryRememberVersion,
  type AdoptedHumanSourceProjection,
  type RequestContext,
  type StoredHumanSourceSelectorProjection,
} from '@allrice/contracts';
import type { Sql, TransactionSql } from 'postgres';
import { readApplicationBuiltinModules } from './builtin-modules.ts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data.ts';
import {
  readStoredMemoryEvidenceBatch,
  readLockedNativeMemoryExecutionEvidence,
} from './d-entry-native-memory-evidence.ts';
import type {
  MemoryRuntimeAssembly,
  MemoryRuntimeExecution,
} from './memory-runtime-binding.ts';
import {
  readLockedNativeMemoryAuthority,
  type readLockedNativeMemoryScopeAuthority,
} from './memory-runtime-current.ts';
import {
  RuntimePolicyError,
  runtimePolicyDigest,
} from './runtime-policy-digest.ts';
import {
  memoryBusinessScope,
  nativeMemorySource,
  nativeMemoryOperationKey,
} from './memory-native-source.ts';
import {
  EmployeeMemoryConflict,
  type EmployeeMemoryScope,
} from './workspace/employee-memory.ts';
import { memoryPairDigest } from './workspace/employee-memory-primitives.ts';
import {
  verifyReceipt,
  type MemoryActionReceipt,
} from './workspace/memory-action.ts';
import type { SourceQualifier } from './memory-pins.ts';

export type NativeMemoryRootObservation = Readonly<
  ({ mode: 'issue'; nativeRequestRef: string } | { mode: 'restore' }) & {
    runId: string;
    workspaceId: string;
    employeeInstanceId: string;
    threadId: string;
    originalPromptRequestId: string;
    originalTurn: number;
    rootNativeSessionRef: string;
    nativeOwnerRef: string;
    nativeProfileRef: string;
    moduleConfigRevisionRef: string;
    vm: Readonly<{ vmId: string; instanceId: string; leaseEpoch: number }>;
  }
>;

export type NativeMemoryToolObservation = Readonly<{
  executionRef: string;
  nativeRequestRef: string;
  nativeSessionRef: string;
  parentSessionRef: string | null;
  callRef: string;
  toolId: 'memory_read' | 'memory_remember';
  toolVersion: string;
  humanSource: Readonly<{
    kind: 'ordinary-human-message' | 'adopted-steering';
    requestId: string;
    occurrenceId: string;
    sourceSessionRef: string;
    turn: number;
    proofVersion: string;
    proofDigest: string;
  }> | null;
}>;

type Evidence = Awaited<
  ReturnType<typeof readLockedNativeMemoryExecutionEvidence>
>;
type Authority = Awaited<ReturnType<typeof readLockedNativeMemoryAuthority>>;
type SourceAuthority = Awaited<
  ReturnType<typeof readLockedNativeMemoryScopeAuthority>
>;
const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};

function project(
  evidence: Evidence,
  authority: Pick<SourceAuthority, 'scope'>,
): MemoryRuntimeExecution {
  const { original, call, nativeRequestRef } = evidence;
  const nativeCall = call
    ? {
        rootSessionRef: original.rootSessionRef,
        parentSessionRef: call.tool.executionParentRef,
        sessionRef: call.tool.executionSessionRef,
        callRef: UuidSchema.parse(nativeRequestRef),
        toolId:
          call.tool.name === 'mcp__allrice__memory_read'
            ? 'memory_read'
            : 'memory_remember',
        toolVersion: call.tool.dispatch.version,
      }
    : null;
  return {
    binding: {
      scope: authority.scope,
      threadId: original.threadId,
      executionGeneration: '4.0',
      b: original.b,
      executionBoundaryRef: original.originalExecutionId,
      rootOriginRef: original.rootOriginRef,
      rootSessionRef: original.rootSessionRef,
      nativeCall,
    },
    nativeOwnerRef: original.nativeOwnerRef,
    nativeProfileRef: original.nativeProfileRef,
    nativeSessionRef: nativeCall?.sessionRef ?? original.rootSessionRef,
    parentSessionRef: nativeCall?.parentSessionRef ?? null,
    moduleConfigRevisionRef: original.moduleConfigRevisionRef,
    ...(call?.tool.memoryFact && { memoryFact: call.tool.memoryFact }),
    moduleOrigin: {
      kind: 'builtin',
      moduleId: 'employee-memory',
      applicationBuild: original.applicationBuild,
    },
  };
}

function observedHuman(call: NonNullable<Evidence['call']>) {
  const { human } = call.tool;
  return {
    kind: human.kind,
    requestId: human.occurrence.requestId,
    occurrenceId: human.occurrence.messageId,
    sourceSessionRef: human.occurrence.sessionId,
    turn: human.occurrence.turn,
    proofVersion: call.proofVersion,
    proofDigest: human.digest,
  };
}

function source(
  evidence: Evidence,
  authority: SourceAuthority,
): AdoptedHumanSourceProjection {
  const { binding } = project(evidence, authority);
  if (!binding.nativeCall || !evidence.call) return deny();
  const human = observedHuman(evidence.call);
  const value = {
    scope: binding.scope,
    threadId: binding.threadId,
    b: binding.b,
    executionBoundaryRef: binding.executionBoundaryRef,
    rootOriginRef: binding.rootOriginRef,
    nativeCall: binding.nativeCall,
    sourceRef: runtimePolicyDigest(evidence.call.tool.human.occurrence),
    proof: { version: human.proofVersion, digest: human.proofDigest },
    // Revision from the still-locked current instance and release, and the
    // source thread's still-current pinned root. Never reuse the old VM epoch.
    accessRevisionRef: runtimePolicyDigest({
      releaseRevision: authority.releaseRevision,
      employeeRevision: authority.identity.employeeRevision,
      employeeVersionId: authority.identity.employeeVersionId,
      threadId: binding.threadId,
      rootOriginRef: binding.rootOriginRef,
      sourceSessionRef: human.sourceSessionRef,
    }),
  };
  return human.kind === 'adopted-steering'
    ? { ...value, kind: human.kind, adoptedByExecution: true }
    : { ...value, kind: human.kind };
}

/** The already authorized management or business reader can independently
 * qualify an active memory. No original login, Guest or conversation body is
 * read or reactivated. The caller controls whether the snapshot needs locks. */
export function residentNativeSourceQualifier(
  tx: Sql | TransactionSql,
  scope: EmployeeMemoryScope,
  lock: boolean,
): SourceQualifier {
  return async (rows, roots) => {
    const expectedScope = memoryBusinessScope(scope);
    const candidates = rows.flatMap((row) => {
      const stored = nativeMemorySource(row.metadata, true);
      return row.native_source &&
        row.source_type === 'message' &&
        row.source_id === null &&
        stored &&
        isDeepStrictEqual(stored.scope, expectedScope) &&
        UuidSchema.safeParse(stored.nativeCall.callRef).success
        ? [{ id: row.id, stored, key: nativeMemoryOperationKey(stored) }]
        : [];
    });
    if (!candidates.length) return { allowed: new Set<string>() };
    const records = await readStoredMemoryEvidenceBatch(
      tx,
      {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        personId: scope.ownerId,
        employeeInstanceId: scope.instanceId,
      },
      candidates.map(({ stored }) => stored),
      roots,
      lock,
    );
    const byRef = new Map(
      records.map((record) => [record.nativeRequestRef, record]),
    );
    const applied = await tx<
      {
        operation_key: string;
        memory_id: string;
        request_digest: string;
        response: MemoryActionReceipt;
        summary: string;
        details: string | null;
      }[]
    >`
      select op.operation_key,op.memory_id,op.request_digest,op.response,r.summary,r.details
      from allrice_employee_memory_operations op
      join allrice_memories m on m.id=op.memory_id and m.organization_id=op.organization_id
        and m.workspace_id=op.workspace_id and m.owner_id=op.owner_id and m.instance_id=op.instance_id
      join allrice_memory_revisions r on r.memory_id=m.id and r.organization_id=m.organization_id
        and r.workspace_id=m.workspace_id and r.revision=1 and r.trust_level='derived'
        and r.changed_by=op.owner_id and r.summary is not null
      where op.operation_key=any(${[...new Set(candidates.map(({ key }) => key))]}::text[])
        and op.organization_id=${scope.organizationId} and op.workspace_id=${scope.workspaceId}
        and op.owner_id=${scope.ownerId} and op.instance_id=${scope.instanceId}
        and m.metadata->>'operationKey'=op.operation_key
        and op.operation in ('create','correct') and op.response->>'status'='applied'
        and op.response->>'revision'='1'
        and (m.revision=1 or ((select count(*) from allrice_memory_revisions history
          where history.memory_id=m.id and history.revision<=m.revision)=m.revision and not exists (
          select 1 from allrice_memory_revisions later
          where later.memory_id=m.id and later.revision>1 and later.revision<=m.revision
            and (later.changed_by<>m.owner_id or (
              not (m.archived_at is not null and later.revision=m.revision)
              and not exists (
                select 1 from allrice_employee_memory_operations correction
                where correction.organization_id=m.organization_id and correction.workspace_id=m.workspace_id
                  and correction.owner_id=m.owner_id and correction.instance_id=m.instance_id
                  and correction.memory_id=m.id and correction.operation='correct'
                  and correction.response->>'revision'=later.revision::text
                  and correction.response->>'version' is distinct from '3'
              )
            ))
        )))`;
    const byKey = new Map(applied.map((row) => [row.operation_key, row]));
    const allowed = new Set<string>();
    for (const { id, stored, key } of candidates) {
      const record = byRef.get(stored.nativeCall.callRef);
      const operation = byKey.get(key);
      if (!record || !operation || operation.memory_id !== id) continue;
      const { binding, nativeOwnerRef, nativeProfileRef } = project(record, {
        scope: expectedScope,
      });
      const human = observedHuman(record.call);
      if (
        stored.threadId === binding.threadId &&
        stored.b === binding.b &&
        stored.executionBoundaryRef === binding.executionBoundaryRef &&
        stored.rootOriginRef === binding.rootOriginRef &&
        isDeepStrictEqual(stored.nativeCall, binding.nativeCall) &&
        stored.sourceRef ===
          runtimePolicyDigest(record.call.tool.human.occurrence) &&
        stored.nativeOwnerRef === nativeOwnerRef &&
        stored.nativeProfileRef === nativeProfileRef &&
        stored.kind === human.kind &&
        stored.proof.version === human.proofVersion &&
        stored.proof.digest === human.proofDigest
      ) {
        if (
          stored.nativeCall.toolVersion === nativeMemoryRememberVersion &&
          (!record.call.tool.memoryFact ||
            record.call.tool.memoryFact.actionDigest !==
              operation.response.nativeFactDigest ||
            operation.response.originalPairDigest !==
              memoryPairDigest(operation))
        )
          continue;
        try {
          verifyReceipt(
            scope,
            key,
            operation.request_digest,
            operation.response,
            runtimePolicyDigest(stored),
          );
          allowed.add(id);
        } catch (error) {
          if (!(
            error instanceof EmployeeMemoryConflict ||
            error instanceof RuntimePolicyError
          ))
            throw error;
        }
      }
    }
    return { allowed };
  };
}
export async function readWorkflowStoredMemorySource(
  tx: Sql | TransactionSql,
  context: RequestContext,
  authority: SourceAuthority,
  selector: StoredHumanSourceSelectorProjection,
  signal: AbortSignal,
) {
  if (!isDeepStrictEqual(selector.scope, authority.scope)) return deny();
  const evidence = await readLockedNativeMemoryExecutionEvidence(
    tx,
    context,
    { ...authority.identity, threadId: selector.threadId },
    {
      mode: 'stored-call',
      runId: selector.b,
      nativeRequestRef: selector.nativeCall.callRef,
    },
    signal,
  );
  return source(evidence, authority);
}

function checkRoot(evidence: Evidence, root: NativeMemoryRootObservation) {
  const o = evidence.original;
  if (
    o.b !== root.runId ||
    o.threadId !== root.threadId ||
    o.employeeInstanceId !== root.employeeInstanceId ||
    o.originalRequestId !== root.originalPromptRequestId ||
    o.human.occurrence.turn !== root.originalTurn ||
    o.rootSessionRef !== root.rootNativeSessionRef ||
    o.nativeOwnerRef !== root.nativeOwnerRef ||
    o.nativeProfileRef !== root.nativeProfileRef ||
    o.moduleConfigRevisionRef !== root.moduleConfigRevisionRef ||
    o.vm.vmId !== root.vm.vmId ||
    o.vm.instanceId !== root.vm.instanceId ||
    o.vm.leaseEpoch !== root.vm.leaseEpoch
  )
    deny();
}

function checkCall(evidence: Evidence, expected: NativeMemoryToolObservation) {
  const call = evidence.call;
  if (
    !call ||
    evidence.nativeRequestRef !== expected.nativeRequestRef ||
    call.executionRef !== expected.executionRef ||
    call.tool.executionSessionRef !== expected.nativeSessionRef ||
    call.tool.executionParentRef !== expected.parentSessionRef ||
    call.tool.callId !== expected.callRef ||
    call.tool.name !== 'mcp__allrice__' + expected.toolId ||
    call.tool.dispatch.version !== expected.toolVersion ||
    !isDeepStrictEqual(observedHuman(call), expected.humanSource)
  )
    deny();
}

export function workflowMemoryRuntime(
  expected?:
    | { root: NativeMemoryRootObservation; dispatch?: true }
    | { call: NativeMemoryToolObservation }
    | { receipt: true },
): MemoryRuntimeAssembly {
  // Only the management reader can use Web policy. Original execution
  // provenance still comes from the sealed call, never the reading process.
  const receipt = expected !== undefined && 'receipt' in expected;
  return {
    async current(context, target, signal) {
      // Only the external build verification precedes the
      // transaction. The transaction rechecks the live login, writable role,
      // instance, assignment, session, generation and rollout under locks.
      if (!target.threadId || !context.sessionId) return deny();
      const modules = ApplicationBuiltinModulesProjectionSchema.parse(
        await readApplicationBuiltinModules(receipt ? 'web' : 'worker'),
      );
      signal.throwIfAborted();
      if (
        (!receipt && !modules.applicationBuild) ||
        modules.builtinModules['employee-memory'] !== true
      )
        return deny();
      return modules;
    },
    async bind(tx, context, target, signal, preflight, deferDenialAudit) {
      if (!target.threadId || !deferDenialAudit) return deny();
      let locked: Authority | undefined;
      let actual: Evidence | undefined;
      function authority() {
        if (!locked) return deny();
        return locked;
      }
      const read = (
        selector: Parameters<typeof readLockedNativeMemoryExecutionEvidence>[3],
      ) => {
        if (receipt && selector.mode !== 'stored-call') return deny();
        return readLockedNativeMemoryExecutionEvidence(
          tx,
          context,
          authority().identity,
          selector,
          signal,
        );
      };
      return {
        async current() {
          if (!preflight || (!receipt && !preflight.applicationBuild))
            return deny();
          locked = await readLockedNativeMemoryAuthority(
            tx,
            context,
            target,
            preflight,
            signal,
            { deferDenialAudit },
          );
          return locked.current;
        },
        async firstContext(selector) {
          if (
            expected === undefined ||
            !('root' in expected) ||
            expected.root.mode !== 'issue'
          )
            return deny();
          const root = expected.root;
          const evidence = await read({
            mode: 'issue',
            runId: root.runId,
            nativeRequestRef: selector.nativeRequestRef,
          });
          checkRoot(evidence, root);
          const module = authority().current.module;
          if (
            module.kind !== 'builtin' ||
            !isDeepStrictEqual(
              evidence.original.applicationBuild,
              module.applicationModules.applicationBuild,
            )
          )
            return deny();
          return project(evidence, authority());
        },
        async stored(selector) {
          const evidence = await read({
            mode:
              expected && 'root' in expected && expected.dispatch
                ? 'dispatch'
                : 'restore',
            runId: selector.b,
          });
          if (expected && 'root' in expected)
            checkRoot(evidence, expected.root);
          return project(evidence, authority());
        },
        async actual(selector) {
          const evidence = await read({
            mode: 'call',
            nativeRequestRef: selector.nativeRequestRef,
          });
          if (expected && 'call' in expected)
            checkCall(evidence, expected.call);
          if (
            evidence.call?.tool.name === 'mcp__allrice__memory_remember' &&
            !authority().storageWrite
          )
            return deny();
          actual = evidence;
          return project(evidence, authority());
        },
        async adopted(selector) {
          if (actual?.nativeRequestRef === selector.nativeCall.callRef)
            return source(actual, authority());
          return source(
            await read({
              mode: 'call',
              nativeRequestRef: selector.nativeCall.callRef,
            }),
            authority(),
          );
        },
        async storedCall(b, nativeRequestRef) {
          const evidence = await read({
            mode: 'stored-call',
            runId: b,
            nativeRequestRef,
          });
          return {
            execution: project(evidence, authority()),
            source: source(evidence, authority()),
          };
        },
        async qualifyStoredSources(rows, roots) {
          const scope = authority().scope;
          const result = await residentNativeSourceQualifier(
            tx,
            {
              organizationId: scope.organizationId,
              workspaceId: scope.workspaceId,
              ownerId: scope.ownerId,
              instanceId: scope.employeeInstanceId,
              employeeId: scope.employeeId,
            },
            true,
          )(rows, roots);
          signal.throwIfAborted();
          return result;
        },
        async storedSource(selector) {
          return readWorkflowStoredMemorySource(
            tx,
            context,
            authority(),
            selector,
            signal,
          );
        },
      };
    },
  };
}

/** Pool lookup supplies only the address of the caller scope. The named
 * authorization reads the exact occurrence again inside its dedicated tx. */
export async function locateNativeMemoryTool(
  context: RequestContext,
  nativeRequestRef: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (context.actor.type !== 'user') return deny();
  const ref = UuidSchema.parse(nativeRequestRef);
  const [row] = await getDatabase()<
    {
      workspace_id: string;
      instance_ref: string | null;
      thread_ref: string | null;
      run_id: string;
    }[]
  >`
    select r.id run_id,r.workspace_id,r.execution_spec->>'employeeInstanceId' as instance_ref,
      r.execution_spec->>'threadId' as thread_ref
    from allrice_run_events e join allrice_runs r on r.id=e.run_id
      and r.organization_id=e.organization_id and r.workspace_id=e.workspace_id
    where e.id=${ref} and r.organization_id=${context.organizationId}
      and r.owner_id=${context.actor.id} and r.visibility='private'
      and (${context.workspaceId}::uuid is null or r.workspace_id=${context.workspaceId}::uuid)
      and e.event_type='harness.native'
      and e.payload->>'source'='dsh-native-execution-evidence-v1'
      and e.payload->>'kind'='memory-tool'
  `;
  signal.throwIfAborted();
  if (!row) return deny();
  return {
    b: UuidSchema.parse(row.run_id),
    workspaceId: UuidSchema.parse(row.workspace_id),
    employeeInstanceId: UuidSchema.parse(row.instance_ref),
    threadId: UuidSchema.parse(row.thread_ref),
    nativeRequestRef: ref,
    module: { kind: 'builtin' as const, moduleId: 'employee-memory' as const },
  };
}
