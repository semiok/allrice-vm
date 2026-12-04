import { createHash, randomUUID } from 'node:crypto';
import {
  BrandMediaAiTicketSchema,
  type BrandMediaAiTicket,
  type CodexImageReceipt,
  type DEntryAccountHostKey,
} from '@allrice/contracts';
import {
  assertDEntryAccountHostWriter,
  brandMediaAiThread,
  DataAccessError,
  getDatabase,
  lockBrandMediaAiSettlement,
  recordBrandMediaAiUnknown,
  type DEntryTaskClaim,
  type readPlatformModelSettings,
} from '@allrice/database';
import {
  createPostgresModelGatewayStore,
  type ModelAttemptReceipt,
  type ModelAttemptStart,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { HandlerError } from '../errors.js';

export const brandMediaImageBeforeSend = 'IMAGE_SEND_NOT_STARTED';

/** A4 adoption proves that the old attempt cannot begin a new send. A
 * previous send still needs its real transport receipt or stop evidence. */
export async function reconcileAdoptedBrandMediaImage(
  host: DEntryAccountHostKey,
  task: DEntryTaskClaim,
  signal: AbortSignal,
) {
  const previous = task.attempt;
  if (
    !previous ||
    previous.generation === host.generation ||
    (task.state !== 'recovering' && task.state !== 'uncertain')
  )
    return;
  const ticket = BrandMediaAiTicketSchema.parse(task.input.brandMediaAi);
  if (ticket.input.operation !== 'image') return;
  const db = getDatabase();
  await db.begin(async (tx) => {
    await assertDEntryAccountHostWriter(tx, host, true);
    const [adopted] = await tx`select id from allrice_d_entry_task_queue
      where id=${task.id} and claim_id=${task.claimId}
        and claim_generation=${host.generation}
        and native_attempt_id=${previous.attemptId}
        and native_generation=${previous.generation}
        and person_id=${host.personId} and organization_id=${host.organizationId}
        and vm_id=${host.vmId} and claim_instance_id=${host.instanceId} and claim_epoch=${host.leaseEpoch}
        and state in ('recovering','uncertain') for share`;
    if (!adopted) return;
    await lockBrandMediaAiSettlement(tx, task.id);
    const [operation] = await tx<
      {
        id: string;
        error_code: string | null;
        gateway_call: string | null;
        attempt_id: string | null;
        owner_id: string | null;
        predecessor: boolean | null;
        receipt: ModelAttemptReceipt | null;
      }[]
    >`select i.id,i.error_code,c.id as gateway_call,a.id as attempt_id,
               a.owner_id,a.receipt,
               (c.binding#>>'{vm,vmId}'=${host.vmId}
                and c.binding#>>'{vm,instanceId}'=${previous.instanceId}
                and c.binding#>>'{vm,leaseEpoch}'=${String(previous.leaseEpoch)}) as predecessor
      from allrice_image_operations i
      left join allrice_model_gateway_calls c on c.organization_id=i.organization_id and c.person_id=i.owner_id
        and c.binding#>>'{native,callId}'=i.id::text
        and c.binding#>>'{execution,runId}'=i.run_id::text
        and c.binding->>'allriceThreadRef'=i.session_id::text
      left join allrice_model_gateway_attempts a on a.call_id=c.id and a.person_id=c.person_id
      where i.run_id=${task.id} and i.session_id=${task.threadId}
        and i.organization_id=${host.organizationId} and i.owner_id=${host.personId}
        and i.workspace_id=${task.workspaceId} and i.call_id='brand-media:ai-image'
        and i.status in ('running','unknown') for update of i`;
    if (!operation) return;
    signal.throwIfAborted();
    const knownUnsent =
      !operation.gateway_call ||
      (operation.predecessor &&
        (operation.receipt?.dispatchObserved === false ||
          (!operation.receipt &&
            operation.error_code === brandMediaImageBeforeSend)));
    if (
      knownUnsent &&
      operation.predecessor &&
      operation.attempt_id &&
      operation.gateway_call &&
      operation.owner_id
    ) {
      const store = createPostgresModelGatewayStore(db, undefined, tx);
      if (operation.receipt?.outcome === 'unknown')
        await store.reconcileOwner(
          operation.owner_id,
          'brand-media-before-send:' + previous.attemptId,
          operation.attempt_id,
        );
      else if (!operation.receipt)
        await store.finishAttempt({
          id: operation.attempt_id,
          callId: operation.gateway_call,
          personId: host.personId,
          ownerId: operation.owner_id,
          kind: 'model',
          protocol: 'openai-responses',
          dispatchObserved: false,
          httpStatus: null,
          terminal: null,
          outcome: 'failed',
          usage: {
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            cachedInputTokens: null,
            usageComplete: false,
            cacheUsageKnown: false,
          },
        });
    }
    // Asset publication and the article receipt now commit together. A
    // closed provider with a still-running operation lost delivery, not usage.
    const terminal = operation.predecessor ? operation.receipt?.terminal : null;
    const knownFailure =
      knownUnsent || terminal === 'failed' || terminal === 'completed';
    await tx`update allrice_image_operations
      set status=${knownFailure ? 'failed' : 'unknown'},completed_at=now(),
        error_code=${
          knownUnsent
            ? brandMediaImageBeforeSend
            : terminal === 'completed'
              ? 'IMAGE_DELIVERY_FAILED'
              : terminal === 'failed'
                ? 'IMAGE_GENERATION_FAILED'
                : 'IMAGE_RESULT_UNKNOWN'
        }
      where id=${operation.id} and (status='running' or (${knownFailure} and status='unknown'))`;
    if (!knownFailure) await recordBrandMediaAiUnknown(tx, ticket, task.id);
  });
}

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

type Usage = CodexImageReceipt['usage'];

export async function openBrandMediaImageMeter(
  { ownerId, ...source }: ModelCallBinding & { ownerId: string },
  operationId: string,
  model: string,
  description: string,
  signal: AbortSignal,
  transaction: Parameters<typeof assertDEntryAccountHostWriter>[0],
) {
  const reservation = createPostgresModelGatewayStore(
    getDatabase(),
    undefined,
    transaction,
  );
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
  const callId = await reservation.claimCall(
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
  if (!(await reservation.tryStartAttempt(attempt)))
    throw new HandlerError(
      'IMAGE_RATE_LIMITED',
      '当前模型调用名额已满，请稍后重试。',
      false,
    );
  return async (
    evidence: {
      usage: Usage;
      dispatchObserved: boolean | null;
      httpStatus?: number;
      terminal: ModelAttemptReceipt['terminal'];
      outcome: ModelAttemptReceipt['outcome'];
      relayJoined: boolean;
    },
    tx: Parameters<typeof assertDEntryAccountHostWriter>[0],
  ) => {
    const store = createPostgresModelGatewayStore(getDatabase(), undefined, tx);
    const { usage, dispatchObserved, terminal, outcome, relayJoined } =
      evidence;
    const cache = usage?.cachedInputTokens ?? null;
    const inputTokens = usage?.inputTokens ?? null;
    const outputTokens = usage?.outputTokens ?? null;
    const totalTokens =
      inputTokens === null || outputTokens === null
        ? (usage?.totalTokens ?? null)
        : inputTokens + outputTokens;
    const cacheUsageKnown =
      inputTokens !== null && cache !== null && cache <= inputTokens;
    await store.finishAttempt({
      ...attempt,
      dispatchObserved,
      httpStatus: evidence.httpStatus ?? null,
      terminal,
      outcome,
      usage: {
        inputTokens,
        outputTokens,
        totalTokens,
        cachedInputTokens: cacheUsageKnown ? cache : null,
        usageComplete: inputTokens !== null && outputTokens !== null,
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
