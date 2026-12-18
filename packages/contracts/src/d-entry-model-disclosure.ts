import { z } from 'zod';
import { dEntryModelDisclosureProofSchema } from './d-entry-model-disclosure-wire.js';

export const DEntryModelDisclosureProofSchema =
  dEntryModelDisclosureProofSchema(z);

export type DEntryModelDisclosureProof = z.infer<
  typeof DEntryModelDisclosureProofSchema
>;

// Each position names a part of one authenticated native response. Group
// identical proofs so a restored page checks shared history only once.
export const DEntryModelDisclosureSchema = z
  .strictObject({
    sourceNativeSessionId: z.string().min(1),
    proofs: z.array(DEntryModelDisclosureProofSchema).min(1),
    frame: z.int().nonnegative().optional(),
    assistantStream: z.int().nonnegative().optional(),
    todos: z.int().nonnegative().optional(),
    records: z
      .array(z.tuple([z.int().nonnegative(), z.int().nonnegative()]))
      .optional(),
  })
  .refine(
    ({ proofs, frame, assistantStream, todos, records }) =>
      (frame === undefined || frame < proofs.length) &&
      (assistantStream === undefined || assistantStream < proofs.length) &&
      (todos === undefined || todos < proofs.length) &&
      (records === undefined ||
        records.every(([, index]) => index < proofs.length)),
  );

export type DEntryModelDisclosure = z.infer<typeof DEntryModelDisclosureSchema>;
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
const wireHistory = z.looseObject({
  records: z.array(wireRecord).optional(),
  assistantStream: z
    .looseObject({ activeAttempt: wireAttempt.optional() })
    .optional(),
  projections: z
    .looseObject({ values: z.looseObject({ todos: z.json().optional() }) })
    .optional(),
  values: z.looseObject({ todos: z.json().optional() }).optional(),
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
  const dropTodos = history.todos !== undefined && !visibility[history.todos];
  if (!denied.size && !dropStream && !dropTodos) return value;
  const page = wireHistory.parse(value);
  if (
    (denied.size && !page.records) ||
    (dropStream && !page.assistantStream?.activeAttempt)
  )
    throw Error('Missing native history positions');
  if (dropTodos && page.type === 'projection' && page.key === 'todos')
    return { ...page, value: null };
  return {
    ...page,
    ...(dropTodos &&
      page.projections && {
        projections: {
          ...page.projections,
          values: { ...page.projections.values, todos: null },
        },
      }),
    ...(dropTodos &&
      page.values && { values: { ...page.values, todos: null } }),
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
