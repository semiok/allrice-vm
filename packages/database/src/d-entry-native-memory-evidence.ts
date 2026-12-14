import { parseOriginRow } from './d-entry-employee-session.ts';
import { projectPin } from './d-entry-native-root.ts';
import {
  dEntryBusinessRootDigest,
  projectDEntryBusinessMemoryRoot,
} from './d-entry-business-authority.ts';
/** Workflow-owned reads for the memory owner's existing caller transaction.
 * Current principal, employee and rollout locks must already be held there. */
import { isDeepStrictEqual } from 'node:util';
import type { Sql, TransactionSql } from 'postgres';
import {
  ApplicationBuiltinModulesProjectionSchema,
  DEntryIdentitySchema,
  NativeMemoryFactProofSchema,
  UuidSchema,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import { z } from 'zod';
import { DataAccessError } from './data.ts';
import { assertDEntryCutoverAdmission } from './d-entry-account-cutover.ts';
import { readLockedDEntryNativeRootPin } from './d-entry-native-root.ts';
import { readLockedDEntryTaskModelAdmission } from './d-entry-task-queue.ts';
import { managedToolDeclarations } from './d-entry-tool-operation-claim.ts';

const source = 'dsh-native-execution-evidence-v1';
const proofVersion = 'dsh-adopted-text-v1';
const text = z.string().min(1).max(512);
const number = z.number().int().nonnegative();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const adopted = z
  .object({
    kind: z.enum(['ordinary-human-message', 'adopted-steering']),
    occurrence: z
      .object({
        sessionId: text,
        parentSessionId: text.optional(),
        requestId: text,
        scopeId: UuidSchema,
        messageId: text,
        turn: number,
      })
      .strict(),
    sequence: number,
    digest,
  })
  .strict();
const model = z.object({ provider: text, model: text, digest }).strict();
const vm = z
  .object({
    vmId: UuidSchema,
    personId: UuidSchema,
    organizationId: UuidSchema,
    instanceId: UuidSchema,
    leaseEpoch: z.number().int().positive(),
  })
  .strict();
const originSchema = z
  .object({
    source: z.literal(source),
    kind: z.literal('origin'),
    b: UuidSchema,
    originalExecutionId: UuidSchema,
    originalRequestId: text,
    human: adopted,
    rootOriginRef: digest,
    rootSessionRef: text,
    nativeOwnerRef: text,
    nativeProfileRef: text,
    applicationBuild:
      ApplicationBuiltinModulesProjectionSchema.shape.applicationBuild.unwrap(),
    moduleConfigRevisionRef: digest,
    adoptedModelConfiguration: model,
    employeeInstanceId: UuidSchema,
    employeeRelease: UuidSchema,
    employeeRevision: z.number().int().positive(),
    threadId: UuidSchema,
    vm,
  })
  .strict();
const requestSchema = z
  .object({
    source: z.literal(source),
    kind: z.literal('request'),
    b: UuidSchema,
    executionId: UuidSchema,
    gatewayCallId: UuidSchema,
    nativeAttemptId: text,
    nativeCursor: number,
    turn: number,
    adoptedModelConfiguration: model,
    contributingRequestIds: z.array(text),
    human: adopted,
    managedTools: managedToolDeclarations.optional(),
  })
  .strict();
const toolSchema = z
  .object({
    source: z.literal(source),
    kind: z.literal('memory-tool'),
    b: UuidSchema,
    executionId: UuidSchema,
    executionRef: text,
    proofVersion: z.literal(proofVersion),
    tool: z
      .object({
        attemptId: text,
        assistantSequence: number,
        sequence: number,
        callId: text,
        name: z.enum([
          'mcp__allrice__memory_read',
          'mcp__allrice__memory_remember',
        ]),
        executionSessionRef: text,
        executionParentRef: text.nullable(),
        dispatch: z
          .object({ kind: z.literal('sealed-handler'), version: text })
          .strict(),
        human: adopted,
        memoryFact: NativeMemoryFactProofSchema.optional(),
      })
      .strict(),
  })
  .strict();
export type NativeMemoryEvidenceSelection =
  | { mode: 'issue'; runId: string; nativeRequestRef: string }
  | { mode: 'restore'; runId: string }
  | { mode: 'dispatch'; runId: string }
  | { mode: 'call'; nativeRequestRef: string }
  | { mode: 'stored-call'; runId: string; nativeRequestRef: string };

const deny = (): never => {
  throw new DataAccessError('authorization_denied');
};
function requireOne<T>(rows: T[]): T {
  if (rows.length !== 1) return deny();
  return rows[0]!;
}

type MemoryEvent = {
  id: string;
  event_type: string;
  payload: Record<string, unknown>;
};
function memoryAttempt(
  events: MemoryEvent[],
  original: z.infer<typeof originSchema>,
  b: string,
  id: string,
  sessionId: string,
  parentSessionId: string | null,
) {
  const req = requestSchema.parse(
    requireOne(
      events.filter(
        (e) =>
          e.event_type === 'harness.native' &&
          e.payload.kind === 'request' &&
          e.payload.executionId === id,
      ),
    ).payload,
  );
  const step = requireOne(
    events.filter((e) => e.id === id && e.event_type === 'step.started'),
  ).payload;
  const fields = {
    source: 'dsh-native-attempt',
    kind: 'assistant',
    sessionId,
    parentSessionId,
    profile: original.nativeProfileRef,
    nativeInstanceId: original.nativeOwnerRef,
    vmInstanceId: original.vm.instanceId,
    leaseEpoch: original.vm.leaseEpoch,
    cursor: req.nativeCursor,
    turn: req.turn,
    attemptId: req.nativeAttemptId,
    contributingRequestIds: req.contributingRequestIds,
  };
  if (
    Object.entries(fields).some(([k, v]) => !isDeepStrictEqual(step[k], v)) ||
    req.b !== b ||
    req.human.occurrence.turn !== req.turn ||
    req.human.sequence > req.nativeCursor ||
    !req.contributingRequestIds.includes(req.human.occurrence.requestId)
  )
    return deny();
  return req;
}

export async function readLockedNativeMemoryExecutionEvidence(
  tx: Sql | TransactionSql,
  context: RequestContext,
  identity: DEntryIdentity,
  selection: NativeMemoryEvidenceSelection,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  identity = DEntryIdentitySchema.parse(identity);
  const {
    organizationId,
    workspaceId,
    personId,
    threadId,
    employeeInstanceId,
  } = identity;
  if (
    !threadId ||
    context.actor.type !== 'user' ||
    context.actor.id.toLowerCase() !== personId ||
    context.organizationId.toLowerCase() !== organizationId ||
    (context.workspaceId !== null &&
      context.workspaceId.toLowerCase() !== workspaceId)
  )
    return deny();
  const nativeRef =
    selection.mode === 'restore' || selection.mode === 'dispatch'
      ? null
      : UuidSchema.parse(selection.nativeRequestRef);
  // The tool, original prompt and account binding are immutable. Read the
  // scoped tuple once. Liveness and Run admission are still locked below.
  const fromTool =
    selection.mode === 'call' || selection.mode === 'stored-call';
  const lookup = fromTool
    ? tx`select run_id,payload from allrice_run_events where id=${nativeRef}
    and organization_id=${organizationId} and workspace_id=${workspaceId}
    and event_type='harness.native' and payload @> ${tx.json({ source, kind: 'memory-tool' })}`
    : tx`select ${UuidSchema.parse(selection.runId)}::uuid run_id,null::jsonb payload`;
  const {
    run_id: runId,
    tool: toolPayload,
    origin,
    business,
    binding,
  } = requireOne(
    await tx<
      {
        run_id: string;
        tool: unknown;
        origin: unknown;
        business: Parameters<typeof projectDEntryBusinessMemoryRoot>[1];
        binding: Parameters<typeof parseOriginRow>[0] | null;
      }[]
    >`
    select r.id run_id,c.payload tool,o.payload origin,b.origin business,
      to_jsonb(d)||jsonb_build_object('employee_revision',p.employee_revision,'employee_version_id',p.employee_version_id) binding
    from (${lookup}) c join allrice_runs r on r.id=c.run_id
    join allrice_run_events o on o.run_id=r.id and o.organization_id=r.organization_id and o.workspace_id=r.workspace_id
      and o.event_type='harness.native' and o.payload @> ${tx.json({ source, kind: 'origin' })}
    left join allrice_d_entry_business_run_origins b on b.run_id=r.id
    left join allrice_d_entry_employee_sessions d on d.vm_id=(b.origin#>>'{employee,session,vmId}')::uuid
      and d.native_session_id=b.origin#>>'{employee,rootNativeSessionId}' and d.person_id=r.owner_id
      and d.organization_id=r.organization_id and d.workspace_id=r.workspace_id and d.employee_instance_id=${employeeInstanceId}
    left join allrice_d_entry_employee_presets p on p.id=d.preset_id
    where r.organization_id=${organizationId} and r.workspace_id=${workspaceId} and r.owner_id=${personId}
    limit 2`,
  );
  if (
    selection.mode === 'stored-call' &&
    UuidSchema.parse(selection.runId) !== runId
  )
    return deny();
  const accountPin = projectDEntryBusinessMemoryRoot(
    identity,
    business,
    binding && parseOriginRow(binding).binding,
  );
  const pin = accountPin ?? (await readLockedDEntryNativeRootPin(tx, identity));
  if (!pin) return deny();
  const live =
    selection.mode === 'issue' ||
    selection.mode === 'call' ||
    (selection.mode === 'dispatch' && accountPin !== null);
  if (live && accountPin) {
    await tx`set local lock_timeout = '500ms'`;
    await assertDEntryCutoverAdmission(tx, 'account');
  }
  const currentVm = live
    ? requireOne(
        await tx<{ instance_id: string; lease_epoch: string }[]>`
        select instance_id, lease_epoch::text from person_virtual_machines
        where vm_id=${pin.vmId} and organization_id=${organizationId}
          and person_id=${personId} and phase='running'
          and (${accountPin === null} or (disk_retained and lease_owner is null))
        for share
      `,
      )
    : null;
  signal.throwIfAborted();

  const original = originSchema.parse(origin);
  const human = original.human;
  const originOccurrence = human.occurrence;
  if (
    original.b !== runId ||
    original.threadId !== threadId ||
    original.employeeInstanceId !== employeeInstanceId ||
    original.vm.vmId !== pin.vmId ||
    original.vm.personId !== personId ||
    original.vm.organizationId !== organizationId ||
    original.rootOriginRef !== pin.rootOriginDigest ||
    original.rootSessionRef !== pin.rootNativeSessionId ||
    human.kind !== 'ordinary-human-message' ||
    originOccurrence.sessionId !== original.rootSessionRef ||
    originOccurrence.parentSessionId !== undefined ||
    originOccurrence.requestId !== original.originalRequestId ||
    (selection.mode === 'issue' && nativeRef !== original.originalExecutionId)
  )
    return deny();
  // Root and caller authority are locked through outer commit. Live issuance
  // additionally requires the same VM generation. Stored index recovery is
  // inert and may read the original B after its VM has stopped.
  if (
    currentVm &&
    (identity.employeeVersionId !== original.employeeRelease ||
      identity.employeeRevision !== original.employeeRevision ||
      currentVm.instance_id !== original.vm.instanceId ||
      currentVm.lease_epoch !== String(original.vm.leaseEpoch))
  )
    return deny();

  // The same running VM can have a replacement account DSH job. Live memory
  // operations must join the job that adopted the prompt. Stored candidates
  // remain reviewable after that job has stopped.
  if (currentVm && accountPin) {
    // Take Host and task locks before the Run, in the same order as A5
    // attempt attribution. A short A4 reservation may already own the Host.
    const [host] = await tx<
      { generation: string }[]
    >`select generation from allrice_d_entry_account_hosts
      where person_id=${personId} and organization_id=${organizationId}
        and vm_id=${pin.vmId} and instance_id=${original.vm.instanceId}
        and lease_epoch=${original.vm.leaseEpoch} and phase='running'
        and job_id=${original.nativeOwnerRef} for share`;
    if (!host) return deny();
    const accepted = await readLockedDEntryTaskModelAdmission(
      tx,
      { ...original.vm, generation: host.generation },
      accountPin.session,
      'prompt',
      originOccurrence.messageId,
      human.sequence,
    );
    if (
      accepted?.id !== runId ||
      accepted.request_id !== original.originalRequestId ||
      accepted.login_session_id !== context.sessionId ||
      accepted.native_operation !== 'dispatch'
    )
      return deny();
  }

  const run = requireOne(
    await tx<{ id: string }[]>`
    select id from allrice_runs
    where id=${runId} and organization_id=${organizationId} and workspace_id=${workspaceId}
      and owner_id=${personId} and visibility='private'
      and execution_spec @> ${tx.json({
        source: 'dsh-native-prompt',
        generation: '4.0',
        threadId,
        employeeInstanceId,
        personId,
        vmId: pin.vmId,
        rootSessionId: pin.rootNativeSessionId,
        employeeRelease: original.employeeRelease,
        adapterId: original.nativeProfileRef,
        nativeRequestId: original.originalRequestId,
        ...(live && {
          loginSessionId: context.sessionId,
        }),
      })}
      and (execution_spec->>'forkedFromNativeSessionId') is not distinct from ${pin.forkedFromNativeSessionId ?? null}::text
      and (${!live} or state='running')
    for share
  `,
  );
  const persistedTool = fromTool ? toolSchema.parse(toolPayload) : null;
  const ids = [
    ...new Set([
      original.originalExecutionId,
      ...(persistedTool ? [persistedTool.executionId] : []),
    ]),
  ];
  // At most two request/step pairs and one root. A sixth row means a duplicate.
  const events = await tx<MemoryEvent[]>`
    select id,event_type,payload from allrice_run_events
    where run_id=${run.id} and organization_id=${organizationId} and workspace_id=${workspaceId}
      and ((event_type='harness.native' and payload->>'source'=${source}
        and ((payload->>'kind'='request' and payload->>'executionId'=any(${ids}::text[]))
          or (${!!persistedTool} and payload @> ${tx.json({ source, kind: 'memory-root', b: run.id })})))
        or (event_type='step.started' and id=any(${ids}::uuid[])))
    limit 6`;
  const first = memoryAttempt(
    events,
    original,
    run.id,
    original.originalExecutionId,
    original.rootSessionRef,
    null,
  );
  if (
    !isDeepStrictEqual(first.human, human) ||
    !isDeepStrictEqual(
      first.adoptedModelConfiguration,
      original.adoptedModelConfiguration,
    )
  )
    return deny();
  if (persistedTool) {
    const tool = persistedTool.tool;
    const request =
      persistedTool.executionId === first.executionId &&
      tool.executionSessionRef === original.rootSessionRef &&
      tool.executionParentRef === null
        ? first
        : memoryAttempt(
            events,
            original,
            run.id,
            persistedTool.executionId,
            tool.executionSessionRef,
            tool.executionParentRef,
          );
    const roots = events.filter(
      (e) =>
        e.event_type === 'harness.native' &&
        e.payload.kind === 'memory-root' &&
        e.payload.b === run.id,
    );
    if (
      persistedTool.b !== run.id ||
      requireOne(roots).payload.executionRef !== persistedTool.executionRef ||
      tool.attemptId !== request.nativeAttemptId ||
      tool.assistantSequence <= request.nativeCursor ||
      tool.sequence <= tool.assistantSequence ||
      !isDeepStrictEqual(tool.human, request.human) ||
      tool.human.occurrence.sessionId !== original.rootSessionRef ||
      tool.human.occurrence.parentSessionId !== undefined
    )
      return deny();
  }
  signal.throwIfAborted();
  return { original, first, nativeRequestRef: nativeRef, call: persistedTool };
}

// Historical disclosure has no VM liveness requirement. The caller has locked all
// source sessions in one batch. Fetch both attempts and the original call
// by their persisted keys. Never fetch chat text or replay an execution.
export async function readStoredMemoryEvidenceBatch(
  tx: Sql | TransactionSql,
  identity: Pick<
    DEntryIdentity,
    'organizationId' | 'workspaceId' | 'personId' | 'employeeInstanceId'
  >,
  selectors: { threadId: string; b: string; nativeCall: { callRef: string } }[],
  roots: ReadonlyMap<string, unknown>,
  lock = true,
) {
  selectors = selectors.filter(
    ({ threadId, nativeCall }) =>
      roots.has(threadId) && UuidSchema.safeParse(nativeCall.callRef).success,
  );
  if (!selectors.length) return [];
  const { organizationId, workspaceId, personId, employeeInstanceId } =
    identity;
  const rows = await tx<
    {
      ref: string;
      run_id: string;
      spec: Record<string, unknown>;
      business: {
        source: { kind: string };
        employee: { session: unknown; rootNativeSessionId: string };
      } | null;
      binding: Parameters<typeof parseOriginRow>[0] | null;
      tool: unknown;
      events: MemoryEvent[] | null;
    }[]
  >`
 select c.id ref,r.id run_id,r.execution_spec spec,b.origin business,c.payload tool,
 to_jsonb(d)||jsonb_build_object('employee_revision',p.employee_revision,'employee_version_id',p.employee_version_id) binding,
 (select jsonb_agg(jsonb_build_object('id',e.id,'event_type',e.event_type,'payload',e.payload)) from allrice_run_events e
 where e.run_id=r.id and e.organization_id=r.organization_id and e.workspace_id=r.workspace_id
 and ((e.event_type='harness.native' and e.payload->>'source'=${source} and
 (e.payload->>'kind' in ('origin','memory-root') or (e.payload->>'kind'='request' and e.payload->>'executionId' in (c.payload->>'executionId',o.payload->>'originalExecutionId'))))
 or (e.event_type='step.started' and e.id in (
   case when pg_input_is_valid(c.payload->>'executionId','uuid') then (c.payload->>'executionId')::uuid end,
   case when pg_input_is_valid(o.payload->>'originalExecutionId','uuid') then (o.payload->>'originalExecutionId')::uuid end
 )))) events
 from allrice_run_events c join allrice_runs r on r.id=c.run_id and c.organization_id=r.organization_id and c.workspace_id=r.workspace_id
 join allrice_run_events o on o.run_id=r.id and o.event_type='harness.native' and o.payload @> ${tx.json({ source, kind: 'origin' })}
 left join allrice_d_entry_business_run_origins b on b.run_id=r.id
 left join allrice_d_entry_employee_sessions d on d.vm_id=(
   case when pg_input_is_valid(b.origin#>>'{employee,session,vmId}','uuid')
     then (b.origin#>>'{employee,session,vmId}')::uuid end
 ) and d.native_session_id=b.origin#>>'{employee,rootNativeSessionId}' and d.person_id=r.owner_id and d.organization_id=r.organization_id and d.workspace_id=r.workspace_id and d.employee_instance_id=${employeeInstanceId}
 left join allrice_d_entry_employee_presets p on p.id=d.preset_id
 where c.id=any(${selectors.map((x) => x.nativeCall.callRef)}::uuid[]) and c.event_type='harness.native'
 and r.organization_id=${organizationId} and r.workspace_id=${workspaceId} and r.owner_id=${personId} and r.visibility='private'
 order by r.id ${lock ? tx`for share of r` : tx``}`;
  const byCall = new Map(rows.map((row) => [row.ref, row]));
  return selectors.flatMap(({ threadId, b, nativeCall }) => {
    const row = byCall.get(nativeCall.callRef);
    if (!row?.events || row.run_id !== b || !roots.has(threadId)) return [];
    try {
      const { business, events, spec } = row;
      const original = originSchema.parse(
        requireOne(events.filter((e) => e.payload.kind === 'origin')).payload,
      );
      const call = toolSchema.parse(row.tool);
      const account =
        business && row.binding && parseOriginRow(row.binding).binding;
      if (
        business &&
        (!account ||
          business.source?.kind !== 'human' ||
          account.threadId !== threadId ||
          account.nativeSessionId !== business.employee?.rootNativeSessionId ||
          !isDeepStrictEqual(account, business.employee?.session))
      )
        return deny();
      const pin = account
        ? {
            vmId: account.vmId,
            rootNativeSessionId: account.nativeSessionId,
            rootOriginDigest: dEntryBusinessRootDigest(account),
            forkedFromNativeSessionId: undefined,
          }
        : projectPin(roots.get(threadId), { ...identity, threadId });
      const { tool } = call;
      const h = original.human;
      const expected = {
        source: 'dsh-native-prompt',
        generation: '4.0',
        threadId,
        employeeInstanceId,
        personId,
        vmId: pin.vmId,
        rootSessionId: pin.rootNativeSessionId,
        employeeRelease: original.employeeRelease,
        adapterId: original.nativeProfileRef,
        nativeRequestId: original.originalRequestId,
      };
      if (
        !spec ||
        Object.entries(expected).some(([k, v]) => spec[k] !== v) ||
        (spec.forkedFromNativeSessionId ?? null) !==
          (pin.forkedFromNativeSessionId ?? null) ||
        original.b !== b ||
        original.threadId !== threadId ||
        original.employeeInstanceId !== employeeInstanceId ||
        original.vm.vmId !== pin.vmId ||
        original.vm.personId !== personId ||
        original.vm.organizationId !== organizationId ||
        original.rootOriginRef !== pin.rootOriginDigest ||
        original.rootSessionRef !== pin.rootNativeSessionId ||
        h.kind !== 'ordinary-human-message' ||
        h.occurrence.sessionId !== original.rootSessionRef ||
        h.occurrence.parentSessionId !== undefined ||
        h.occurrence.requestId !== original.originalRequestId
      )
        return deny();
      const first = memoryAttempt(
        events,
        original,
        b,
        original.originalExecutionId,
        original.rootSessionRef,
        null,
      );
      const request = memoryAttempt(
        events,
        original,
        b,
        call.executionId,
        tool.executionSessionRef,
        tool.executionParentRef,
      );
      if (
        !isDeepStrictEqual(first.human, h) ||
        !isDeepStrictEqual(
          first.adoptedModelConfiguration,
          original.adoptedModelConfiguration,
        ) ||
        call.b !== b ||
        requireOne(
          events.filter(
            (e) => e.payload.kind === 'memory-root' && e.payload.b === b,
          ),
        ).payload.executionRef !== call.executionRef ||
        tool.attemptId !== request.nativeAttemptId ||
        tool.assistantSequence <= request.nativeCursor ||
        tool.sequence <= tool.assistantSequence ||
        !isDeepStrictEqual(tool.human, request.human) ||
        tool.human.occurrence.sessionId !== original.rootSessionRef ||
        tool.human.occurrence.parentSessionId !== undefined ||
        tool.executionSessionRef !== original.rootSessionRef ||
        tool.executionParentRef !== null ||
        tool.name !== 'mcp__allrice__memory_remember'
      )
        return deny();
      return [{ original, first, call, nativeRequestRef: row.ref }];
    } catch (error) {
      // An invalid retained row cannot provision a new pin. Callers with an
      // already sealed pin still require an exact match and fail closed.
      if (error instanceof z.ZodError || error instanceof DataAccessError)
        return [];
      throw error;
    }
  });
}
