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
  'session' | 'taskId' | 'taskClaimId'
>;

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
    runId,
    messageId,
    requestId,
    files,
    signal,
  }: Authority & {
    runId: string;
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
  async function scoped(tx: TransactionSql, callback: () => Promise<void>) {
    signal.throwIfAborted();
    await tx`set local lock_timeout = '500ms'`;
    await lockWorkspaceStorageQuota(tx, organizationId, workspaceId);
    await lockDEntryVocationalInputSkills(tx, organizationId);
    return authorize(tx, signal, async () => {
      const [exact] = await tx`select id from allrice_d_entry_task_queue
        where id=${taskId} and claim_id=${taskClaimId} and native_message_id=${messageId}
          and request_id=${requestId} and native_receipt_id is not null and source='prompt' and state='running'
          and organization_id=${organizationId} and workspace_id=${workspaceId} and person_id=${personId}
          and employee_instance_id=${employeeInstanceId} and thread_id=${threadId}
          and native_session_id=${nativeSessionId} for share`;
      const [run] =
        await tx`select id from allrice_runs where id=${runId} and organization_id=${organizationId}
        and workspace_id=${workspaceId} and owner_id=${personId} and visibility='private'
        and state='running' and execution_spec->>'generation'='4.0' for no key update`;
      if (!exact || !run) throw unavailable();
      await callback();
      signal.throwIfAborted();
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

  const events = inputs.map(({ object, name }) => ({
    eventId: cloudStableId(vocationalInputSource + ':event:' + object.id),
    name,
    objectId: object.id,
    payload: {
      source: vocationalInputSource,
      taskId,
      messageId,
      nativeSessionId,
      employeeInstanceId,
      threadId,
      objectId: object.id,
      checksum: object.checksum,
    },
  }));
  await withDEntryVocationalInputTransaction(
    (tx) =>
      scoped(tx, async () => {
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
