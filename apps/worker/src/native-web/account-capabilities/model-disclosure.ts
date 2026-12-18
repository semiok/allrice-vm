import type {
  DEntryModelDisclosure,
  DEntryModelDisclosureProof,
} from '@allrice/contracts';
import type { Context } from '@deepseek-ai/cordis';
import type {
  appendPluginRecord,
  pluginRecordOf,
  Session,
} from '@deepseek-ai/dsh-session';
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session/types';
import type { z as Zod } from 'zod';
import { dEntryModelDisclosureProofSchema } from './model-disclosure-wire.js';
import {
  returnFileHistoryPrefix,
  skillHistoryRecord,
} from './skill-history.js';
import { readAccountHistoryRecord } from './team-history.js';

const modelDisclosureRecord = 'plugin:allrice/model-disclosure';
const cordisOriginal = Symbol.for('cordis.original');
const original = (session: Session): Session =>
  Reflect.get(session, cordisOriginal) ?? session;
function recordedProofSchema(z: typeof Zod) {
  return z.strictObject({
    anchor: z.int().nonnegative(),
    attemptId: z.string().min(1).optional(),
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

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [modelDisclosureRecord]: RecordedProof;
  }
}

type Evidence = readonly DEntryModelDisclosureProof[];

function appendEvidence(
  left: Evidence | undefined,
  right: Evidence | undefined,
): Evidence | undefined {
  if (!left?.length) return right;
  if (!right?.length) return left;
  return [...new Set([...left, ...right])];
}

function historyIndex(
  recordedProof: ReturnType<typeof recordedProofSchema>,
  legacyFileDispatch: ReturnType<typeof legacyFileDispatchSchema>,
  readPluginRecord: typeof pluginRecordOf,
) {
  const bySequence = new Map<number, Evidence>();
  const byAttempt = new Map<string, Evidence>();
  const byStep = new Map<string, Evidence>();
  let step: Extract<SessionEvent, { type: 'step/start' }> | undefined;
  let compaction: number | undefined;
  let attemptProof: Evidence | undefined;
  let resultProof: Evidence | undefined;
  let cursor = -1;
  const stepKey = (fact: { turn: number; step: number }) =>
    `${fact.turn}/${fact.step}`;
  return {
    bySequence,
    attempt(attempt: { attemptId: string; turn?: number; step?: number }) {
      const existing = byAttempt.get(attempt.attemptId);
      if (existing || attempt.turn === undefined || attempt.step === undefined)
        return existing;
      const legacy = byStep.get(
        stepKey({ turn: attempt.turn, step: attempt.step }),
      );
      if (legacy) byAttempt.set(attempt.attemptId, legacy);
      return legacy;
    },
    accept(event: SessionEvent) {
      if (event.seq <= cursor) return;
      cursor = event.seq;
      if (event.type === 'step/start') {
        step = event;
        attemptProof = resultProof = undefined;
        return;
      }
      if (event.type === 'compaction/start') {
        compaction = event.seq;
        return;
      }

      const record = readPluginRecord(event);
      if (record?.type === modelDisclosureRecord) {
        const parsed = recordedProof.safeParse(record.data);
        if (!parsed.success) return;
        const { anchor, attemptId, kind, proof } = parsed.data;
        const evidence = [proof];
        if (kind === 'compaction' && anchor === compaction)
          bySequence.set(anchor, evidence);
        else if (kind === 'assistant' && step && step.seq === anchor) {
          attemptProof = evidence;
          if (attemptId) byAttempt.set(attemptId, evidence);
        }
        return;
      }
      if (record?.type === skillHistoryRecord) {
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
          const combined = appendEvidence(bySequence.get(anchor), evidence);
          if (combined) bySequence.set(anchor, combined);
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
          const combined = appendEvidence(bySequence.get(anchor), proof);
          if (combined) bySequence.set(anchor, combined);
        } else if (phase === 'assistant' && step && step.seq === anchor) {
          attemptProof = appendEvidence(attemptProof, proof);
          if (attemptProof) byStep.set(stepKey(step.data), attemptProof);
        }
        return;
      }

      switch (event.type) {
        case 'assistant/message':
        case 'assistant/attempt': {
          if (!step || stepKey(event.data) !== stepKey(step.data)) break;
          if (attemptProof) bySequence.set(event.seq, attemptProof);
          resultProof =
            event.type === 'assistant/message' ? attemptProof : undefined;
          attemptProof = undefined;
          byStep.delete(stepKey(step.data));
          break;
        }
        case 'tool/call':
        case 'tool/result': {
          if (resultProof && step && stepKey(event.data) === stepKey(step.data))
            bySequence.set(event.seq, resultProof);
          break;
        }
        case 'tool/ptc-dispatch':
        case 'subagent/catalog': {
          if (resultProof) bySequence.set(event.seq, resultProof);
          break;
        }
        case 'step/end': {
          if (step) byStep.delete(stepKey(step.data));
          step = attemptProof = resultProof = undefined;
          break;
        }
        case 'compaction/summary': {
          const proof =
            compaction === undefined ? undefined : bySequence.get(compaction);
          let evidence = proof;
          if (!evidence)
            for (const seq of event.data.shadowedSeqs ?? [])
              evidence = appendEvidence(evidence, bySequence.get(seq));
          if (evidence) bySequence.set(event.seq, evidence);
          break;
        }
        case 'compaction/end': {
          compaction = undefined;
          break;
        }
        case 'user/message': {
          if (event.data.source.kind !== 'compact-checkpoint') break;
          let proof: Evidence | undefined;
          for (const seq of event.sourceEventSeqs ?? [])
            proof = appendEvidence(proof, bySequence.get(seq));
          if (proof) bySequence.set(event.seq, proof);
          break;
        }
      }
    },
  };
}

function followPartSchema(z: typeof Zod) {
  return z.object({
    type: z.string().optional(),
    records: z
      .array(z.object({ event: z.object({ seq: z.int().nonnegative() }) }))
      .optional(),
    event: z.object({ seq: z.int().nonnegative() }).optional(),
    frame: z
      .object({
        attemptId: z.string(),
        turn: z.int().optional(),
        step: z.int().optional(),
      })
      .optional(),
    assistantStream: z
      .object({
        activeAttempt: z
          .object({ attemptId: z.string(), turn: z.int(), step: z.int() })
          .optional(),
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
      attemptId?: string,
    ) {
      if (
        kind === 'session-title' ||
        (!selection.teamHistorySubjects &&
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
      if (!session || !anchor || (kind === 'assistant' && !attemptId))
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
        ...(attemptId && { attemptId }),
        proof,
      });
    },
    async read(
      id: SessionId,
      raw: unknown,
      signal: AbortSignal,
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
          native.pluginRecordOf,
        );
        for (const event of events) index.accept(event);
        if (session) indexes.set(session, index);
      }
      const proofs: DEntryModelDisclosureProof[] = [];
      const positions = new Map<string, number>();
      // A record can depend on more than one compaction input. Join only
      // proofs from the same epoch. Conflicting retained epochs fail closed.
      function position(proof: Evidence | undefined) {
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
              };
        const key = JSON.stringify(joined);
        const previous = positions.get(key);
        if (previous !== undefined) return previous;
        const next = proofs.push(joined) - 1;
        positions.set(key, next);
        return next;
      }
      const whole = position(
        frame.event
          ? index.bySequence.get(frame.event.seq)
          : frame.frame
            ? index.attempt(frame.frame)
            : undefined,
      );
      const stream = frame.assistantStream?.activeAttempt
        ? position(index.attempt(frame.assistantStream.activeAttempt))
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
        records,
      };
    },
  };
}
