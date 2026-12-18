import type {
  DEntryModelDisclosure,
  DEntryModelDisclosureProof,
  DEntryModelFollowCursor,
  DEntryModelLiveOpening,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type {
  appendPluginRecord,
  pluginRecordOf,
  Session,
} from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import type {} from '@deepseek-ai/dsh-tool-todo';
import type { z as Zod } from 'zod';
import { DEntryDelegationToolName } from '../account-delegation-wire.js';
import { dEntryModelDisclosureProofSchema } from './model-disclosure-wire.js';
import {
  returnFileHistoryPrefix,
  skillContentDigest,
  skillHistoryRecord,
} from './skill-history.js';
import {
  accountTeamResultSource,
  readAccountHistoryRecord,
} from './team-history.js';

const modelDisclosureRecord = 'plugin:allrice/model-disclosure';
const cordisOriginal = Symbol.for('cordis.original');
const original = (session: Session): Session =>
  Reflect.get(session, cordisOriginal) ?? session;
function recordedProofSchema(z: typeof Zod) {
  return z.strictObject({
    anchor: z.int().nonnegative(),
    attemptId: z.string().min(1).optional(),
    startedAfterSeq: z.int().min(-1).optional(),
    liveLoginIds: z.array(z.uuid()).min(1).optional(),
    kind: z.enum(['assistant', 'compaction']),
    proof: dEntryModelDisclosureProofSchema(z),
  });
}
type RecordedProof = Zod.infer<ReturnType<typeof recordedProofSchema>>;

function legacyFileDispatchSchema(z: typeof Zod) {
  return z.object({
    version: z.literal(1),
    phase: z.enum(['assistant', 'compaction']),
    anchor: z.int().nonnegative(),
    sources: z.array(z.string()),
  });
}

function returnFileReceiptSchema(z: typeof Zod) {
  return z.object({
    version: z.literal(1),
    phase: z.literal('resource'),
    callId: z.string(),
    returnFileProofId: z.uuid(),
    digest: z.string(),
    rejected: z.literal(true).optional(),
  });
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [modelDisclosureRecord]: RecordedProof;
  }
}

type Evidence = readonly DEntryModelDisclosureProof[];
type AttemptEvidence = { evidence: Evidence; liveLoginIds?: readonly string[] };

function appendEvidence(
  left: Evidence | undefined,
  right: Evidence | undefined,
): Evidence | undefined {
  if (!left?.length) return right;
  if (!right?.length || left === right) return left;
  return [...new Set([...left, ...right])];
}

function historyIndex(
  recordedProof: ReturnType<typeof recordedProofSchema>,
  legacyFileDispatch: ReturnType<typeof legacyFileDispatchSchema>,
  returnFileReceipt: ReturnType<typeof returnFileReceiptSchema>,
  readPluginRecord: typeof pluginRecordOf,
) {
  const bySequence = new Map<number, Evidence>();
  const liveLoginsBySequence = new Map<
    number,
    { logins: readonly string[]; turnStart: number | undefined }
  >();
  const byAttempt = new Map<string, AttemptEvidence>();
  const byStep = new Map<string, Evidence>();
  const calls = new Map<string, Extract<SessionEvent, { type: 'tool/call' }>>();
  const fileReceipts = new Map<string, Zod.infer<typeof returnFileReceipt>>();
  const protectedResults = new Map<number, { id: string; callId: string }>();
  const todos: { seq: number; evidence?: Evidence; written?: true }[] = [];
  let turnStart: number | undefined;
  let step: Extract<SessionEvent, { type: 'step/start' }> | undefined;
  let compaction: number | undefined;
  let compactionProof: Evidence | undefined;
  let compactionLogins: readonly string[] | undefined;
  let attemptProof: Evidence | undefined;
  let attemptLogins: readonly string[] | undefined;
  let resultProof: Evidence | undefined;
  let resultLogins: readonly string[] | undefined;
  let cursor = -1;
  const stepKey = (fact: { turn: number; step: number }) =>
    `${fact.turn}/${fact.step}`;
  const attemptKey = (id: string, startedAfterSeq: number) =>
    `${id}/${startedAfterSeq}`;
  function remember(
    seq: number,
    evidence: Evidence | undefined,
    logins?: readonly string[],
  ) {
    if (evidence) bySequence.set(seq, evidence);
    if (evidence?.length && logins)
      liveLoginsBySequence.set(seq, { logins, turnStart });
  }
  return {
    bySequence,
    liveLogins(seq: number) {
      return liveLoginsBySequence.get(seq)?.logins;
    },
    todoAt(seq: number) {
      const latest = todos.findLast((write) => write.seq <= seq);
      return latest?.written
        ? latest.evidence
        : [{ unconfirmed: true } as const];
    },
    attempt(attempt: DEntryModelLiveOpening): AttemptEvidence | undefined {
      const key = attemptKey(attempt.attemptId, attempt.startedAfterSeq);
      const existing = byAttempt.get(key);
      if (existing) return existing;
      const evidence = byStep.get(stepKey(attempt));
      const legacy = evidence && { evidence };
      if (legacy) byAttempt.set(key, legacy);
      return legacy;
    },
    accept(event: SessionEvent) {
      if (event.seq <= cursor) return;
      cursor = event.seq;
      if (event.type === 'step/start') {
        if (step) byStep.delete(stepKey(step.data));
        step = event;
        attemptProof = resultProof = undefined;
        attemptLogins = resultLogins = undefined;
        calls.clear();
        fileReceipts.clear();
        return;
      }
      if (event.type === 'compaction/start') {
        compaction = event.seq;
        compactionProof = undefined;
        compactionLogins = undefined;
        return;
      }

      const record = readPluginRecord(event);
      if (record?.type === modelDisclosureRecord) {
        const parsed = recordedProof.safeParse(record.data);
        if (!parsed.success) return;
        const {
          anchor,
          attemptId,
          startedAfterSeq,
          liveLoginIds,
          kind,
          proof,
        } = parsed.data;
        const evidence =
          proof.teamHistorySubjects?.length ||
          proof.teamHistoryReturns?.length ||
          proof.returnFileProofIds?.length ||
          proof.unconfirmed
            ? [proof]
            : [];
        if (kind === 'compaction' && anchor === compaction) {
          compactionProof = evidence;
          compactionLogins = liveLoginIds;
        } else if (kind === 'assistant' && step && step.seq === anchor) {
          attemptProof = evidence;
          attemptLogins = liveLoginIds;
          if (attemptId && startedAfterSeq !== undefined)
            byAttempt.set(attemptKey(attemptId, startedAfterSeq), {
              evidence,
              liveLoginIds,
            });
        }
        return;
      }
      if (record?.type === skillHistoryRecord) {
        const resource = returnFileReceipt.safeParse(record.data);
        if (resource.success && calls.has(resource.data.callId)) {
          fileReceipts.set(resource.data.callId, resource.data);
          return;
        }
        const dispatch = legacyFileDispatch.safeParse(record.data);
        if (!dispatch.success) return;
        const { phase, anchor, sources } = dispatch.data;
        const returnFileProofIds = sources.flatMap((source) =>
          source.startsWith(returnFileHistoryPrefix)
            ? [source.slice(returnFileHistoryPrefix.length)]
            : [],
        );
        if (!returnFileProofIds.length) return;
        const parsed = recordedProof.shape.proof.safeParse({
          returnFileProofIds,
        });
        const evidence: Evidence = [
          parsed.success ? parsed.data : { unconfirmed: true },
        ];
        if (phase === 'compaction' && anchor === compaction) {
          compactionProof = appendEvidence(compactionProof, evidence);
        } else if (phase === 'assistant' && step && anchor === step.seq) {
          attemptProof = appendEvidence(attemptProof, evidence);
          if (attemptProof) byStep.set(stepKey(step.data), attemptProof);
        }
        return;
      }
      const earlier = readAccountHistoryRecord(event);
      if (earlier) {
        const { anchor, claims, phase } = earlier;
        if (phase === 'relay') return;
        if (!claims?.teamSubjects?.length && !claims?.teamReturns?.length)
          return;
        const parsed = recordedProof.shape.proof.safeParse({
          teamGrantEpoch: claims.teamEpoch,
          teamHistorySubjects: claims.teamSubjects,
          teamHistoryReturns: claims.teamReturns,
        });
        const proof: Evidence = [
          parsed.success ? parsed.data : { unconfirmed: true },
        ];
        if (phase === 'compaction' && anchor === compaction) {
          compactionProof = appendEvidence(compactionProof, proof);
        } else if (phase === 'assistant' && step && step.seq === anchor) {
          attemptProof = appendEvidence(attemptProof, proof);
          if (attemptProof) byStep.set(stepKey(step.data), attemptProof);
        }
        return;
      }

      const parentProof = event.sourceEventSeqs?.reduce<Evidence | undefined>(
        (proof, seq) => appendEvidence(proof, bySequence.get(seq)),
        undefined,
      );
      switch (event.type) {
        case 'assistant/message':
        case 'assistant/attempt': {
          if (!step || stepKey(event.data) !== stepKey(step.data)) break;
          remember(event.seq, attemptProof, attemptLogins);
          const committed = event.type === 'assistant/message';
          resultProof = committed ? attemptProof : undefined;
          resultLogins = committed ? attemptLogins : undefined;
          attemptProof = undefined;
          attemptLogins = undefined;
          byStep.delete(stepKey(step.data));
          break;
        }
        case 'tool/call': {
          if (!step || stepKey(event.data) !== stepKey(step.data)) break;
          calls.set(event.data.callId, event);
          remember(event.seq, resultProof, resultLogins);
          break;
        }
        case 'tool/result': {
          const { message, meta } = event.data;
          const { surfaceOp, sourceEventSeqs } = event;
          const replacedSeq =
            typeof surfaceOp === 'object' &&
            surfaceOp.op === 'replace' &&
            surfaceOp.startSeq === surfaceOp.endSeq &&
            sourceEventSeqs?.length === 1 &&
            sourceEventSeqs[0] === surfaceOp.startSeq
              ? surfaceOp.startSeq
              : undefined;
          const replaced =
            replacedSeq === undefined
              ? undefined
              : protectedResults.get(replacedSeq);
          if (
            replacedSeq !== undefined &&
            replaced &&
            replaced.id === message.id &&
            replaced.callId === message.toolCallId &&
            parentProof
          ) {
            protectedResults.set(event.seq, replaced);
            // A tool result rewritten during its original turn is still
            // in flight. A later turn can prune completed history under
            // its current business permissions.
            const prior = liveLoginsBySequence.get(replacedSeq);
            remember(
              event.seq,
              parentProof,
              turnStart !== undefined && prior?.turnStart === turnStart
                ? prior.logins
                : undefined,
            );
            break;
          }
          const call = calls.get(message.toolCallId);
          const currentCall =
            call && stepKey(event.data) === stepKey(call.data);
          let proof = appendEvidence(
            parentProof,
            currentCall ? bySequence.get(call.seq) : undefined,
          );
          const team = accountTeamResultSource(meta);
          if (team.source !== undefined) {
            const parsed =
              currentCall &&
              call.data.name === DEntryDelegationToolName &&
              team.claims?.teamEpoch
                ? recordedProof.shape.proof.safeParse({
                    teamGrantEpoch: team.claims.teamEpoch,
                    teamHistorySubjects: team.claims.teamSubjects,
                  })
                : undefined;
            proof = appendEvidence(proof, [
              parsed?.success ? parsed.data : { unconfirmed: true },
            ]);
          }
          const file = fileReceipts.get(message.toolCallId);
          if (file && !message.isError && !file.rejected) {
            const verified =
              currentCall &&
              call.data.name ===
                'mcp__allrice__vocational_workspace_document_read' &&
              file.digest === skillContentDigest(message.content);
            proof = appendEvidence(proof, [
              verified
                ? { returnFileProofIds: [file.returnFileProofId] }
                : { unconfirmed: true },
            ]);
          }
          fileReceipts.delete(message.toolCallId);
          if (proof?.length) {
            protectedResults.set(event.seq, {
              id: message.id,
              callId: message.toolCallId,
            });
            remember(
              event.seq,
              proof,
              currentCall
                ? liveLoginsBySequence.get(call.seq)?.logins
                : undefined,
            );
          }
          break;
        }
        case 'turn/start':
          turnStart = event.seq;
          todos.push({ seq: event.seq });
          break;
        case 'turn/end':
          turnStart = undefined;
          remember(event.seq, parentProof);
          break;
        case 'todo/write':
          remember(event.seq, resultProof, resultLogins);
          todos.push({ seq: event.seq, evidence: resultProof, written: true });
          break;
        case 'tool/ptc-dispatch':
        case 'subagent/catalog': {
          remember(event.seq, resultProof, resultLogins);
          break;
        }
        case 'step/end': {
          if (step) byStep.delete(stepKey(step.data));
          step = attemptProof = resultProof = undefined;
          attemptLogins = resultLogins = undefined;
          break;
        }
        case 'compaction/summary': {
          let evidence = compactionProof;
          if (!evidence)
            for (const seq of event.data.shadowedSeqs ?? [])
              evidence = appendEvidence(evidence, bySequence.get(seq));
          remember(event.seq, evidence, compactionLogins);
          break;
        }
        case 'compaction/end': {
          compaction = undefined;
          compactionProof = undefined;
          compactionLogins = undefined;
          break;
        }
        case 'user/message': {
          const exactCompaction =
            event.data.source.kind === 'compact-checkpoint' &&
            compaction !== undefined &&
            event.sourceEventSeqs?.some((seq) => seq === compaction)
              ? compactionProof
              : undefined;
          const proof = exactCompaction ?? parentProof;
          remember(
            event.seq,
            proof,
            exactCompaction ? compactionLogins : undefined,
          );
          break;
        }
        default:
          if (parentProof) bySequence.set(event.seq, parentProof);
      }
    },
  };
}

function followPartSchema(z: typeof Zod) {
  const opening = z.object({
    attemptId: z.string(),
    turn: z.int(),
    step: z.int(),
    startedAfterSeq: z.int().min(-1),
  });
  const values = z.object({ todos: z.json().optional() });
  return z.object({
    type: z.string().optional(),
    key: z.string().optional(),
    seq: z.int().optional(),
    asOfSeq: z.int().optional(),
    value: z.json().optional(),
    projections: z.object({ asOfSeq: z.int(), values }).optional(),
    values: values.optional(),
    records: z
      .array(z.object({ event: z.object({ seq: z.int().nonnegative() }) }))
      .optional(),
    event: z.object({ seq: z.int().nonnegative() }).optional(),
    frame: z
      .object({
        attemptId: z.string(),
        type: z.enum(['start', 'chunk', 'end']),
        turn: z.int().optional(),
        step: z.int().optional(),
        startedAfterSeq: z.int().min(-1).optional(),
      })
      .optional(),
    assistantStream: z
      .object({
        activeAttempt: opening.optional(),
      })
      .optional(),
  });
}

export function installModelDisclosureHistory(
  ctx: Context,
  z: typeof Zod,
  native: {
    appendPluginRecord: typeof appendPluginRecord;
    pluginRecordOf: typeof pluginRecordOf;
  },
) {
  const recordedProof = recordedProofSchema(z);
  const legacyFileDispatch = legacyFileDispatchSchema(z);
  const returnFileReceipt = returnFileReceiptSchema(z);
  const followPart = followPartSchema(z);
  const indexes = new WeakMap<Session, ReturnType<typeof historyIndex>>();
  ctx.on(
    'session/event',
    (session, event) => indexes.get(original(session))?.accept(event),
    { global: true },
  );

  return {
    record(
      id: SessionId,
      selection: Record<string, unknown>,
      kind: 'assistant' | 'compaction' | 'session-title',
      opening?: { id: string; cursor: number },
      liveLoginIds?: readonly string[],
    ) {
      if (
        kind === 'session-title' ||
        (kind === 'assistant' &&
          !selection.teamHistorySubjects &&
          !selection.teamHistoryReturns &&
          !selection.returnFileProofIds)
      )
        return;
      const session = ctx.sessions.get(id);
      const anchor = session
        ?.snapshotEvents()
        .findLast(
          ({ type }) =>
            type === (kind === 'assistant' ? 'step/start' : 'compaction/start'),
        );
      if (!session || !anchor || (kind === 'assistant' && !opening))
        throw Error('Missing protected model dispatch origin');
      const {
        teamGrantEpoch,
        teamHistorySubjects,
        teamHistoryReturns,
        returnFileProofIds,
      } = selection;
      const proof = recordedProof.shape.proof.parse({
        ...(teamGrantEpoch !== undefined && { teamGrantEpoch }),
        ...(teamHistorySubjects !== undefined && { teamHistorySubjects }),
        ...(teamHistoryReturns !== undefined && { teamHistoryReturns }),
        ...(returnFileProofIds !== undefined && { returnFileProofIds }),
      });
      native.appendPluginRecord(session, modelDisclosureRecord, {
        anchor: anchor.seq,
        kind,
        ...(opening && {
          attemptId: opening.id,
          startedAfterSeq: opening.cursor,
        }),
        ...(liveLoginIds?.length && { liveLoginIds: [...liveLoginIds] }),
        proof,
      });
    },
    async read(
      id: SessionId,
      raw: unknown,
      signal: AbortSignal,
      cursorState?: DEntryModelFollowCursor,
    ): Promise<DEntryModelDisclosure | undefined> {
      const frame = followPart.parse(raw);
      const loaded = ctx.sessions.get(id);
      const session = loaded && original(loaded);
      let index = session && indexes.get(session);
      if (!index) {
        const events =
          session?.snapshotEvents() ??
          (await ctx.sessionController.inspect(id, signal)).events;
        signal.throwIfAborted();
        index = historyIndex(
          recordedProof,
          legacyFileDispatch,
          returnFileReceipt,
          native.pluginRecordOf,
        );
        for (const event of events) index.accept(event);
        if (session) indexes.set(session, index);
      }
      const proofs: DEntryModelDisclosureProof[] = [];
      const positions = new Map<string, number>();
      // A record can depend on more than one compaction input. Join only
      // proofs from the same epoch. Conflicting retained epochs fail closed.
      function position(
        proof: Evidence | undefined,
        liveLoginIds?: readonly string[],
      ) {
        if (!proof?.length) return;
        const epochs = new Set(
          proof.flatMap(({ teamGrantEpoch }) =>
            teamGrantEpoch ? [teamGrantEpoch] : [],
          ),
        );
        const joined: DEntryModelDisclosureProof =
          epochs.size > 1 || proof.some(({ unconfirmed }) => unconfirmed)
            ? { unconfirmed: true }
            : {
                teamGrantEpoch: [...epochs][0],
                teamHistorySubjects: [
                  ...new Set(
                    proof.flatMap(
                      ({ teamHistorySubjects }) => teamHistorySubjects ?? [],
                    ),
                  ),
                ],
                teamHistoryReturns: [
                  ...new Map(
                    proof.flatMap(({ teamHistoryReturns }) =>
                      (teamHistoryReturns ?? []).map(
                        (report) => [JSON.stringify(report), report] as const,
                      ),
                    ),
                  ).values(),
                ],
                returnFileProofIds: [
                  ...new Set(
                    proof.flatMap(
                      ({ returnFileProofIds }) => returnFileProofIds ?? [],
                    ),
                  ),
                ],
                ...(liveLoginIds?.length && {
                  liveLoginIds: [...liveLoginIds],
                }),
              };
        const key = JSON.stringify(joined);
        const previous = positions.get(key);
        if (previous !== undefined) return previous;
        const next = proofs.push(joined) - 1;
        positions.set(key, next);
        return next;
      }
      const activeAttempt = frame.assistantStream?.activeAttempt;
      const live = frame.frame;
      if (cursorState && frame.type === 'snapshot')
        cursorState.attempt = activeAttempt;
      if (
        cursorState &&
        live?.type === 'start' &&
        live.turn !== undefined &&
        live.step !== undefined &&
        live.startedAfterSeq !== undefined
      ) {
        cursorState.attempt = {
          attemptId: live.attemptId,
          turn: live.turn,
          step: live.step,
          startedAfterSeq: live.startedAfterSeq,
        };
      }
      const bound = cursorState?.attempt;
      const attempt =
        bound && live?.attemptId === bound.attemptId
          ? index.attempt(bound)
          : undefined;
      // A newly appended journal item is live even on a subscription without
      // assistant-stream start/chunk/end. Historical records below use only
      // the source proof and the browser's current login.
      const whole = frame.event
        ? position(
            index.bySequence.get(frame.event.seq),
            cursorState && index.liveLogins(frame.event.seq),
          )
        : position(attempt?.evidence, attempt?.liveLoginIds);
      if (
        cursorState &&
        live?.type === 'end' &&
        bound?.attemptId === live.attemptId
      )
        delete cursorState.attempt;
      const activeEvidence = activeAttempt && index.attempt(activeAttempt);
      const stream = position(
        activeEvidence?.evidence,
        activeEvidence?.liveLoginIds,
      );
      const todoCut =
        frame.projections ??
        (frame.values
          ? { asOfSeq: frame.asOfSeq, values: frame.values }
          : undefined);
      const todos =
        frame.type === 'projection' &&
        frame.key === 'todos' &&
        frame.value != null
          ? position(
              frame.seq === undefined
                ? [{ unconfirmed: true }]
                : index.todoAt(frame.seq),
              frame.seq === undefined ? undefined : index.liveLogins(frame.seq),
            )
          : todoCut?.values.todos != null
            ? position(
                todoCut.asOfSeq === undefined
                  ? [{ unconfirmed: true }]
                  : index.todoAt(todoCut.asOfSeq),
              )
            : undefined;
      const records = frame.records?.flatMap(({ event }) => {
        const source = position(index.bySequence.get(event.seq));
        return source === undefined
          ? []
          : [[event.seq, source] as [number, number]];
      });
      if (!proofs.length) return;
      return {
        sourceNativeSessionId: id,
        proofs,
        frame: whole,
        assistantStream: stream,
        todos,
        records,
      };
    },
  };
}
