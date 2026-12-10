import {
  createDeliveryCommitGuard,
  readDeliverySnapshot,
  readRunDeliveryReplyOrigin,
  type FinalDeliveryReplyOrigin,
  type RunDeliveryAuthority,
} from '@allrice/database';
import type { FinalDeliveryCandidate, FinalDeliveryProof } from './guard.js';
import {
  checkFinalDelivery,
  ordinaryFileCitationCandidates,
} from './policy.js';
import { createDeliveryMarkup } from './markup.js';
import { projectFinalDeliveryManagedLinks } from './projection.js';
import { createDeliveryRepairInspection } from './repair.js';
import { configuredPublicOrigin, parseTrustedPublicOrigin } from '../config.js';
import { bindCheckedFinalDeliveryCommitGuard } from './checked-delivery.js';
import { createHash } from 'node:crypto';
import { HandlerError } from '../errors.js';
const finalDeliveryTextDigest = (text: string) =>
  `sha256:${createHash('sha256').update(text).digest('hex')}`;
function finalDeliveryUnavailable(): never {
  throw new HandlerError(
    'FINAL_DELIVERY_EVIDENCE_UNAVAILABLE',
    'Final delivery source could not be verified',
    false,
  );
}

/**
 * Worker-owned composition for the admitted root Run.
 *
 * Production callers should omit `options.publicOrigin` so `run-delivery.ts`
 * and `normalizeAllRiceManagedFileLinks` share the single `ALLRICE_PUBLIC_URL`
 * environment source. Test or custom callers supplying `options.publicOrigin`
 * should project candidate text via `port.projectText(nativeText)` so the
 * projected candidate matches the same origin.
 */
export function createRunDeliveryPort(
  authority: RunDeliveryAuthority,
  options: { publicOrigin?: string | null } = {},
) {
  const captured = structuredClone(authority);
  let checked:
    | {
        proof: FinalDeliveryProof;
        origin: FinalDeliveryReplyOrigin;
        citationIds: string[];
      }
    | undefined;
  const resolvedPublicOrigin = () =>
    options.publicOrigin !== undefined
      ? parseTrustedPublicOrigin(options.publicOrigin)
      : configuredPublicOrigin();
  const managedOriginsFor = (publicOrigin: string | null) =>
    publicOrigin ? [publicOrigin] : [];
  const projectText = (nativeText: string) =>
    projectFinalDeliveryManagedLinks(nativeText, {
      publicOrigin: resolvedPublicOrigin(),
    });
  const citationIds = (
    text = '',
    managedOrigins = managedOriginsFor(resolvedPublicOrigin()),
  ) =>
    ordinaryFileCitationCandidates(
      text,
      createDeliveryMarkup(),
      managedOrigins,
    );
  const readSnapshot = (
    text?: string,
    managedOrigins = managedOriginsFor(resolvedPublicOrigin()),
  ) => readDeliverySnapshot(captured, citationIds(text, managedOrigins));
  const readOrigin = () => readRunDeliveryReplyOrigin(captured);
  return {
    rootRunId: captured.rootRunId,
    projectText,
    readSnapshot,
    readOrigin,
    createCommitGuard: (
      proof: FinalDeliveryProof,
      origin: FinalDeliveryReplyOrigin,
      candidate = '',
    ) =>
      createDeliveryCommitGuard({
        authority: captured,
        proof,
        origin,
        ordinaryReferenceObjectIds: citationIds(candidate),
      }),
    async inspect(candidate: unknown) {
      const publicOrigin = resolvedPublicOrigin();
      const managedOrigins = managedOriginsFor(publicOrigin);
      const facts = await readSnapshot(undefined, managedOrigins);
      const origin = await readOrigin();
      if (!origin) finalDeliveryUnavailable();
      return createDeliveryRepairInspection({
        nativeSessionId: origin.nativeSessionId,
        scope: facts.scope,
        managedOrigins,
        publicOrigin,
        read: (text) => readSnapshot(text, managedOrigins),
        assertAuthority: async () => {
          if (!(await readOrigin())) finalDeliveryUnavailable();
        },
      })(candidate);
    },
    async check(candidate: FinalDeliveryCandidate) {
      checked = undefined;
      const publicOrigin = resolvedPublicOrigin();
      const managedOrigins = managedOriginsFor(publicOrigin);
      const origin = await readOrigin();
      if (
        !origin ||
        candidate.rootRunId !== captured.rootRunId ||
        candidate.nativeSessionId !== origin.nativeSessionId ||
        candidate.attempt !== captured.worker.attempt ||
        candidate.generation !== captured.worker.generation ||
        !candidate.publicMessageId ||
        !candidate.nativeBindingId ||
        !Number.isSafeInteger(candidate.durableSeq) ||
        candidate.durableSeq! < 1 ||
        candidate.projectedText !==
          projectFinalDeliveryManagedLinks(candidate.nativeText, {
            publicOrigin,
          })
      )
        finalDeliveryUnavailable();
      const snapshot = await readSnapshot(
        candidate.projectedText,
        managedOrigins,
      );
      const policy = {
        snapshot,
        expectedScope: snapshot.scope,
        markup: createDeliveryMarkup(),
        managedOrigins,
      };
      const native = checkFinalDelivery({
        ...policy,
        candidate: candidate.nativeText,
      });
      const decision = checkFinalDelivery({
        ...policy,
        candidate: candidate.projectedText,
      });
      const meaning = ({ status, linked, issues }: typeof decision) =>
        JSON.stringify({
          status,
          linked,
          issues: issues.map(({ code, reason, requirementId }) => ({
            code,
            reason,
            requirementId,
          })),
        });
      if (meaning(native) !== meaning(decision)) finalDeliveryUnavailable();
      if (decision.status === 'valid')
        checked = {
          origin,
          citationIds: citationIds(candidate.projectedText, managedOrigins),
          proof: {
            nativeSessionId: candidate.nativeSessionId,
            publicMessageId: candidate.publicMessageId!,
            durableSeq: candidate.durableSeq!,
            nativeBindingId: candidate.nativeBindingId!,
            nativeCandidateDigest: finalDeliveryTextDigest(
              candidate.nativeText,
            ),
            candidateDigest: decision.candidateDigest,
            factSetDigest: decision.factSetDigest,
            attempt: candidate.attempt,
            generation: candidate.generation,
          },
        };
      return decision;
    },
    finish(proof: FinalDeliveryProof) {
      if (
        !checked ||
        Object.keys(checked.proof).some(
          (key) =>
            checked!.proof[key as keyof FinalDeliveryProof] !==
            proof[key as keyof FinalDeliveryProof],
        )
      )
        finalDeliveryUnavailable();
      bindCheckedFinalDeliveryCommitGuard(
        proof,
        createDeliveryCommitGuard({
          authority: captured,
          proof,
          origin: checked.origin,
          ordinaryReferenceObjectIds: checked.citationIds,
        }),
      );
      checked = undefined;
    },
  };
}
