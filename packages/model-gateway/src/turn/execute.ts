import postgres, { type Sql } from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import {
  decodeEmployeeFileMention,
  employeeVisualMentionFailureText,
  isModelConnectionFailure,
  modelConnectionInterruptedCopy,
} from '@allrice/contracts';
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  ModelGatewayError,
  MODEL_BRAND_MEDIA_MEMORY_FIELD,
  MODEL_BRAND_MEDIA_MEMORY_HEADER,
  MODEL_GATEWAY_CONTRACT_VERSION,
} from '../contract.ts';
import type {
  GatewayModelInput,
  GatewayProvider,
  ModelCallBinding,
  ModelGatewayAuthority,
  ModelGatewayPort,
  ModelFirstWriteProof,
  ModelFirstWriteReason,
  ModelPredispatchFailure,
} from '../contract.ts';
import {
  createLinkedAbortSignal,
  withLinkedAbortSignal,
  PersonVmError,
} from '@allrice/person-vm';
import {
  createMeteredTransport,
  measureGatewayStage,
  type ModelFirstWriteFailure,
} from '../transport.ts';
import { deniedByIdentityOrData, runGatewayAdmission } from '../admission.ts';
import {
  isModelConnectionClosed,
  retryModelConnectionRead,
} from '../connection-read.ts';
import { assertBinding, vmKey } from './binding.ts';
import type { ModelGatewayOptions, TurnLifecycle } from './types.ts';
import {
  encodeModelFrame,
  hasModelPayload,
  maxModelInputBytes,
  readInput,
  send,
  sendModelFrames,
} from './wire.ts';

const maxCoalescedModelBytes = 64 * 1024;

/** A restored composer token is private history metadata. Only context
 * produced by the publication gate may give the model file names and pins. */
function projectMaterialLocators(
  original: GatewayModelInput['messages'],
  prepared: GatewayModelInput['messages'],
) {
  const replacements = new Map<object, string>();
  for (const { content } of original) {
    for (const block of content) {
      if (
        block?.type !== 'text' ||
        typeof block.text !== 'string' ||
        !block.text.includes('[allrice-file:v1:')
      )
        continue;
      const text = block.text.replace(
        /\[allrice-file:v1:[^\r\n\]]{1,2030}\]/gu,
        (token) => {
          try {
            return decodeEmployeeFileMention(token)?.pin.kind === 'material'
              ? '[企业资料引用]'
              : token;
          } catch {
            return token;
          }
        },
      );
      if (text !== block.text) replacements.set(block, text);
    }
  }
  if (!replacements.size) return prepared;
  return prepared.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      const text = replacements.get(block);
      return text === undefined ? block : { type: 'text' as const, text };
    }),
  })) as GatewayModelInput['messages'];
}

type SealPhase = 'pre' | 'reader' | 'post';
type ReadSealedContext = () => Promise<string | undefined>;
const memoryDigest = (document: string) =>
  'sha256:' + createHash('sha256').update(document).digest('hex');
const emptyMemoryDigest = memoryDigest('');

function projectBrandMediaMemory(
  messages: GatewayModelInput['messages'],
  sealed: string | undefined,
) {
  if (!messages.some((message) => MODEL_BRAND_MEDIA_MEMORY_FIELD in message))
    return messages;
  const withheldCalls = new Set<string>();
  const withheldTools = new Set<string>();
  return messages.flatMap((received): GatewayModelInput['messages'] => {
    const { [MODEL_BRAND_MEDIA_MEMORY_FIELD]: digest, ...message } =
      received as typeof received & {
        [MODEL_BRAND_MEDIA_MEMORY_FIELD]?: unknown;
      };
    if (message.role === 'assistant') {
      withheldCalls.clear();
      const remove =
        digest !== undefined &&
        digest !== emptyMemoryDigest &&
        digest !== sealed;
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue;
        if (remove) {
          withheldCalls.add(block.id);
          withheldTools.add(block.name);
        } else {
          withheldTools.delete(block.name);
        }
      }
      return remove ? [] : [message];
    }
    if (message.role === 'user') {
      const source = message.source as
        { kind: string; form?: string; summary?: string } | undefined;
      if (
        source?.kind === 'repeat-tool-reminder' &&
        source.form === 'notice' &&
        typeof source.summary === 'string'
      ) {
        const separator = source.summary.lastIndexOf(' × ');
        if (
          separator >= 0 &&
          withheldTools.has(source.summary.slice(0, separator))
        )
          return [];
      }
    }
    return message.role === 'tool' && withheldCalls.has(message.toolCallId)
      ? []
      : [message];
  });
}

type TrustedContextReader = NonNullable<
  ModelGatewayOptions['readTrustedContext']
> & {
  // An account Host can lend its live pre-seal read to its own reader. The
  // ordinary reader has no such proof and runs behind the full gateway check.
  prepareSeal?(
    binding: ModelCallBinding,
    signal: AbortSignal,
    delivery: AbortSignal,
  ): Promise<ReadSealedContext | undefined>;
};

// Use only fixed diagnostics. Native errors can include prompt text, payloads
// or credentials in their message, cause or a provider-supplied code.
const nativeDiagnosticCodes = new Set([
  'ABORTED',
  'AUTH',
  'INVALID_CREDENTIAL',
  'INVALID_MODEL_CONTEXT',
  'INVALID_MODEL_INFO',
  'INVALID_MODEL_MAX_TOKENS',
  'INVALID_MODEL_REASONING',
  'INVALID_PREPARED_CALL',
  'MISSING_CREDENTIAL',
  'NO_ADAPTER',
  'NO_CREDENTIAL_STORE',
  'TIMEOUT',
  'TRANSPORT',
  'UNKNOWN_MODEL',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
]);

const localDiagnosticCodes = new Set([
  'ACCOUNT_PG_READER_PREDECESSOR_ACTIVE',
  'ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED',
  'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE',
  'DATABASE_SHORT_READ_DEADLINE',
  'DATABASE_SHORT_READ_STARTUP_TIMEOUT',
  'DATABASE_SHORT_READ_WAIT_TIMEOUT',
  'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE',
  'D_ENTRY_ACCOUNT_HOST_FENCE',
  'D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY',
  'D_ENTRY_AUTHORITY_CLOSED',
  'D_ENTRY_AUTHORITY_DISCONNECTED',
  'D_ENTRY_AUTHORITY_FENCE_TIMEOUT',
  'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED',
  'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
  'D_ENTRY_FOLLOW_AUTHORITY_CHANGED',
  'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
  'MEMORY_CONTEXT_BUDGET_EXHAUSTED',
  'MEMORY_CONTEXT_UNAVAILABLE',
  'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
  'VM_ADMISSION_COMMIT_NOT_CONFIRMED',
  'VM_ADMISSION_TIMEOUTS_UNAVAILABLE',
  'model_gateway_client_disconnected',
  'model_gateway_binding_revoked',
]);

const retryableFirstWriteCodes = new Set([
  'CONNECTION_CLOSED',
  'CONNECTION_DESTROYED',
  'CONNECTION_ENDED',
  'CONNECT_TIMEOUT',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'EPIPE',
  'ETIMEDOUT',
]);
const connectionDiagnosticCodes = new Set([
  ...retryableFirstWriteCodes,
  'ENOTFOUND',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const postgresDiagnosticCodes = new Set([
  '25P03',
  '25P04',
  '40001',
  '40P01',
  '53300',
  '55P03',
  '57014',
  '57P01',
  '57P02',
  '57P03',
  'XX000',
]);

const diagnosticErrorNames = new Set([
  'AbortError',
  'AggregateError',
  'DEntryAccountHostLeaseBusy',
  'LlmError',
  'ModelGatewayError',
  'PersonVmError',
  'PostgresError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TimeoutError',
  'TypeError',
  'ZodError',
]);

function diagnosticErrorName(error: unknown) {
  if (!(error instanceof Error)) return 'NonError';
  const { name } = error;
  return diagnosticErrorNames.has(name) ? name : 'Error';
}

// Keep a domain error as the primary code, including when cleanup adds
// an AggregateError. Never copy driver messages, SQL or arbitrary codes.
function diagnosticSqlState(error: unknown) {
  const seen = new Set<Error>();
  const pending = [error];
  while (pending.length) {
    const current = pending.pop();
    if (!(current instanceof Error) || seen.has(current)) continue;
    seen.add(current);
    const code = 'code' in current ? current.code : undefined;
    if (
      typeof code === 'string' &&
      ((current instanceof postgres.PostgresError &&
        /^[0-9A-Z]{5}$/.test(code)) ||
        (current.name === 'PostgresError' && postgresDiagnosticCodes.has(code)))
    )
      return code;
    if (current instanceof AggregateError)
      for (const child of current.errors.toReversed()) pending.push(child);
    pending.push(current.cause);
  }
}

function diagnosticCode(error: unknown): string {
  const seen = new Set<Error>();
  let fallback = 'UNKNOWN';
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (error instanceof ModelGatewayError || error instanceof PersonVmError)
      return error.code;
    if (
      error instanceof LlmError &&
      nativeDiagnosticCodes.has(error.failure.code)
    )
      return error.failure.code;
    if (error instanceof DOMException && error.name === 'TimeoutError')
      return 'TIMEOUT';
    const { message, name } = error;
    if (name === 'ZodError') return 'SCHEMA_INVALID';
    if (localDiagnosticCodes.has(message)) return message;
    if (deniedByIdentityOrData(error)) return 'AUTHORIZATION_DENIED';
    const code = 'code' in error ? error.code : undefined;
    if (typeof code === 'string') {
      if (
        connectionDiagnosticCodes.has(code) ||
        localDiagnosticCodes.has(code) ||
        (error instanceof postgres.PostgresError &&
          /^[0-9A-Z]{5}$/.test(code)) ||
        (name === 'PostgresError' && postgresDiagnosticCodes.has(code)) ||
        (message === 'DATABASE_SHORT_READ_POOL_BUSY' && code === '53300')
      )
        return code;
    }
    if (fallback === 'UNKNOWN') {
      if (name === 'AbortError') fallback = 'ABORTED';
      else if (error instanceof TypeError) fallback = 'TYPE_ERROR';
    }
    // A driver or cancellation wrapper can carry an exact cause. Only the
    // same fixed diagnostic vocabulary applies to that cause.
    error = error.cause;
  }
  return deniedByIdentityOrData(error) ? 'AUTHORIZATION_DENIED' : fallback;
}

function firstWriteReason(error: unknown): ModelFirstWriteReason | undefined {
  const code = diagnosticCode(error);
  switch (code) {
    case 'D_ENTRY_FOLLOW_AUTHORITY_PENDING':
      return 'proof_pending';
    case 'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED':
      return 'proof_expired';
    case 'D_ENTRY_FOLLOW_AUTHORITY_CHANGED':
      return 'proof_changed';
    case 'LEASE_CONFLICT':
    case 'D_ENTRY_ACCOUNT_MODEL_POLICY_BUSY':
      return 'authority_lease_busy';
    case '53300':
    case 'DATABASE_SHORT_READ_CAPACITY_UNAVAILABLE':
    case 'DATABASE_SHORT_READ_STARTUP_TIMEOUT':
    case 'DATABASE_SHORT_READ_WAIT_TIMEOUT':
      return 'pool_wait';
    case '55P03':
    case '57014': {
      const seen = new Set<Error>();
      while (error instanceof Error && !seen.has(error)) {
        seen.add(error);
        if ('code' in error && error.code === code) {
          // r1-exempt(external-text): PostgreSQL shares 55P03 between NOWAIT and lock timeouts. Its fixed prefix only labels the diagnostic.
          if (
            code === '55P03' &&
            error.message.startsWith('could not obtain lock on ')
          )
            return 'authority_lease_busy';
          if (
            code === '57014' &&
            error.message === 'canceling statement due to statement timeout'
          )
            return 'statement_timeout';
        }
        error = error.cause;
      }
      return code === '55P03' ? 'lock_timeout' : 'cancelled';
    }
    case 'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED':
    case 'AUTHORIZATION_DENIED':
      return 'authorization_denied';
    case 'ABORTED':
      return 'cancelled';
    case 'D_ENTRY_ACCOUNT_HOST_FENCE':
      return error instanceof Error &&
        error.name === 'DEntryAccountHostLeaseBusy'
        ? 'authority_lease_busy'
        : 'authorization_denied';
  }
}

function projectFirstWriteProof(proof: ReturnType<ModelFirstWriteProof>) {
  return {
    ageMs: proof.ageMs,
    remainingMs: proof.remainingMs,
    pending: proof.pending,
    changePending: proof.changePending,
  };
}

function projectFirstWriteAttempt(
  id: unknown,
  stage: ModelFirstWriteFailure['stage'],
) {
  if (typeof id !== 'string') return {};
  const nativeAttemptDigest = createHash('sha256').update(id).digest('hex');
  // The connector diagnostic already exposes the native UUID and attempt
  // counter. Preserve that bounded format for its existing consumers.
  const connectorId =
    stage === 'socket-connect' &&
    /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}:[1-9]\d{0,14}$/.exec(id)?.[0] ===
      id;
  return {
    nativeAttemptId: connectorId ? id : nativeAttemptDigest,
    nativeAttemptDigest,
  };
}

export function createModelTurnHandler(
  options: ModelGatewayOptions,
  lifecycle: TurnLifecycle,
): ModelGatewayPort['handle'] {
  const { active, isClosed, revoked, unfinishedPermits, unconfirmedJoins } =
    lifecycle;

  return async function handle(request, response, bindingInput, hostSignal) {
    const controller = new AbortController();
    // Detach the immutable admission fact before the first await.
    let binding: ModelCallBinding;
    try {
      binding = JSON.parse(JSON.stringify(bindingInput)) as ModelCallBinding;
      assertBinding(binding);
    } catch {
      response.writeHead(403);
      response.end();
      return;
    }
    let callId: string | undefined;
    let diagnosed = false;
    let visualPredispatchFailure: string | undefined;
    let sealPhase: SealPhase | undefined;
    let purpose = binding.native.attemptKind ?? 'assistant';
    const firstWriteEvidence = (firstWrite: ModelFirstWriteFailure) => ({
      purpose,
      ...projectFirstWriteAttempt(binding.native.attemptId, firstWrite.stage),
      attemptId: firstWrite.attemptId,
      firstWriteStage: firstWrite.stage,
      preparationEntered: firstWrite.preparationEntered,
      enqueued: firstWrite.enqueued,
      wroteBody: firstWrite.wroteBody,
      mayHaveDispatched: firstWrite.mayHaveDispatched,
      timing: firstWrite.timing,
      ...(firstWrite.proof && {
        proof: projectFirstWriteProof(firstWrite.proof),
      }),
      ...(firstWrite.retry && {
        retryCount: firstWrite.retry.count,
        retryReason: firstWriteReason(firstWrite.retry.error),
        retryCode: diagnosticCode(firstWrite.retry.error),
        ...(firstWrite.retry.proof && {
          retryProof: projectFirstWriteProof(firstWrite.retry.proof),
        }),
      }),
    });
    type RequestStage =
      | 'request-input'
      | 'gateway-admission'
      | 'admission-finish'
      | 'memory-context'
      | 'file-references'
      | 'compose-input'
      | 'provider-selection'
      | 'claim-call'
      | 'provider-stream'
      | 'provider-after-attempt'
      | 'provider-join'
      | 'terminal-delivery';
    let requestStage: RequestStage = 'request-input';
    const reportFailure = (
      stage:
        | Parameters<ModelPredispatchFailure>[0]
        | 'delivery-authorization'
        | 'call-authorization'
        | RequestStage,
      error: unknown,
      checkpoint?: Parameters<ModelPredispatchFailure>[2],
      firstWrite?: ModelFirstWriteFailure,
    ) => {
      if (
        error instanceof ModelGatewayError &&
        employeeVisualMentionFailureText(error.code)
      )
        visualPredispatchFailure ??= error.code;
      if (diagnosed && !firstWrite) return;
      diagnosed = true;
      try {
        const code = diagnosticCode(error);
        const sqlState = diagnosticSqlState(error);
        const causeCode =
          stage === 'dispatch-authorization' &&
          error instanceof Error &&
          error.cause !== undefined
            ? diagnosticCode(error.cause)
            : undefined;
        console.warn('[model-gateway] request checkpoint failed', {
          stage,
          code,
          ...(sqlState && sqlState !== code && { sqlState }),
          errorName: diagnosticErrorName(error),
          ...(sealPhase && { sealPhase }),
          ...(checkpoint?.phase && { dispatchPhase: checkpoint.phase }),
          ...(causeCode && { causeCode }),
          ...(checkpoint &&
            'cancellation' in checkpoint && {
              cancellation: diagnosticCode(checkpoint.cancellation),
            }),
          ...(firstWrite && {
            ...firstWriteEvidence(firstWrite),
            reason:
              firstWriteReason(error) ??
              firstWriteReason(firstWrite.wireRefusal) ??
              ('cancellation' in firstWrite
                ? (firstWriteReason(firstWrite.cancellation) ?? 'cancelled')
                : undefined),
            ...(firstWrite.cleanup.length && {
              cleanup: firstWrite.cleanup.map(({ stage, error }) => ({
                stage,
                code: diagnosticCode(error),
                errorName: diagnosticErrorName(error),
              })),
            }),
          }),
          ...(callId && { callId }),
          ...(!callId && { nativeCallId: binding.native.callId }),
        });
      } catch {
        // A diagnostic must leave transport and admission cleanup reachable.
      }
    };
    using requestLifetime = createLinkedAbortSignal([
      hostSignal,
      controller.signal,
    ]);
    let delivery: AbortSignal | undefined;
    let ownedDelivery: ReturnType<
      NonNullable<ModelGatewayAuthority['openDelivery']>
    >;
    try {
      ownedDelivery = options.authority.openDelivery?.(
        binding,
        requestLifetime.signal,
      );
      delivery =
        ownedDelivery?.signal ?? options.authority.deliverySignal?.(binding);
    } catch (error) {
      reportFailure('delivery-authorization', error);
      response.writeHead(403).end();
      return;
    }
    let joinedDelivery: Promise<void> | undefined;
    const closeDelivery = () =>
      (joinedDelivery ??= Promise.resolve().then(() => ownedDelivery?.close()));
    using signalLink = createLinkedAbortSignal(
      delivery ? [requestLifetime.signal, delivery] : [requestLifetime.signal],
    );
    const signal = signalLink.signal;
    let terminalWritten = false;
    let settledUsage: Extract<StreamChunk, { type: 'usage' }> | undefined;
    const sendTerminal = (
      reply: StreamChunk,
      guard?: () => void,
      active = signal,
    ) =>
      send(
        response,
        reply,
        active,
        () => {
          guard?.();
          terminalWritten = true;
        },
        settledUsage,
      );
    const assertDelivery = async (
      active: AbortSignal,
      observingFrames = true,
      report = true,
    ) => {
      try {
        active.throwIfAborted();
        const observed = options.authority.assertDeliveryObserved;
        if (delivery && observed && (!ownedDelivery || observingFrames)) {
          delivery.throwIfAborted();
          await retryModelConnectionRead(active, () =>
            observed(binding, active),
          );
          delivery.throwIfAborted();
          active.throwIfAborted();
        } else await assertCurrent(active);
      } catch (error) {
        if (report && !joinedDelivery)
          reportFailure('delivery-authorization', error);
        throw error;
      }
    };
    const sendObservedFrames = (frame: string, active: AbortSignal) =>
      ownedDelivery?.deliver
        ? ownedDelivery.deliver(active, (guard, authority) =>
            authority
              ? withLinkedAbortSignal([active, authority], (current) =>
                  sendModelFrames(response, frame, current, guard),
                )
              : sendModelFrames(response, frame, active, guard),
          )
        : sendModelFrames(response, frame, active);
    const key = vmKey(binding.vm);
    let finish!: () => void;
    const entry = {
      key,
      controller,
      done: new Promise<void>((resolve) => {
        finish = resolve;
      }),
    };
    active.add(entry);
    const onClose = () => {
      if (!response.writableEnded)
        controller.abort(new Error('model_gateway_client_disconnected'));
    };
    response.on('close', onClose);
    const assertLocalCurrent = (currentSignal: AbortSignal) => {
      currentSignal.throwIfAborted();
      if (isClosed() || revoked.has(key))
        throw new ModelGatewayError('ADMISSION_CLOSED');
    };
    const assertCurrent = async (currentSignal: AbortSignal) => {
      await retryModelConnectionRead(currentSignal, async () => {
        assertLocalCurrent(currentSignal);
        await options.authority.assertCall(binding, currentSignal);
        currentSignal.throwIfAborted();
      });
    };
    try {
      await assertCurrent(signal).catch((error: unknown) => {
        reportFailure('call-authorization', error);
        throw error;
      });
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/stream' ||
        request.headers['x-allrice-model-contract'] !==
          String(MODEL_GATEWAY_CONTRACT_VERSION)
      )
        throw new ModelGatewayError('INVALID_INPUT');
      requestStage = 'gateway-admission';
      const terminalReply = await runGatewayAdmission<StreamChunk>(
        options.admission,
        binding,
        `${options.ownerId}:${randomUUID()}`,
        signal,
        async (signal, activate) => {
          let transport: ReturnType<typeof createMeteredTransport> | undefined;
          let iterator: AsyncIterator<StreamChunk> | undefined;
          let pendingRead: Promise<IteratorResult<StreamChunk>> | undefined;
          let exhausted = false;
          let transportDrained = false;
          let joinFailure: unknown;
          let joined = true;
          let terminalReply: StreamChunk | undefined;
          let operationFailure: unknown;
          let operationFailed = false;
          try {
            requestStage = 'request-input';
            const received = await readInput(request, signal);
            const kind = binding.native.attemptKind;
            if (
              kind &&
              received.purpose !== (kind === 'assistant' ? undefined : kind)
            )
              throw new ModelGatewayError('BINDING_INVALID');
            purpose = received.purpose ?? 'assistant';
            let trustedContext: string | undefined;
            if (options.readTrustedContext && !received.purpose) {
              requestStage = 'memory-context';
              const reader: TrustedContextReader = options.readTrustedContext;
              const measure = <T>(phase: SealPhase, work: () => Promise<T>) => {
                sealPhase = phase;
                return measureGatewayStage(
                  binding.native.callId,
                  `seal-${phase}`,
                  work,
                );
              };
              const read = await measure('pre', async () => {
                try {
                  if (ownedDelivery && reader.prepareSeal) {
                    assertLocalCurrent(signal);
                    const prepared = await reader.prepareSeal(
                      binding,
                      signal,
                      ownedDelivery.signal,
                    );
                    assertLocalCurrent(signal);
                    if (prepared) return prepared;
                  }
                  await assertDelivery(signal, false);
                  return () => reader.call(options, binding, signal, 'seal');
                } catch (error) {
                  reportFailure('delivery-authorization', error);
                  throw error;
                }
              });
              trustedContext = await measure('reader', read);
              await measure('post', () => assertDelivery(signal, false));
              sealPhase = undefined;
            }
            const sealedMemory = options.authority.recordsBrandMediaMemory?.(
              binding,
            )
              ? memoryDigest(trustedContext ?? '')
              : undefined;
            const messages = projectBrandMediaMemory(
              received.messages,
              sealedMemory,
            );
            let provider: GatewayProvider | undefined;
            const selectProvider = () =>
              (provider ??=
                typeof options.provider === 'function'
                  ? options.provider(binding)
                  : options.provider);
            requestStage = 'file-references';
            const references = received.purpose
              ? undefined
              : await options.prepareReferences?.(
                  binding,
                  messages,
                  signal,
                  async (active) => {
                    const selected = selectProvider();
                    if (!selected.assertVisualInput)
                      throw new ModelGatewayError(
                        'REFERENCE_VISUAL_MODEL_REQUIRED',
                      );
                    await selected.assertVisualInput(active);
                  },
                );
            if (references) await assertDelivery(signal, false);
            signal.throwIfAborted();
            requestStage = 'compose-input';
            const withSystem = trustedContext
              ? {
                  ...received,
                  system: received.system
                    ? `${received.system}\n\n${trustedContext}`
                    : trustedContext,
                }
              : received;
            const input = {
              ...withSystem,
              messages: projectMaterialLocators(
                messages,
                references?.messages ?? messages,
              ),
            };
            const serialized = JSON.stringify(input);
            const visualReferences = references?.visualReferences;
            const visualBytes =
              visualReferences?.reduce(
                (total, image) =>
                  total + 4 * Math.ceil(image.data.byteLength / 3),
                0,
              ) ?? 0;
            if (
              visualBytes &&
              Buffer.byteLength(serialized) + visualBytes > maxModelInputBytes
            )
              throw new ModelGatewayError('REFERENCE_VISUAL_LIMIT');
            if (
              (trustedContext || references) &&
              Buffer.byteLength(serialized) > maxModelInputBytes
            )
              throw new ModelGatewayError('INPUT_TOO_LARGE');
            const digest =
              'sha256:' + createHash('sha256').update(serialized).digest('hex');
            requestStage = 'provider-selection';
            const selected = selectProvider();
            requestStage = 'claim-call';
            callId = await options.store.claimCall(binding, digest);
            requestStage = 'provider-stream';
            const accountDispatch =
              ownedDelivery || binding.provider === 'openai-codex'
                ? options.authority.withAccountModelDispatch
                : undefined;
            const observesDelivery = Boolean(
              ownedDelivery?.canDispatch &&
              options.authority.assertDeliveryObserved,
            );
            const requireCompleteBody =
              options.authority.requiresCompleteModelRequest?.(binding) ===
              true;
            if (requireCompleteBody && !accountDispatch)
              throw new ModelGatewayError('AUTHORIZATION_DENIED');
            transport = createMeteredTransport({
              ...options,
              provider: selected,
              binding,
              callId,
              requireCompleteBody: requireCompleteBody || visualBytes > 0,
              visualInput: visualBytes > 0,
              signal,
              assertCurrent,
              activate,
              onPredispatchFailure: reportFailure,
              onFirstWriteFailure: (error, evidence) =>
                reportFailure(
                  'dispatch-authorization',
                  error,
                  {
                    phase:
                      evidence.stage === 'pre-connect-observation'
                        ? 'pre-connect'
                        : 'first-write',
                    ...('cancellation' in evidence && {
                      cancellation: evidence.cancellation,
                    }),
                  },
                  evidence,
                ),
              onFirstWriteRecovery(evidence) {
                try {
                  console.info(
                    '[model-gateway] first-write recovered',
                    firstWriteEvidence(evidence),
                  );
                } catch {
                  // Diagnostics cannot interfere with the owned response.
                }
              },
              // Observe at a real capacity wait or before connecting.
              // Neither should charge the lease for native preparation.
              observeModelDelivery: ownedDelivery
                ? (active) => assertDelivery(active, true, false)
                : undefined,
              canDispatchModel: ownedDelivery?.canDispatch?.bind(ownedDelivery),
              firstWriteProof:
                ownedDelivery?.firstWriteProof?.bind(ownedDelivery),
              // Without an actual observer the connection gate re-runs
              // assertCall, even when a legacy writer exposes canDispatch.
              reuseModelDeliveryObservation: Boolean(
                accountDispatch && observesDelivery,
              ),
              waitForModelDelivery: Boolean(ownedDelivery?.deliver),
              retryModelDelivery:
                ownedDelivery?.retryBeforeDispatch?.bind(ownedDelivery),
              withFirstWritePreparation: options.authority
                .withFirstWritePreparation
                ? (active, send, checkpoint) =>
                    options.authority.withFirstWritePreparation!(
                      binding,
                      active,
                      send,
                      checkpoint,
                    )
                : undefined,
              withScheduledDispatch: options.authority.withScheduledDispatch
                ? (active, dispatch, transaction) =>
                    options.authority.withScheduledDispatch!(
                      binding,
                      active,
                      dispatch,
                      transaction,
                    )
                : undefined,
              withGoalFirstWrite: options.authority.withGoalDispatch
                ? (active, dispatch) =>
                    options.authority.withGoalDispatch!(
                      binding,
                      active,
                      dispatch,
                    )
                : undefined,
              withContextCurrent:
                trustedContext === undefined &&
                !references &&
                !binding.native.scheduledMessageIds &&
                !binding.native.goal &&
                !accountDispatch
                  ? undefined
                  : async (active, authority, dispatch, locked) => {
                      const wire = async (
                        transaction?: Sql,
                        referenceSignal?: AbortSignal,
                      ) => {
                        using link = referenceSignal
                          ? createLinkedAbortSignal([referenceSignal, active])
                          : undefined;
                        const authorized = link?.signal ?? active;
                        const sendWire: typeof dispatch = referenceSignal
                          ? (tx, guard, routeSignal) =>
                              routeSignal
                                ? withLinkedAbortSignal(
                                    [authorized, routeSignal],
                                    (current) => dispatch(tx, guard, current),
                                  )
                                : dispatch(tx, guard, authorized)
                          : dispatch;
                        return await (accountDispatch
                          ? accountDispatch(
                              binding,
                              authorized,
                              authority,
                              input.reasoningEffort,
                              sendWire,
                              transaction,
                            )
                          : sendWire(transaction));
                      };
                      const send = async (
                        transaction?: Sql,
                        memorySignal?: AbortSignal,
                      ) => {
                        if (!references) return wire(transaction, memorySignal);
                        using link = memorySignal
                          ? createLinkedAbortSignal([active, memorySignal])
                          : undefined;
                        return await references.withCurrent(
                          link?.signal ?? active,
                          authority,
                          async (joined, referenceSignal) => {
                            using observation =
                              referenceSignal && memorySignal
                                ? createLinkedAbortSignal([
                                    referenceSignal,
                                    memorySignal,
                                  ])
                                : undefined;
                            return await wire(
                              joined ?? transaction,
                              observation?.signal ??
                                referenceSignal ??
                                memorySignal,
                            );
                          },
                          transaction,
                        );
                      };
                      if (trustedContext === undefined) return send(locked);
                      if (locked || !options.withTrustedContext)
                        throw new ModelGatewayError('AUTHORIZATION_DENIED');
                      await options.withTrustedContext(
                        binding,
                        active,
                        authority,
                        (document, transaction, memorySignal) => {
                          if (
                            document !== trustedContext ||
                            (references && !transaction)
                          )
                            throw new ModelGatewayError('AUTHORIZATION_DENIED');
                          return send(transaction, memorySignal);
                        },
                      );
                    },
            });
            iterator = transport.run(() => {
              const source = selected.stream(
                binding,
                input,
                signal,
                reportFailure,
                visualReferences,
              );
              return source[Symbol.asyncIterator]();
            });
            response.writeHead(200, {
              'content-type': 'application/x-ndjson',
              'cache-control': 'no-store',
              ...(sealedMemory && {
                [MODEL_BRAND_MEDIA_MEMORY_HEADER]: sealedMemory,
              }),
              'x-allrice-model-contract': String(
                MODEL_GATEWAY_CONTRACT_VERSION,
              ),
            });
            let terminal: Extract<StreamChunk, { type: 'finish' }> | undefined;
            let observingFrames = false;
            let deliveredPayload = false;
            const next = () =>
              (pendingRead ??= transport!.run(() => iterator!.next()));
            for (;;) {
              if (
                observingFrames &&
                observesDelivery &&
                ownedDelivery?.canDispatch?.() === true
              )
                assertLocalCurrent(signal);
              else await assertDelivery(signal, observingFrames);
              const result = await next();
              pendingRead = undefined;
              if (result.done) {
                exhausted = true;
                break;
              }
              const coalesce =
                deliveredPayload && ownedDelivery?.coalescePayload;
              if (
                ownedDelivery &&
                !deliveredPayload &&
                hasModelPayload(result.value)
              ) {
                // A committed revocation can beat its notification to the
                // first payload. Read live authority before using the lease.
                await assertDelivery(signal, false);
                deliveredPayload = true;
              }
              observingFrames = true;
              if (result.value.type === 'finish') terminal = result.value;
              // Never forward provider-synthesized zeros, nor announce success
              // before the actual upstream body and durable receipt have settled.
              else if (result.value.type !== 'usage') {
                // The guarded writer already joins pending observation and
                // checks it at the synchronous write boundary.
                if (!observesDelivery || !ownedDelivery?.deliver)
                  await assertDelivery(signal);
                let frames = encodeModelFrame(result.value);
                if (coalesce) {
                  // Only read ahead through this event-loop turn. A pending
                  // provider read stays owned by the original iterator. Bound
                  // the buffer in bytes independently of provider framing.
                  const boundary = setImmediate();
                  let bytes = Buffer.byteLength(frames);
                  while (bytes < maxCoalescedModelBytes) {
                    signal.throwIfAborted();
                    const ready = await Promise.race([
                      next().catch(() => undefined),
                      boundary,
                    ]);
                    if (
                      !ready ||
                      ready.done ||
                      ready.value.type === 'finish' ||
                      ready.value.type === 'usage'
                    )
                      break;
                    const frame = encodeModelFrame(ready.value);
                    bytes += Buffer.byteLength(frame);
                    if (bytes > maxCoalescedModelBytes) break;
                    frames += frame;
                    pendingRead = undefined;
                  }
                }
                await sendObservedFrames(frames, signal);
              }
            }
            await transport.drain();
            transportDrained = true;
            if (ownedDelivery?.deliverTerminal) assertLocalCurrent(signal);
            else await assertCurrent(signal);
            const attempts = (await options.store.attempts(callId)).filter(
              (a) => a.kind === 'model',
            );
            const last = attempts.at(-1);
            if (
              terminal &&
              (terminal.reason.kind === 'error' ||
                terminal.reason.kind === 'aborted')
            ) {
              const failure = terminal.reason.failure;
              const failureCode =
                !last?.dispatchObserved && visualPredispatchFailure
                  ? visualPredispatchFailure
                  : failure.code;
              const interrupted =
                terminal.reason.kind === 'error' &&
                isModelConnectionFailure(failure.code, failure.message);
              // Only the authenticated managed stream can redeem this receipt.
              // Both the physical zero-byte join and every durable model
              // attempt must agree. There is no inference from provider text.
              const safeRetry =
                terminal.reason.kind === 'error' &&
                binding.native.attemptKind === 'assistant' &&
                request.headers['x-allrice-managed-model-selection'] !==
                  undefined &&
                !deliveredPayload &&
                attempts.length > 0 &&
                attempts.every((attempt) => {
                  const unsent = transport!.unsentFailure(attempt.id);
                  return (
                    attempt.dispatchObserved === false &&
                    attempt.outcome === 'failed' &&
                    attempt.httpStatus === null &&
                    unsent !== undefined &&
                    (unsent.stage === 'socket-connect' ||
                      unsent.stage === 'headers-ready' ||
                      unsent.stage === 'write-join') &&
                    retryableFirstWriteCodes.has(diagnosticCode(unsent.error))
                  );
                });
              if (!last)
                reportFailure(
                  'provider-stream',
                  new LlmError(
                    'Native provider ended before dispatch',
                    failure.code,
                  ),
                );
              const failedTerminal = {
                type: 'finish' as const,
                ...(safeRetry && { allriceNotDispatched: true }),
                reason: {
                  kind: terminal.reason.kind,
                  failure: new LlmError(
                    interrupted || safeRetry
                      ? modelConnectionInterruptedCopy
                      : (employeeVisualMentionFailureText(failureCode) ??
                          'Upstream model request failed'),
                    safeRetry
                      ? 'TRANSPORT'
                      : interrupted
                        ? 'CONNECTION_CLOSED'
                        : failureCode,
                    {
                      ...(failure.status === undefined
                        ? {}
                        : { status: failure.status }),
                      ...(failure.providerRetryAfterMs === undefined
                        ? {}
                        : {
                            providerRetryAfterMs: failure.providerRetryAfterMs,
                          }),
                      ...(failure.requestId === undefined
                        ? {}
                        : { requestId: failure.requestId }),
                      ...(failure.offloadImages === undefined
                        ? {}
                        : { offloadImages: failure.offloadImages }),
                    },
                  ).failure,
                },
              };
              terminalReply = failedTerminal;
            } else {
              if (
                !terminal ||
                !['stop', 'tool-calls', 'max-tokens'].includes(
                  terminal.reason.kind,
                )
              )
                throw new ModelGatewayError('PROVIDER_FAILED');
              if (
                !last ||
                last.outcome !== 'closed' ||
                last.httpStatus === null ||
                last.httpStatus < 200 ||
                last.httpStatus >= 300 ||
                !(
                  last.terminal === 'completed' ||
                  (terminal.reason.kind === 'max-tokens' &&
                    last.terminal === 'incomplete' &&
                    last.terminalReason === 'max_output_tokens')
                )
              )
                throw new ModelGatewayError('MISSING_UPSTREAM_TERMINAL');
              if (last.usage.usageComplete && last.usage.cacheUsageKnown) {
                const usage = last.usage;
                const frame = {
                  type: 'usage',
                  usage: {
                    inputTokens: usage.inputTokens! - usage.cachedInputTokens!,
                    outputTokens: usage.outputTokens!,
                    cacheReadTokens: usage.cachedInputTokens!,
                    totalTokens: usage.totalTokens!,
                  },
                } as const;
                if (ownedDelivery?.deliverTerminal) settledUsage = frame;
                else {
                  if (
                    ownedDelivery &&
                    (!observesDelivery || !ownedDelivery.deliver)
                  )
                    await assertDelivery(signal);
                  await sendObservedFrames(encodeModelFrame(frame), signal);
                }
              }
              terminalReply = terminal;
            }
          } catch (error) {
            if (
              requestStage === 'provider-stream' &&
              transport?.hasStartedAttempt
            )
              requestStage = 'provider-after-attempt';
            reportFailure(requestStage, error);
            // Business failure is a value until actual shutdown has joined. A
            // normal upstream refusal must not leave an unknown admission item.
            operationFailure = error;
            operationFailed = true;
            controller.abort(error);
          } finally {
            requestStage = 'provider-join';
            if (!exhausted && iterator) {
              controller.abort(new Error('model_gateway_iterator_closed'));
              try {
                await transport!.run(() => iterator!.return?.());
              } catch (error) {
                joined = false;
                joinFailure ??= error;
              } finally {
                // Some iterators return before an aborted lookahead settles.
                await pendingRead?.catch(() => undefined);
              }
            }
            try {
              if (!transportDrained) await transport?.drain();
            } catch (error) {
              // A receipt write can fail AFTER actual HTTP/transactions
              // joined. Retain its exact DB slot and business error, without
              // inventing still-running activity from an error code.
              operationFailure = operationFailed
                ? new ModelGatewayError('LEDGER_UNAVAILABLE', {
                    cause: new AggregateError(
                      [operationFailure, error],
                      'receipt and request failure',
                    ),
                  })
                : error;
              operationFailed = true;
              if (!transport!.joinKnown) {
                joined = false;
                joinFailure ??= error;
              }
            }
            try {
              await closeDelivery();
            } catch (error) {
              joined = false;
              joinFailure ??= error;
            }
          }
          if (!joined) {
            const error = new ModelGatewayError('LEDGER_UNAVAILABLE', {
              cause:
                operationFailed && operationFailure !== joinFailure
                  ? new AggregateError(
                      [operationFailure, joinFailure],
                      'request join unknown',
                    )
                  : joinFailure,
            });
            const previous = unconfirmedJoins.get(key);
            if (previous) previous.failures.push(error);
            else
              unconfirmedJoins.set(key, {
                binding: Object.freeze(binding.vm),
                failures: [error],
              });
            throw error;
          }
          if (operationFailed) reportFailure(requestStage, operationFailure);
          requestStage = 'admission-finish';
          return operationFailed
            ? { ok: false, error: operationFailure }
            : { ok: true, value: terminalReply! };
        },
        options.admission.recoverStoppedPermit
          ? (permit) => {
              unfinishedPermits.add(permit);
            }
          : undefined,
      );
      // The request observation joined before admission released. Use a new
      // observation for terminal delivery, without replaying the upstream.
      requestStage = 'terminal-delivery';
      if (ownedDelivery?.deliverTerminal) {
        try {
          await ownedDelivery.deliverTerminal(signal, (guard, observation) =>
            observation
              ? withLinkedAbortSignal([signal, observation], (current) =>
                  sendTerminal(terminalReply, guard, current),
                )
              : sendTerminal(terminalReply, guard),
          );
        } catch (error) {
          reportFailure('delivery-authorization', error);
          throw error;
        }
        response.end();
        return;
      }
      const terminalProofAgeMs = 950;
      using terminalSignalLink = ownedDelivery
        ? createLinkedAbortSignal([signal], { timeoutMs: 3_000 })
        : undefined;
      const terminalSignal = terminalSignalLink?.signal ?? signal;
      try {
        for (;;) {
          const startedAt = performance.now();
          await assertCurrent(terminalSignal);
          if (
            !ownedDelivery ||
            performance.now() - startedAt < terminalProofAgeMs
          )
            break;
        }
      } catch (error) {
        reportFailure('delivery-authorization', error);
        throw error;
      }
      // Once written, join the original transport's backpressure. An
      // authority deadline must not append a second terminal after a write.
      await sendTerminal(terminalReply);
      response.end();
    } catch (error) {
      reportFailure(requestStage, error);
      controller.abort(error);
      // Drain before any error response; a ledger failure supersedes an
      // apparently successful provider and keeps its unresolved DB lease.
      const code =
        error instanceof ModelGatewayError
          ? error.code
          : deniedByIdentityOrData(error)
            ? 'AUTHORIZATION_DENIED'
            : isModelConnectionClosed(error)
              ? 'CONNECTION_CLOSED'
              : 'PROVIDER_FAILED';
      const rebind = code === 'EXECUTION_REBIND_REQUIRED';
      if (!response.destroyed) {
        if (
          terminalWritten ||
          (ownedDelivery?.deliverTerminal && response.headersSent)
        ) {
          response.destroy();
          return;
        }
        if (!response.headersSent && code === 'INPUT_TOO_LARGE') {
          response.writeHead(413, { connection: 'close' }).end();
          return;
        }
        if (!response.headersSent)
          response.writeHead(
            rebind
              ? 200
              : code === 'DUPLICATE_CALL'
                ? 409
                : code === 'INVALID_INPUT' ||
                    employeeVisualMentionFailureText(code)
                  ? 400
                  : code === 'AUTHORIZATION_DENIED'
                    ? 403
                    : 503,
            { 'content-type': 'application/x-ndjson' },
          );
        // Before account streaming, the fixed protocol error is an HTTP
        // admission receipt. In particular, a deferred caller needs the
        // rebind code to retire its old execution without dispatching it.
        response.end(
          JSON.stringify({
            type: 'finish',
            reason: {
              kind: rebind ? 'aborted' : 'error',
              failure: new LlmError(
                code === 'CONNECTION_CLOSED'
                  ? modelConnectionInterruptedCopy
                  : (employeeVisualMentionFailureText(code) ??
                      'Host model gateway request failed'),
                code,
              ).failure,
            },
          }) + '\n',
        );
      }
    } finally {
      try {
        if (!joinedDelivery) await closeDelivery();
      } finally {
        response.off('close', onClose);
        active.delete(entry);
        finish();
      }
    }
  };
}
