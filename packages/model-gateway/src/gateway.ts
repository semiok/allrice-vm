import type { Sql } from 'postgres';
import { createHash, randomUUID } from 'node:crypto';
import { LlmError } from '@deepseek-ai/dsh-llm';
import type { StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  ModelGatewayError,
  MODEL_GATEWAY_CONTRACT_VERSION,
} from './contract.ts';
import type {
  ModelCallBinding,
  ModelGatewayAuthority,
  ModelGatewayAdmission,
  ModelGatewayPort,
  ModelGatewayStore,
  GatewayModelInput,
  GatewayProvider,
  ModelDispatchAuthority,
  ModelPredispatchFailure,
} from './contract.ts';
import { PersonVmError } from '@allrice/person-vm';
import type {
  PersonVmAdmissionPermit,
  PersonVmBinding,
} from '@allrice/person-vm';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createMeteredTransport, installScopedFetch } from './transport.ts';
import { runGatewayAdmission } from './admission.ts';

// Allow long DSH contexts and tool histories on the JSON wire. Images travel
// as attachment references and resolve separately on the Host.
const maxModelInputBytes = 8 * 1024 * 1024;
const inputKeys = [
  'messages',
  'system',
  'tools',
  'toolHistory',
  'temperature',
  'maxTokens',
  'stop',
  'reasoningEffort',
  'purpose',
];
export function decodeGatewayInput(value: unknown): GatewayModelInput {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ModelGatewayError('INVALID_INPUT');
  const input = value as Record<string, unknown>;
  if (
    Object.keys(input).some((key) => !inputKeys.includes(key)) ||
    !Array.isArray(input.messages)
  )
    throw new ModelGatewayError('INVALID_INPUT');
  for (const message of input.messages) {
    if (
      !message ||
      typeof message !== 'object' ||
      !['system', 'user', 'assistant', 'tool', 'developer'].includes(
        message.role,
      ) ||
      !Array.isArray(message.content)
    )
      throw new ModelGatewayError('INVALID_INPUT');
  }
  if (input.system !== undefined && typeof input.system !== 'string')
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.tools !== undefined &&
    (!Array.isArray(input.tools) ||
      input.tools.some(
        (tool) =>
          !tool ||
          typeof tool.name !== 'string' ||
          typeof tool.description !== 'string' ||
          !tool.parameters ||
          typeof tool.parameters !== 'object' ||
          Array.isArray(tool.parameters),
      ))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.temperature !== undefined &&
    (typeof input.temperature !== 'number' ||
      !Number.isFinite(input.temperature))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.maxTokens !== undefined &&
    (typeof input.maxTokens !== 'number' ||
      !Number.isSafeInteger(input.maxTokens) ||
      input.maxTokens <= 0)
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.stop !== undefined &&
    (!Array.isArray(input.stop) ||
      input.stop.some((s) => typeof s !== 'string'))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.reasoningEffort !== undefined &&
    typeof input.reasoningEffort !== 'string'
  )
    throw new ModelGatewayError('INVALID_INPUT');
  if (
    input.purpose !== undefined &&
    !['compaction', 'session-title'].includes(String(input.purpose))
  )
    throw new ModelGatewayError('INVALID_INPUT');
  // Message/tool semantics remain DSH's public contract. These checks enforce
  // the wire boundary, never infer intent, identity or permissions from content.
  return input as unknown as GatewayModelInput;
}

function assertBinding(b: ModelCallBinding): void {
  const strings = [
    b.vm.vmId,
    b.vm.personId,
    b.vm.organizationId,
    b.vm.instanceId,
    b.execution.runId,
    b.execution.executionId,
    b.employeeInstanceId,
    b.employeeRelease,
    b.allriceThreadRef,
    b.native.instanceId,
    b.native.profile,
    b.native.sessionId,
    b.native.rootSessionId,
    b.native.callId,
    b.executionGeneration,
    b.gatewayRelease,
    b.provider,
    b.model,
  ];
  if (
    strings.some((s) => typeof s !== 'string' || !s.trim()) ||
    !Number.isSafeInteger(b.vm.leaseEpoch) ||
    b.vm.leaseEpoch <= 0 ||
    b.context.actor.type !== 'user' ||
    b.context.actor.id !== b.vm.personId ||
    b.context.organizationId !== b.vm.organizationId ||
    (b.native.sessionId === b.native.rootSessionId) !==
      (b.native.parentSessionId === null) ||
    (b.native.accountSubagent &&
      b.native.parentSessionId !== b.native.rootSessionId) ||
    (b.native.parentSessionId !== null &&
      (!b.native.parentSessionId.trim() ||
        b.native.parentSessionId === b.native.sessionId))
  )
    throw new ModelGatewayError('BINDING_INVALID');
}
const vmKey = (vm: PersonVmBinding) =>
  JSON.stringify([
    vm.vmId,
    vm.personId,
    vm.organizationId,
    vm.instanceId,
    vm.leaseEpoch,
  ]);
async function readInput(
  request: IncomingMessage,
  signal: AbortSignal,
): Promise<GatewayModelInput> {
  const length = request.headers['content-length'];
  if (length && Number(length) > maxModelInputBytes)
    throw new ModelGatewayError('INPUT_TOO_LARGE');
  const chunks: Buffer[] = [];
  let bytes = 0;
  const onAbort = () => request.destroy();
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    signal.throwIfAborted();
    // Keep the socket writable on an early exit so the peer receives the 413.
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted();
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > maxModelInputBytes)
        throw new ModelGatewayError('INPUT_TOO_LARGE');
      chunks.push(buffer);
    }
    signal.throwIfAborted();
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
  try {
    return decodeGatewayInput(
      JSON.parse(Buffer.concat(chunks).toString('utf8')),
    );
  } catch (cause) {
    throw new ModelGatewayError('INVALID_INPUT', { cause });
  }
}
async function send(
  response: ServerResponse,
  chunk: StreamChunk,
  signal: AbortSignal,
  assertObserved?: () => void,
): Promise<void> {
  signal.throwIfAborted();
  if (response.destroyed) throw new ModelGatewayError('ADMISSION_CLOSED');
  const frame = JSON.stringify(chunk) + '\n';
  assertObserved?.();
  if (response.write(frame)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      response.off('drain', onDrain);
      response.off('close', onClose);
      signal.removeEventListener('abort', onClose);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new ModelGatewayError('ADMISSION_CLOSED'));
    };
    response.once('drain', onDrain);
    response.once('close', onClose);
    signal.addEventListener('abort', onClose, { once: true });
    if (signal.aborted) onClose();
  });
}

export type PreparedModelReferences = {
  messages: GatewayModelInput['messages'];
  withCurrent(
    signal: AbortSignal,
    authority: ModelDispatchAuthority | void,
    dispatch: (
      transaction?: Sql,
      assertSourcesCurrent?: () => void,
    ) => Promise<void>,
    transaction?: Sql,
  ): Promise<void>;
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
  'D_ENTRY_ACCOUNT_HOST_FENCE',
  'D_ENTRY_AUTHORITY_CLOSED',
  'D_ENTRY_AUTHORITY_DISCONNECTED',
  'D_ENTRY_AUTHORITY_FENCE_TIMEOUT',
  'D_ENTRY_BUSINESS_ATTRIBUTION_DENIED',
  'D_ENTRY_FOLLOW_AUTHORITY_EXPIRED',
  'D_ENTRY_FOLLOW_AUTHORITY_PENDING',
  'MEMORY_CONTEXT_BUDGET_EXHAUSTED',
  'MEMORY_CONTEXT_UNAVAILABLE',
  'PRINCIPAL_EMPLOYEE_SESSION_DENIED',
  'model_gateway_client_disconnected',
  'model_gateway_binding_revoked',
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
function diagnosticCode(error: unknown): string {
  if (error instanceof ModelGatewayError || error instanceof PersonVmError)
    return error.code;
  if (
    error instanceof LlmError &&
    nativeDiagnosticCodes.has(error.failure.code)
  )
    return error.failure.code;
  if (error instanceof DOMException) {
    if (error.name === 'AbortError') return 'ABORTED';
    if (error.name === 'TimeoutError') return 'TIMEOUT';
  }
  if (error instanceof Error) {
    const { message, name } = error;
    if (name === 'ZodError') return 'SCHEMA_INVALID';
    if (localDiagnosticCodes.has(message)) return message;
    const code = 'code' in error ? error.code : undefined;
    if (code === 'authorization_denied') return 'AUTHORIZATION_DENIED';
    if (
      typeof code === 'string' &&
      /^[0-9][0-9A-Z]{4}$/.test(code) &&
      name === 'PostgresError'
    )
      return code;
    if (error instanceof TypeError) return 'TYPE_ERROR';
  }
  return 'UNKNOWN';
}

function hasModelPayload(chunk: StreamChunk) {
  switch (chunk.type) {
    case 'block-start':
    case 'usage':
    case 'finish':
      return false;
    case 'text-delta':
    case 'reasoning-delta':
      return chunk.text.trim().length > 0;
    case 'tool-call-delta':
      return Boolean(
        chunk.id.trim() || chunk.name?.trim() || chunk.argumentsDelta.trim(),
      );
    case 'block-end': {
      const { block } = chunk;
      if (block.type === 'text' || block.type === 'reasoning')
        return block.text.trim().length > 0;
      if (block.type === 'tool-call')
        return Boolean(
          block.id.trim() || block.name.trim() || block.arguments.trim(),
        );
      return true;
    }
    default:
      return true;
  }
}

/** Inert until a trusted host explicitly creates and mounts it. */
export function createModelGateway(options: {
  ownerId: string;
  authority: ModelGatewayAuthority;
  store: ModelGatewayStore;
  provider: GatewayProvider | ((binding: ModelCallBinding) => GatewayProvider);
  admission: ModelGatewayAdmission;
  /** Host-owned context selected for the authenticated, redeemed attempt. */
  readTrustedContext?(
    binding: ModelCallBinding,
    signal: AbortSignal,
    phase: 'seal' | 'dispatch',
  ): Promise<string | undefined>;
  withTrustedContext?(
    binding: ModelCallBinding,
    signal: AbortSignal,
    authority: ModelDispatchAuthority | void,
    dispatch: (document: string, transaction?: Sql) => Promise<void>,
  ): Promise<void>;
  prepareReferences?(
    binding: ModelCallBinding,
    messages: GatewayModelInput['messages'],
    signal: AbortSignal,
  ): Promise<PreparedModelReferences | undefined>;
  confirmTransportStopped?(
    ownerId: string,
    signal: AbortSignal,
  ): Promise<string>;
}): ModelGatewayPort {
  if (
    !options.ownerId.trim() ||
    options.admission.participant.participant !== 'gateway'
  )
    throw new ModelGatewayError('BINDING_INVALID');
  const uninstall = installScopedFetch();
  const active = new Set<{
    key: string;
    controller: AbortController;
    done: Promise<void>;
  }>();
  let closed = false;
  const revoked = new Set<string>();
  // The request callback may finish without proving the underlying join.
  // Keep the failure after it leaves the active set, scoped to its VM epoch.
  const unfinishedPermits = new Set<PersonVmAdmissionPermit>();
  async function releaseStoppedPermits(signal: AbortSignal) {
    const recover = options.admission.recoverStoppedPermit;
    if (!recover) return;
    for (const permit of unfinishedPermits) {
      await recover(permit, signal);
      unfinishedPermits.delete(permit);
    }
  }
  const unconfirmedJoins = new Map<
    string,
    { binding: PersonVmBinding; failures: ModelGatewayError[] }
  >();
  function incompleteJoin(record: {
    binding: PersonVmBinding;
    failures: ModelGatewayError[];
  }) {
    return Object.assign(
      new ModelGatewayError('LEDGER_UNAVAILABLE', {
        cause: new AggregateError(
          record.failures,
          'Model transport join unconfirmed',
        ),
      }),
      { binding: record.binding },
    );
  }
  return {
    admission: options.admission.participant,
    async issueReference(binding, hostSignal, issue) {
      assertBinding(binding);
      const key = vmKey(binding.vm);
      const controller = new AbortController();
      const signal = AbortSignal.any([hostSignal, controller.signal]);
      if (closed || revoked.has(key))
        throw new ModelGatewayError('ADMISSION_CLOSED');
      const task = runGatewayAdmission(
        options.admission,
        binding,
        `${options.ownerId}:reference:${randomUUID()}`,
        signal,
        async (active, activate) => {
          try {
            await activate();
            active.throwIfAborted();
            await options.authority.assertCall(binding, active);
            return { ok: true, value: await issue(active) };
          } catch (error) {
            return { ok: false, error };
          }
        },
        options.admission.recoverStoppedPermit
          ? (permit) => {
              unfinishedPermits.add(permit);
            }
          : undefined,
      );
      const entry = {
        key,
        controller,
        done: task.then(
          () => {},
          () => {},
        ),
      };
      active.add(entry);
      try {
        return await task;
      } finally {
        active.delete(entry);
      }
    },
    async handle(request, response, bindingInput, hostSignal) {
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
      ) => {
        if (diagnosed) return;
        diagnosed = true;
        try {
          console.warn('[model-gateway] request checkpoint failed', {
            stage,
            code: diagnosticCode(error),
            errorName: diagnosticErrorName(error),
            ...(callId && { callId }),
            ...(!callId && { nativeCallId: binding.native.callId }),
          });
        } catch {
          // A diagnostic must leave transport and admission cleanup reachable.
        }
      };
      let delivery: AbortSignal | undefined;
      let ownedDelivery: ReturnType<
        NonNullable<ModelGatewayAuthority['openDelivery']>
      >;
      try {
        ownedDelivery = options.authority.openDelivery?.(
          binding,
          AbortSignal.any([hostSignal, controller.signal]),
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
        (joinedDelivery ??= Promise.resolve().then(() =>
          ownedDelivery?.close(),
        ));
      const signal = AbortSignal.any([
        hostSignal,
        controller.signal,
        ...(delivery ? [delivery] : []),
      ]);
      let terminalWritten = false;
      const sendTerminal = (
        reply: StreamChunk,
        guard?: () => void,
        active = signal,
      ) =>
        send(response, reply, active, () => {
          guard?.();
          terminalWritten = true;
        });
      const assertDelivery = async (
        active: AbortSignal,
        observingFrames = true,
      ) => {
        try {
          active.throwIfAborted();
          const observed = options.authority.assertDeliveryObserved;
          if (delivery && observed && (!ownedDelivery || observingFrames)) {
            delivery.throwIfAborted();
            await observed(binding, active);
            delivery.throwIfAborted();
            active.throwIfAborted();
          } else await assertCurrent(active);
        } catch (error) {
          if (!joinedDelivery) reportFailure('delivery-authorization', error);
          throw error;
        }
      };
      const sendObserved = (chunk: StreamChunk, active: AbortSignal) =>
        ownedDelivery?.deliver
          ? ownedDelivery.deliver(active, (guard) =>
              send(response, chunk, active, guard),
            )
          : send(response, chunk, active);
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
      const assertCurrent = async (currentSignal: AbortSignal) => {
        currentSignal.throwIfAborted();
        if (closed || revoked.has(key))
          throw new ModelGatewayError('ADMISSION_CLOSED');
        await options.authority.assertCall(binding, currentSignal);
        currentSignal.throwIfAborted();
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
            let transport:
              ReturnType<typeof createMeteredTransport> | undefined;
            let iterator: AsyncIterator<StreamChunk> | undefined;
            let exhausted = false;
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
              let trustedContext: string | undefined;
              if (options.readTrustedContext && !received.purpose) {
                requestStage = 'memory-context';
                await assertDelivery(signal, false);
                trustedContext = await options.readTrustedContext(
                  binding,
                  signal,
                  'seal',
                );
                await assertDelivery(signal, false);
              }
              requestStage = 'file-references';
              const references = received.purpose
                ? undefined
                : await options.prepareReferences?.(
                    binding,
                    received.messages,
                    signal,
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
              const input = references
                ? { ...withSystem, messages: references.messages }
                : withSystem;
              const serialized = JSON.stringify(input);
              if (
                (trustedContext || references) &&
                Buffer.byteLength(serialized) > maxModelInputBytes
              )
                throw new ModelGatewayError('INPUT_TOO_LARGE');
              const digest =
                'sha256:' +
                createHash('sha256').update(serialized).digest('hex');
              requestStage = 'provider-selection';
              const provider =
                typeof options.provider === 'function'
                  ? options.provider(binding)
                  : options.provider;
              requestStage = 'claim-call';
              callId = await options.store.claimCall(binding, digest);
              requestStage = 'provider-stream';
              const accountDispatch =
                ownedDelivery || binding.provider === 'openai-codex'
                  ? options.authority.withAccountModelDispatch
                  : undefined;
              const requireCompleteBody =
                options.authority.requiresCompleteModelRequest?.(binding) ===
                true;
              if (requireCompleteBody && !accountDispatch)
                throw new ModelGatewayError('AUTHORIZATION_DENIED');
              transport = createMeteredTransport({
                ...options,
                provider,
                binding,
                callId,
                requireCompleteBody,
                signal,
                assertCurrent,
                activate,
                onPredispatchFailure: reportFailure,
                // Observe at a real capacity wait or before connecting.
                // Neither should charge the lease for native preparation.
                observeModelDelivery: ownedDelivery
                  ? (active) => assertDelivery(active)
                  : undefined,
                canDispatchModel:
                  ownedDelivery?.canDispatch?.bind(ownedDelivery),
                waitForModelDelivery: Boolean(ownedDelivery?.deliver),
                retryModelDelivery:
                  ownedDelivery?.retryBeforeDispatch?.bind(ownedDelivery),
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
                        const wire = (
                          transaction?: Sql,
                          assertSourcesCurrent?: () => void,
                        ) => {
                          const sendAuthorized: typeof dispatch = (
                            tx,
                            assertAccountCurrent,
                          ) =>
                            dispatch(tx, () => {
                              assertAccountCurrent?.();
                              assertSourcesCurrent?.();
                            });
                          return accountDispatch
                            ? accountDispatch(
                                binding,
                                active,
                                authority,
                                input.reasoningEffort,
                                sendAuthorized,
                                transaction,
                              )
                            : sendAuthorized(transaction);
                        };
                        const send = (transaction?: Sql) =>
                          references
                            ? references.withCurrent(
                                active,
                                authority,
                                (joined, assertSourcesCurrent) =>
                                  wire(
                                    joined ?? transaction,
                                    assertSourcesCurrent,
                                  ),
                                transaction,
                              )
                            : wire(transaction);
                        if (trustedContext === undefined) return send(locked);
                        if (locked || !options.withTrustedContext)
                          throw new ModelGatewayError('AUTHORIZATION_DENIED');
                        await options.withTrustedContext(
                          binding,
                          active,
                          authority,
                          (document, transaction) => {
                            if (
                              document !== trustedContext ||
                              (references && !transaction)
                            )
                              throw new ModelGatewayError(
                                'AUTHORIZATION_DENIED',
                              );
                            return send(transaction);
                          },
                        );
                      },
              });
              iterator = transport.run(() => {
                const source = provider.stream(
                  binding,
                  input,
                  signal,
                  reportFailure,
                );
                return source[Symbol.asyncIterator]();
              });
              response.writeHead(200, {
                'content-type': 'application/x-ndjson',
                'cache-control': 'no-store',
                'x-allrice-model-contract': String(
                  MODEL_GATEWAY_CONTRACT_VERSION,
                ),
              });
              let terminal:
                Extract<StreamChunk, { type: 'finish' }> | undefined;
              let observingFrames = false;
              let deliveredPayload = false;
              for (;;) {
                await assertDelivery(signal, observingFrames);
                const result = await transport.run(() => iterator!.next());
                if (result.done) {
                  exhausted = true;
                  break;
                }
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
                await assertDelivery(signal);
                observingFrames = true;
                if (result.value.type === 'finish') terminal = result.value;
                // Never forward provider-synthesized zeros, nor announce success
                // before the actual upstream body and durable receipt have settled.
                else if (result.value.type !== 'usage')
                  await sendObserved(result.value, signal);
              }
              await transport.drain();
              await assertCurrent(signal);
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
                if (!last)
                  reportFailure(
                    'provider-stream',
                    new LlmError(
                      'Native provider ended before dispatch',
                      failure.code,
                    ),
                  );
                terminalReply = {
                  ...terminal,
                  reason: {
                    kind: terminal.reason.kind,
                    failure: new LlmError(
                      'Upstream model request failed',
                      failure.code,
                      {
                        ...(failure.status === undefined
                          ? {}
                          : { status: failure.status }),
                        ...(failure.providerRetryAfterMs === undefined
                          ? {}
                          : {
                              providerRetryAfterMs:
                                failure.providerRetryAfterMs,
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
                  if (ownedDelivery) await assertDelivery(signal);
                  await sendObserved(
                    {
                      type: 'usage',
                      usage: {
                        inputTokens:
                          usage.inputTokens! - usage.cachedInputTokens!,
                        outputTokens: usage.outputTokens!,
                        cacheReadTokens: usage.cachedInputTokens!,
                        totalTokens: usage.totalTokens!,
                      },
                    },
                    signal,
                  );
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
                }
              }
              try {
                await transport?.drain();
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
              sendTerminal(
                terminalReply,
                guard,
                observation ? AbortSignal.any([signal, observation]) : signal,
              ),
            );
          } catch (error) {
            reportFailure('delivery-authorization', error);
            throw error;
          }
          response.end();
          return;
        }
        const terminalProofAgeMs = 950;
        const terminalSignal = ownedDelivery
          ? AbortSignal.any([signal, AbortSignal.timeout(3_000)])
          : signal;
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
          error instanceof ModelGatewayError ? error.code : 'PROVIDER_FAILED';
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
                  : code === 'INVALID_INPUT'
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
                failure: new LlmError('Host model gateway request failed', code)
                  .failure,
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
    },
    async revoke(binding) {
      const key = vmKey(binding);
      revoked.add(key);
      const entries = [...active].filter((entry) => entry.key === key);
      for (const entry of entries)
        entry.controller.abort(new Error('model_gateway_binding_revoked'));
      await Promise.all(entries.map((entry) => entry.done));
      const incomplete = unconfirmedJoins.get(key);
      if (incomplete) throw incompleteJoin(incomplete);
    },
    async reconcileClosedOwner(signal) {
      signal.throwIfAborted();
      if (!closed || active.size || !options.confirmTransportStopped)
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      const evidence = await options.confirmTransportStopped(
        options.ownerId,
        signal,
      );
      signal.throwIfAborted();
      if (!evidence.trim()) throw new ModelGatewayError('AUTHORIZATION_DENIED');
      await releaseStoppedPermits(signal);
      const released = await options.store.reconcileOwner(
        options.ownerId,
        evidence,
      );
      unconfirmedJoins.clear();
      uninstall();
      return released;
    },
    async reconcileOwner(context, ownerId, signal) {
      signal.throwIfAborted();
      const recoveringClosedOwner =
        ownerId === options.ownerId && closed && active.size === 0;
      const evidence = await options.authority.confirmOwnerStopped(
        context,
        ownerId,
        signal,
      );
      signal.throwIfAborted();
      if (!evidence.evidenceRef.trim())
        throw new ModelGatewayError('AUTHORIZATION_DENIED');
      if (recoveringClosedOwner) await releaseStoppedPermits(signal);
      const released = await options.store.reconcileOwner(
        ownerId,
        evidence.evidenceRef,
      );
      if (recoveringClosedOwner && active.size === 0) {
        // The stop proof was accepted before beginning the durable write.
        // Once it commits, carry the count and finish the local fence even
        // if the maintenance caller canceled while the ledger was settling.
        unconfirmedJoins.clear();
        uninstall();
        return released;
      }
      signal.throwIfAborted();
      return released;
    },
    async close() {
      closed = true;
      for (const entry of active)
        entry.controller.abort(new Error('model_gateway_closed'));
      await Promise.all([...active].map((entry) => entry.done));
      if (unconfirmedJoins.size)
        // A detached provider can still inherit a stopped metered scope. Keep
        // its fence installed until this exact closed owner is recovered.
        throw new AggregateError(
          [...unconfirmedJoins.values()].map(incompleteJoin),
          'Model gateway join unconfirmed',
        );
      uninstall();
    },
    ledger: {
      async summarize(context, signal) {
        const identity = await options.authority.authorizeUsage(
          context,
          signal,
        );
        signal.throwIfAborted();
        if (
          context.actor.type !== 'user' ||
          identity.personId !== context.actor.id ||
          identity.organizationId !== context.organizationId
        )
          throw new ModelGatewayError('AUTHORIZATION_DENIED');
        return options.store.usage(identity.personId, identity.organizationId);
      },
    },
  };
}
