import { z } from 'zod';
import { UuidSchema } from './common.ts';
import { DEntryIdentitySchema } from './d-entry.ts';
import { decodeEmployeeFileMention } from './employee-file-mention.ts';
import {
  dEntryModelDisclosureProofSchema,
  type modelSourceHistoryProofSchema,
} from './d-entry-model-disclosure-wire.ts';

export type ModelSourceHistoryProof = z.infer<
  ReturnType<typeof modelSourceHistoryProofSchema>
>;

export function readModelDeliverableMention(proof: ModelSourceHistoryProof) {
  if (proof.kind !== 'quote' || !proof.derived) return;
  try {
    const mention = decodeEmployeeFileMention(proof.encoded);
    if (mention?.pin.kind === 'deliverable')
      return { threadId: mention.threadId, pin: mention.pin };
  } catch {
    return;
  }
}

export const DEntryModelDisclosureProofSchema =
  dEntryModelDisclosureProofSchema(z);

export type DEntryModelDisclosureProof = z.infer<
  typeof DEntryModelDisclosureProofSchema
>;

const index = z.int().nonnegative();
const projectionPath = z.union([
  z.tuple([z.enum(['title', 'todos', 'subagent'])]),
  z.tuple([z.literal('turnOutline'), z.enum(['prompt', 'response']), index]),
  z.tuple([z.literal('subagentCatalog'), index]),
  z.tuple([z.literal('userQuestions'), z.enum(['active', 'settled']), index]),
  z.tuple([z.literal('inbox'), z.enum(['next-turn', 'next-step']), index]),
  z.tuple([z.literal('jobs'), z.string()]),
]);
export type DEntryModelProjectionPath = z.infer<typeof projectionPath>;

// Each position names a part of one authenticated native response. Group
// identical proofs so a restored page checks shared history only once.
export const DEntryModelDisclosureSchema = z
  .strictObject({
    sourceNativeSessionId: z.string().min(1),
    proofs: z.array(DEntryModelDisclosureProofSchema).min(1),
    frame: z.int().nonnegative().optional(),
    assistantStream: z.int().nonnegative().optional(),
    projections: z.array(z.tuple([projectionPath, index])).optional(),
    records: z
      .array(z.tuple([z.int().nonnegative(), z.int().nonnegative()]))
      .optional(),
  })
  .refine(
    ({ proofs, frame, assistantStream, projections, records }) =>
      (frame === undefined || frame < proofs.length) &&
      (assistantStream === undefined || assistantStream < proofs.length) &&
      (!projections ||
        projections.every(([, proof]) => proof < proofs.length)) &&
      (records === undefined ||
        records.every(([, index]) => index < proofs.length)),
  );

export type DEntryModelDisclosure = z.infer<typeof DEntryModelDisclosureSchema>;

/** Custody for one decoded Page history response, forwarded internally only. */
export const DEntryPageHistoryPublicationSchema = z
  .strictObject({
    endpoint: z.enum(['session/events', 'session/projections']),
    identity: DEntryIdentitySchema.extend({ threadId: UuidSchema }),
    vmId: UuidSchema,
    instanceId: UuidSchema,
    leaseEpoch: z.int().nonnegative(),
    rootNativeSessionId: z.string().min(1),
    rootOriginDigest: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    rootBindingRef: UuidSchema,
    nativeSessionId: z.string().min(1),
    parentNativeSessionId: z.string().min(1).nullable(),
    modelDisclosure: DEntryModelDisclosureSchema.optional(),
  })
  .refine(
    ({
      rootNativeSessionId,
      nativeSessionId,
      parentNativeSessionId,
      modelDisclosure,
    }) =>
      (nativeSessionId === rootNativeSessionId
        ? parentNativeSessionId === null
        : parentNativeSessionId !== null &&
          parentNativeSessionId !== nativeSessionId) &&
      (modelDisclosure === undefined ||
        modelDisclosure.sourceNativeSessionId === nativeSessionId),
  );
export type DEntryModelLiveOpening = {
  attemptId: string;
  startedAfterSeq: number;
  turn: number;
  step: number;
};
export type DEntryModelFollowCursor = { attempt?: DEntryModelLiveOpening };

const wireRecord = z.looseObject({
  event: z.looseObject({ seq: z.int().nonnegative() }),
});
const wireAttempt = z.looseObject({
  attemptId: z.string(),
  stream: z.array(z.json()),
});
export const dEntryProjectionChanges = z
  .array(z.strictObject({ key: z.string().min(1), val: z.json() }))
  .min(1)
  .refine(
    (changes) => new Set(changes.map(({ key }) => key)).size === changes.length,
  );
const wireHistory = z.looseObject({
  records: z.array(wireRecord).optional(),
  changes: dEntryProjectionChanges.optional(),
  assistantStream: z
    .looseObject({ activeAttempt: wireAttempt.optional() })
    .optional(),
  projections: z.looseObject({ values: z.looseObject({}) }).optional(),
  values: z.looseObject({}).optional(),
  jobs: z.array(z.looseObject({ id: z.string() })).optional(),
});
const wireLive = z.looseObject({
  frame: z.looseObject({ type: z.enum(['start', 'chunk', 'end']) }),
});

function omitEvent({ event: { seq } }: z.infer<typeof wireRecord>) {
  // DSH expects a contiguous journal both during follow and history repair.
  return {
    type: 'event',
    event: {
      type: 'plugin:allrice/history-unavailable',
      seq,
      time: 0,
      ignorable: true,
      data: null,
    },
  };
}

function omitProjectionEntries(
  value: unknown,
  paths: readonly DEntryModelProjectionPath[],
): unknown {
  if (paths.some((path) => path.length === 1)) return null;
  const denied = new Set(paths.map((path) => path[1]));
  if (Array.isArray(value)) {
    if (paths[0]?.[0] === 'turnOutline') {
      const fields = new Map<number, ('prompt' | 'response')[]>();
      for (const path of paths) {
        if (path[0] !== 'turnOutline') throw Error('Invalid native outline');
        const [, field, offset] = path;
        const existing = fields.get(offset);
        if (existing) existing.push(field);
        else fields.set(offset, [field]);
      }
      return value.map((row, offset) => {
        const deniedFields = fields.get(offset);
        if (!deniedFields) return row;
        const projected = z.looseObject({}).parse(row);
        for (const field of deniedFields) projected[field] = '';
        return projected;
      });
    }
    return value.filter((_, position) => !denied.has(position));
  }
  const buckets = z.looseObject({}).parse(value);
  for (const bucket of denied) {
    if (typeof bucket !== 'string') throw Error('Invalid native projection');
    const blocked = new Set(
      paths.filter((path) => path[1] === bucket).map((path) => path[2]),
    );
    const items = z.array(z.unknown()).parse(buckets[bucket]);
    buckets[bucket] = items.filter((_, position) => !blocked.has(position));
  }
  return buckets;
}

/** Project the native wire response under the final authority locks. Keep the
 * journal sequence and live revisions contiguous for the native DSH client. */
export function projectDEntryModelHistory(
  value: unknown,
  history: DEntryModelDisclosure,
  visibility: readonly boolean[],
): unknown {
  if (visibility.length !== history.proofs.length)
    throw Error('Invalid model history verdict');
  if (history.frame !== undefined && !visibility[history.frame]) {
    if (value && typeof value === 'object' && 'event' in value)
      return omitEvent(wireRecord.parse(value));
    const { frame, ...envelope } = wireLive.parse(value);
    if (frame.type === 'start') return value;
    return {
      ...envelope,
      frame: {
        ...frame,
        ...(frame.type === 'chunk' && {
          chunk: { type: 'text-delta', index: 0, text: '' },
        }),
        ...(frame.type === 'end' && { outcome: { kind: 'abandoned' } }),
      },
    };
  }
  const denied = new Set(
    (history.records ?? []).flatMap(([seq, proof]) =>
      visibility[proof] ? [] : [seq],
    ),
  );
  const dropStream =
    history.assistantStream !== undefined &&
    !visibility[history.assistantStream];
  const projections = new Map<
    DEntryModelProjectionPath[0],
    DEntryModelProjectionPath[]
  >();
  for (const [path, proof] of history.projections ?? []) {
    if (visibility[proof]) continue;
    const entries = projections.get(path[0]);
    if (entries) entries.push(path);
    else projections.set(path[0], [path]);
  }
  if (!denied.size && !dropStream && !projections.size) return value;
  const page = wireHistory.parse(value);
  if (
    (denied.size && !page.records) ||
    (dropStream && !page.assistantStream?.activeAttempt)
  )
    throw Error('Missing native history positions');
  if (page.type === 'projection' && projections.size) {
    if (page.changes) {
      if (
        [...projections.keys()].some(
          (key) => !page.changes!.some((change) => change.key === key),
        )
      )
        throw Error('Missing native projection target');
      return {
        ...page,
        changes: page.changes.map(({ key, val }) => {
          const entries = projections.get(key as DEntryModelProjectionPath[0]);
          return {
            key,
            val: entries ? omitProjectionEntries(val, entries) : val,
          };
        }),
      };
    }
    const [key, entries] = projections.entries().next().value!;
    if (projections.size !== 1 || key !== page.key)
      throw Error('Missing native projection target');
    return { ...page, value: omitProjectionEntries(page.value, entries) };
  }
  if (page.type === 'rows' && projections.size) {
    const jobs = projections.get('jobs');
    if (projections.size !== 1 || !jobs || !page.jobs)
      throw Error('Missing native job rows');
    const deniedJobs = new Set(jobs.map((path) => path[1]));
    return { ...page, jobs: page.jobs.filter(({ id }) => !deniedJobs.has(id)) };
  }
  const currentValues = page.projections?.values ?? page.values;
  if (projections.size && !currentValues)
    throw Error('Missing native projection values');
  const values = currentValues && { ...currentValues };
  if (values) {
    for (const [key, entries] of projections)
      values[key] = omitProjectionEntries(values[key], entries);
  }
  return {
    ...page,
    ...(projections.size &&
      (page.projections
        ? { projections: { ...page.projections, values } }
        : { values })),
    ...(denied.size && {
      records: page.records!.map((record) =>
        denied.has(record.event.seq) ? omitEvent(record) : record,
      ),
    }),
    ...(dropStream && {
      assistantStream: {
        ...page.assistantStream,
        activeAttempt: { ...page.assistantStream!.activeAttempt, stream: [] },
      },
    }),
  };
}
