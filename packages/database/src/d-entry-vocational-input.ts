import { createHash } from 'node:crypto';
import {
  StorageObjectSchema,
  makeObjectKey,
  localFileMediaType,
  type StoragePort,
} from '@allrice/contracts';
import type { TransactionSql } from 'postgres';
import { cloudStableId } from './cloud-execution.ts';
import { getDatabase } from './core/client.ts';
import { withDedicatedCallerWriter } from './business-runtime/caller-transaction.ts';
import { lockWorkspaceStorageQuota } from './core/storage-quota.ts';
import {
  promoteDEntryToolStorageBatch,
  reserveDEntryToolStorageBatch,
  writeDEntryToolStorage,
} from './d-entry-tool-storage.ts';
import type { DEntryToolOperationClaim } from './d-entry-tool-operation-claim.ts';
import { assertDEntryAccountHostWriter } from './d-entry-account-host.ts';
import { readDEntryLoginDispatchDeadlines } from './d-entry-account-model-selection.ts';
import {
  readAdmittedSteers,
  readSteeredInto,
} from './d-entry-task-queue/steer.ts';
import type { Row } from './d-entry-task-queue/types.ts';
import { RuntimePolicyError } from './runtime-policy-digest.ts';

export const vocationalInputSource = 'dsh-native-vocational-attachment-v1';
const nativeTextMediaTypes = new Map([
  ['tsv', 'text/tab-separated-values'],
  ['yaml', 'text/yaml'],
  ['yml', 'text/yaml'],
]);
const unavailable = () =>
  new RuntimePolicyError('d_entry_vocational_input_unavailable');
type Authority = Pick<
  DEntryToolOperationClaim,
  | 'session'
  | 'taskId'
  | 'taskClaimId'
  | 'instanceId'
  | 'leaseEpoch'
  | 'generation'
>;
type InputProof = {
  rootMessageId: string;
  steer?: { taskId: string; scopeId: string; messageId: string };
  logins?: readonly string[];
};

/** Host preflight borrows from the main pool before it joins this transaction. */
export async function withDEntryVocationalInputTransaction<T>(
  work: (tx: TransactionSql, active: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  db = getDatabase(),
) {
  return withDedicatedCallerWriter(db, signal, work);
}

export async function lockDEntryVocationalInputSkills(
  tx: TransactionSql,
  organizationId: string,
) {
  // Skill disable/uninstall holds this lock exclusively. Bound the queue
  // so a stalled catalog write cannot indefinitely hold model admission.
  const [current] = await tx<{ timeout: string }[]>`
    select current_setting('lock_timeout') timeout`;
  await tx`select set_config('lock_timeout', '2000ms', true)`;
  await tx`select pg_advisory_xact_lock_shared(hashtextextended(${'employee-content:' + organizationId}, 0))`;
  await tx`select set_config('lock_timeout', ${current!.timeout}, true)`;
}

/** Carry exact native attachments into the Run under its original authority. */
export async function publishDEntryVocationalInputs(
  {
    session,
    taskId,
    taskClaimId,
    instanceId,
    leaseEpoch,
    generation,
    runId,
    humanKind,
    scopeId,
    messageId,
    requestId,
    files,
    signal,
  }: Authority & {
    runId: string;
    humanKind: 'ordinary-human-message' | 'adopted-steering';
    scopeId: string;
    messageId: string;
    requestId: string;
    files: readonly { name: string; checksum: string; data: string }[];
    signal: AbortSignal;
  },
  storage: StoragePort,
  authorize: (
    tx: TransactionSql,
    signal: AbortSignal,
    work: () => Promise<void>,
  ) => Promise<void>,
  db = getDatabase(),
) {
  const {
    organizationId,
    workspaceId,
    personId,
    threadId,
    nativeSessionId,
    employeeInstanceId,
    vmId,
  } = session;
  const maximumBytes = 20 * 1024 * 1024;
  if (
    files.length < 1 ||
    files.length > 16 ||
    new Set(files.map(({ checksum }) => checksum)).size !== files.length
  )
    throw unavailable();
  let remaining = maximumBytes;
  const inputs = files.map(({ name, checksum, data }) => {
    const bytes = Buffer.from(data, 'base64');
    if (
      !name ||
      name.length > 124 ||
      [...name].some(
        (character) =>
          character.charCodeAt(0) < 32 ||
          character === '/' ||
          character === '\\',
      ) ||
      !bytes.length ||
      bytes.length > remaining ||
      bytes.toString('base64') !== data ||
      'sha256:' + createHash('sha256').update(bytes).digest('hex') !== checksum
    )
      throw unavailable();
    remaining -= bytes.length;
    const id = cloudStableId(
      JSON.stringify([
        vocationalInputSource,
        runId,
        taskId,
        messageId,
        checksum,
      ]),
    );
    const object = StorageObjectSchema.parse({
      id,
      organizationId,
      workspaceId,
      ownerId: personId,
      checksum,
      sizeBytes: bytes.length,
      key: makeObjectKey({
        organizationId,
        workspaceId,
        ownerId: personId,
        category: 'uploads',
        objectId: id,
      }),
      mediaType:
        nativeTextMediaTypes.get(name.toLowerCase().split('.').at(-1) ?? '') ??
        localFileMediaType(name),
      immutable: true,
      deletedAt: null,
      retentionUntil: null,
    });
    return { object, bytes, name };
  });
  async function lockInput(tx: TransactionSql): Promise<InputProof> {
    const queueScope = tx`source='prompt' and native_receipt_id is not null
      and organization_id=${organizationId} and workspace_id=${workspaceId} and person_id=${personId}
      and employee_instance_id=${employeeInstanceId} and thread_id=${threadId}
      and vm_id=${vmId} and native_session_id=${nativeSessionId}`;
    if (humanKind === 'ordinary-human-message') {
      const [root] = await tx`select id from allrice_d_entry_task_queue
        where id=${taskId} and claim_id=${taskClaimId} and state='running'
          and native_message_id=${messageId} and request_id=${requestId}
          and ${queueScope} for share`;
      if (!root) throw unavailable();
      return { rootMessageId: messageId };
    }
    if (humanKind !== 'adopted-steering') throw unavailable();
    await assertDEntryAccountHostWriter(
      tx,
      { organizationId, personId, vmId, instanceId, leaseEpoch, generation },
      true,
    );
    const findSteer = (input: Row['input']) => {
      const matches = readAdmittedSteers(input).filter(
        (steer) => steer.requestId === requestId && steer.scopeId === scopeId,
      );
      const [match] = matches;
      return matches.length === 1 && match?.taskId !== taskId
        ? match
        : undefined;
    };
    // Discover the candidate primary key without taking the root lock first.
    // Recheck the admission after pinning both rows in the A4 writer's order.
    const [candidate] = await tx<Pick<Row, 'input'>[]>`
      select input from allrice_d_entry_task_queue
      where id=${taskId} and claim_id=${taskClaimId} and state='running' and ${queueScope}`;
    const steerId = candidate && findSteer(candidate.input)?.taskId;
    if (!steerId) throw unavailable();
    const locked = await tx<
      Pick<
        Row,
        | 'id'
        | 'input'
        | 'state'
        | 'claim_id'
        | 'request_id'
        | 'native_attempt_id'
        | 'native_message_id'
        | 'native_cursor'
        | 'login_session_id'
      >[]
    >`select id,input,state,claim_id,request_id,native_attempt_id,native_message_id,native_cursor,login_session_id
      from allrice_d_entry_task_queue
      where id in ${tx([taskId, steerId])} and ${queueScope}
      order by id for share`;
    const root = locked.find(({ id }) => id === taskId);
    const steer = locked.find(({ id }) => id === steerId);
    const admitted = root && findSteer(root.input);
    const target = steer && readSteeredInto(steer.input);
    if (
      root?.state !== 'running' ||
      root.claim_id !== taskClaimId ||
      !root.login_session_id ||
      !root.native_message_id ||
      admitted?.taskId !== steerId ||
      steer?.state !== 'succeeded' ||
      steer.request_id !== requestId ||
      steer.native_attempt_id !== scopeId ||
      steer.native_message_id !== messageId ||
      steer.native_cursor === null ||
      target?.taskId !== taskId ||
      target.messageId !== messageId ||
      target.cursor !== Number(steer.native_cursor)
    )
      throw unavailable();

    // A4 keeps the steering actor on the root's admission. The queued row
    // retains the login that originally enqueued it.
    const logins = [
      ...new Set([root.login_session_id, admitted.loginSessionId]),
    ];
    return {
      rootMessageId: root.native_message_id,
      steer: { taskId: steerId, scopeId, messageId },
      logins,
    };
  }
  async function scoped(
    tx: TransactionSql,
    callback: (proof: InputProof) => Promise<void>,
  ) {
    signal.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
    await lockDEntryVocationalInputSkills(tx, organizationId);
    // The business authorizer takes its own root share lock. Pin the Steer
    // pair first so its root and queued rows are acquired in primary-key order.
    const steering =
      humanKind === 'adopted-steering' ? await lockInput(tx) : undefined;
    return authorize(tx, signal, async () => {
      const proof = steering ?? (await lockInput(tx));
      let deadline: number | undefined;
      if (proof.logins) {
        // The business authorizer already holds the user row.
        const deadlines = await readDEntryLoginDispatchDeadlines(
          tx,
          personId,
          proof.logins,
        );
        if (deadlines.size !== proof.logins.length) throw unavailable();
        deadline = Math.min(...deadlines.values());
      }
      const [run] =
        await tx`select id from allrice_runs where id=${runId} and organization_id=${organizationId}
        and workspace_id=${workspaceId} and owner_id=${personId} and visibility='private'
        and state='running' and execution_spec->>'generation'='4.0' for no key update`;
      if (!run || (deadline !== undefined && performance.now() >= deadline))
        throw unavailable();
      await callback(proof);
      signal.throwIfAborted();
      if (deadline !== undefined && performance.now() >= deadline)
        throw unavailable();
    });
  }
  const objects = inputs.map(({ object }) => object);
  await withDEntryVocationalInputTransaction(
    (tx) =>
      scoped(tx, () => reserveDEntryToolStorageBatch(tx, objects, 'uploads')),
    signal,
    db,
  );
  for (const { object, bytes } of inputs)
    await writeDEntryToolStorage(storage, object, bytes, signal);

  await withDEntryVocationalInputTransaction(
    (tx) =>
      scoped(tx, async ({ rootMessageId, steer }) => {
        // Tool readers recognize selected uploads under the Run's root
        // receipt. Preserve the exact occurrence that supplied the bytes too.
        const events = inputs.map(({ object, name }) => ({
          eventId: cloudStableId(vocationalInputSource + ':event:' + object.id),
          name,
          objectId: object.id,
          payload: {
            source: vocationalInputSource,
            taskId,
            messageId: rootMessageId,
            ...(steer && { steer }),
            nativeSessionId,
            employeeInstanceId,
            threadId,
            objectId: object.id,
            checksum: object.checksum,
          },
        }));
        const existing = await tx<{ id: string; matches: boolean }[]>`
        select e.id,(e.run_id=${runId} and e.organization_id=${organizationId}
          and e.workspace_id=${workspaceId} and e.event_type='harness.native'
          and e.payload=r.payload) matches
        from jsonb_to_recordset(${tx.json(events)}::jsonb) as r("eventId" uuid,payload jsonb)
        join allrice_run_events e on e.id=r."eventId"`;
        if (existing.some(({ matches }) => !matches)) throw unavailable();
        const published = new Set(existing.map(({ id }) => id));
        const pending = events.filter(({ eventId }) => !published.has(eventId));
        if (!pending.length) return;
        const pendingIds = new Set(pending.map(({ objectId }) => objectId));
        await promoteDEntryToolStorageBatch(
          tx,
          objects.filter(({ id }) => pendingIds.has(id)),
          'uploads',
        );
        const rows = tx.json(pending);
        await tx`insert into allrice_file_references(organization_id,workspace_id,object_id,session_id,owner_id,file_name)
        select ${organizationId},${workspaceId},r."objectId",${threadId},${personId},r.name
        from jsonb_to_recordset(${rows}::jsonb) as r("objectId" uuid,name text)
        order by r."objectId"`;
        await tx`with next_event as (
        select coalesce(max(sequence)+1,0) as sequence from allrice_run_events where run_id=${runId}
      )
      insert into allrice_run_events(id,organization_id,workspace_id,run_id,sequence,event_type,payload)
        select (r.value->>'eventId')::uuid,${organizationId},${workspaceId},${runId},
          next_event.sequence+r.ordinality-1,'harness.native',r.value->'payload'
        from next_event cross join jsonb_array_elements(${rows}::jsonb) with ordinality r
        order by r.ordinality`;
      }),
    signal,
    db,
  );
  return inputs.map(({ object, name }) => ({
    name,
    objectId: object.id,
    checksum: object.checksum,
  }));
}
