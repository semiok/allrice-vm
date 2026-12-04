import { createHash, randomUUID } from 'node:crypto';
import type { BrandMediaAiTicket } from '@allrice/contracts';
import {
  brandMediaAiThread,
  DataAccessError,
  getDatabase,
  type readPlatformModelSettings,
} from '@allrice/database';
import {
  createPostgresModelGatewayStore,
  type ModelAttemptReceipt,
  type ModelAttemptStart,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { HandlerError } from '../errors.js';

/** The completed assistant attempt chose the route. The delivery tool cannot
 * choose a provider, credential or accounting principal. */
export async function readBrandMediaImageModel(
  tx: NonNullable<Parameters<typeof readPlatformModelSettings>[0]>,
  ticket: BrandMediaAiTicket,
  runId: string,
  connectionId: string,
) {
  const { identity } = ticket;
  const [model] = await tx<{ binding: ModelCallBinding; owner_id: string }[]>`
    select c.binding, attempt.owner_id from allrice_model_gateway_calls c
    join allrice_d_entry_task_queue q on q.id=${runId}
    join lateral (
      select a.owner_id from allrice_model_gateway_attempts a
      where a.call_id=c.id and a.receipt->>'outcome'='closed'
        and a.receipt->>'terminal'='completed'
      order by a.closed_at desc limit 1
    ) attempt on true
    where c.organization_id=${identity.organizationId} and c.person_id=${identity.personId}
      and c.binding#>>'{execution,runId}'=${runId}
      and c.binding->>'allriceThreadRef'=${brandMediaAiThread(ticket)}
      and c.binding->>'employeeInstanceId'=${identity.employeeInstanceId}
      and c.binding->>'employeeRelease'=${identity.employeeVersionId}
      and c.binding#>>'{vm,vmId}'=q.vm_id::text
      and c.binding#>>'{vm,instanceId}'=q.claim_instance_id::text
      and c.binding#>>'{vm,leaseEpoch}'=q.claim_epoch::text
      and c.binding#>>'{native,attemptKind}'='assistant'
      and c.binding->>'provider'='openai-codex'
      and c.binding#>>'{accountModelSelection,connectionId}'=${connectionId}
    order by c.created_at desc limit 1`;
  if (!model) throw new DataAccessError('authorization_denied');
  return { ...model.binding, ownerId: model.owner_id };
}

type Usage = {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number | null;
};

export async function openBrandMediaImageMeter(
  { ownerId, ...source }: ModelCallBinding & { ownerId: string },
  operationId: string,
  model: string,
  description: string,
  signal: AbortSignal,
) {
  const store = createPostgresModelGatewayStore(getDatabase());
  const { native } = source;
  const binding: ModelCallBinding = {
    ...source,
    model,
    native: {
      instanceId: native.instanceId,
      profile: native.profile,
      sessionId: native.sessionId,
      rootSessionId: native.rootSessionId,
      parentSessionId: null,
      callId: operationId,
    },
  };
  signal.throwIfAborted();
  const callId = await store.claimCall(
    binding,
    createHash('sha256')
      .update(JSON.stringify([model, description]))
      .digest('hex'),
  );
  const attempt: ModelAttemptStart = {
    id: randomUUID(),
    callId,
    personId: source.vm.personId,
    ownerId,
    kind: 'model',
    protocol: 'openai-responses',
  };
  if (!(await store.tryStartAttempt(attempt)))
    throw new HandlerError(
      'IMAGE_RATE_LIMITED',
      '当前模型调用名额已满，请稍后重试。',
      false,
    );
  return async (evidence: {
    usage: Usage | null;
    dispatchObserved: boolean | null;
    terminal: ModelAttemptReceipt['terminal'];
    outcome: ModelAttemptReceipt['outcome'];
    relayJoined: boolean;
  }) => {
    const { usage, dispatchObserved, terminal, outcome, relayJoined } =
      evidence;
    const cache = usage?.cachedInputTokens ?? null;
    const cacheUsageKnown =
      usage !== null && cache !== null && cache <= usage.inputTokens;
    await store.finishAttempt({
      ...attempt,
      dispatchObserved,
      httpStatus: null,
      terminal,
      outcome,
      usage: {
        inputTokens: usage?.inputTokens ?? null,
        outputTokens: usage?.outputTokens ?? null,
        totalTokens: usage ? usage.inputTokens + usage.outputTokens : null,
        cachedInputTokens: cacheUsageKnown ? cache : null,
        usageComplete: usage !== null,
        cacheUsageKnown,
      },
    });
    if (outcome === 'unknown' && relayJoined)
      await store.reconcileOwner(
        attempt.ownerId,
        'brand-media-relay-joined:' + operationId,
        attempt.id,
      );
  };
}
