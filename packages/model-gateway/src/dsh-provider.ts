import type { McpModelHistoryPin } from '@allrice/contracts/d-entry-model-disclosure-wire';
import {
  MODEL_PERSONAL_MEMORY_HEADER,
  MODEL_PERSONAL_MEMORY_FIELD,
  projectPersonalMemory,
} from './memory-frames.ts';
import {
  BlockAssembler,
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
} from './native-llm.ts';
import type {
  GenerateOptions,
  LlmRuntime,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm';
import type {
  BrandMediaHistoryProof,
  ModelSourceHistoryProof,
  PersonalMemoryFrame,
} from '@allrice/contracts';
import {
  isModelConnectionFailure,
  modelConnectionInterruptedCopy,
} from '#model-connection';
import { isModelConnectionClosed } from './connection-read.ts';
import {
  isModelCallReference,
  MODEL_CALL_REFERENCE_HEADER,
  MODEL_CALL_RECIPIENT_HEADER,
  MODEL_GATEWAY_CONTRACT_VERSION,
  MODEL_MATERIAL_DISCLOSURE_HEADER,
  ModelGatewayError,
  type ModelMaterialDisclosure,
} from './contract.ts';

type TeamHistory = {
  teamHistorySubjects?: readonly string[];
  teamHistoryReturns?: readonly {
    runId: string;
    preferenceRevision?: number;
    memberIds: readonly string[];
  }[];
};

type TeamModelProof = TeamHistory & {
  mcpHistory?: readonly McpModelHistoryPin[];
  mcpTools?: readonly McpModelHistoryPin[];
  delegationOffered?: true;
  grantEpoch?: string;
  subagentGrantEpoch?: string;
  revoked?: AbortSignal;
  validateToolCallIds?: true;
  assertCurrent?(signal: AbortSignal): Promise<void>;
  recordDispatch?(): void;
  recordPersonalMemory?(
    digest: string | undefined,
    messages: GenerateOptions['messages'],
    currentMaterial?: readonly ModelSourceHistoryProof[],
  ): void;
};

type AccountModelHistory = {
  request: GenerateOptions;
  grant?: string;
  history?: BrandMediaHistoryProof[];
  memoryFrames?: readonly PersonalMemoryFrame[];
};

type RecordMaterialDisclosure = (disclosure: ModelMaterialDisclosure) => void;
type IssuedGuestModelCall = {
  release(): void | Promise<void>;
  recordMaterialDisclosure?: RecordMaterialDisclosure;
} & ({ reference: string; recipient?: string } | { managedSelection: string });

type ManagedGuestModelCall = {
  readonly provider: string;
  readonly model: string;
  readonly modelInfo?: LlmResolvedModelInfo;
  readonly models?: readonly {
    model: string;
    modelInfo: LlmResolvedModelInfo;
  }[];
  readonly historicalModels?: readonly LlmResolvedModelInfo[];
  /** These local descriptors resolve native requests. Only the Host can admit a call. */
  readonly platformModels?: readonly LlmResolvedModelInfo[];
  platformModelDuringSync?(): { provider: string; model: string } | undefined;
  readonly lifetime?: AbortSignal;
  prepareSkillHistory?(
    request: GenerateOptions,
    signal: AbortSignal,
  ): Promise<{
    request: GenerateOptions;
    fence?: string;
    returnFileProofIds?: readonly string[];
  }>;
  observeSkillLoadContext?(
    request: GenerateOptions,
    invocation?: AbortSignal,
    hideLoads?: boolean,
  ): void;
  prepareAccountModelHistory?(
    request: GenerateOptions,
  ): Promise<AccountModelHistory>;
  prepareTeamModelRequest?(request: GenerateOptions): Promise<
    | ({
        request: GenerateOptions;
        projectHistory?(request: GenerateOptions): Promise<AccountModelHistory>;
        completeRequest?(
          request: GenerateOptions,
          grants: readonly (string | undefined)[],
        ): GenerateOptions;
        finalize?(
          request: GenerateOptions,
        ): TeamModelProof & { request?: GenerateOptions };
      } & TeamModelProof)
    | undefined
  >;
  /** The authorized native invocation delivers a reference for this call
   * before the adapter sends its first request. The adapter never mints one. */
  resolveCallReference(
    selection: Readonly<
      {
        provider: string;
        model: string;
        sessionId: NonNullable<GenerateOptions['sessionId']>;
        teamGrantEpoch?: string;
        teamDelegationOffered?: true;
        subagentGrantEpoch?: string;
        mcpHistory?: readonly McpModelHistoryPin[];
        mcpTools?: readonly McpModelHistoryPin[];
        brandMediaGrant?: string;
        brandMediaHistory?: readonly BrandMediaHistoryProof[];
        skillHistoryFence?: string;
        returnFileProofIds?: readonly string[];
      } & TeamHistory
    >,
    signal: AbortSignal,
    purpose?: GenerateOptions['purpose'],
    invocation?: AbortSignal,
    reasoningEffort?: GenerateOptions['reasoningEffort'],
  ): Promise<string | IssuedGuestModelCall>;
  readonly managedStream?: true;
};
import type {
  DshGatewayRoute,
  GatewayProvider,
  ModelCallBinding,
  ModelVisualReference,
} from './contract.ts';

export type DshGatewayStreamScope = (
  binding: ModelCallBinding,
  signal: AbortSignal,
  stream: () => AsyncIterable<StreamChunk>,
  visualReferences?: readonly ModelVisualReference[],
) => AsyncIterable<StreamChunk>;

/** Use the existing host subscription loader's LlmRuntime, including its
 * credentials/refresh implementation. This function never opens credentials.
 * The loader's pinned provider profile must use HTTP SSE, not websocket/auto. */
export function createDshGatewayProvider(
  llm: Pick<LlmRuntime, 'prepareCall'> &
    Partial<Pick<LlmRuntime, 'resolveModelInfo'>>,
  route: DshGatewayRoute,
  fetchOwned?: GatewayProvider['fetchOwned'],
  assertDispatchCurrent?: GatewayProvider['assertDispatchCurrent'],
  scopeStream?: DshGatewayStreamScope,
  confirmTransportClosed?: GatewayProvider['confirmTransportClosed'],
  readModelInfo?: (signal: AbortSignal) => Promise<LlmResolvedModelInfo>,
): GatewayProvider {
  return {
    classify: route.classify,
    async assertVisualInput(signal) {
      if (!scopeStream)
        throw new ModelGatewayError('REFERENCE_VISUAL_MODEL_REQUIRED');
      const info = await (readModelInfo
        ? readModelInfo(signal)
        : llm.resolveModelInfo?.(route.provider, route.model, signal));
      signal.throwIfAborted();
      if (!info?.inputModalities?.includes('image'))
        throw new ModelGatewayError('REFERENCE_VISUAL_MODEL_REQUIRED');
    },
    ...(route.hostedWebSearch
      ? {
          hostedWebSearch: Object.freeze({
            provider: route.provider,
            model: route.model,
          }),
        }
      : {}),
    ...(confirmTransportClosed ? { requireTransportProof: true as const } : {}),
    fetchOwned,
    assertDispatchCurrent,
    confirmTransportClosed,
    async *stream(
      binding,
      input,
      signal,
      onPredispatchFailure,
      visualReferences,
      onPreparedReasoningEffort,
    ) {
      const boundEffort = binding.accountModelSelection?.reasoningEffort;
      const nativeEffort = boundEffort === 'none' ? undefined : boundEffort;
      if (
        binding.provider !== route.provider ||
        binding.model !== route.model ||
        (binding.accountModelSelection !== undefined &&
          binding.native.attemptKind === 'assistant' &&
          nativeEffort !== input.reasoningEffort) ||
        route.transport !== 'sse'
      )
        throw new ModelGatewayError('BINDING_INVALID');
      const kind = binding.native.attemptKind;
      const titleModelInfo =
        kind === 'session-title' && kind === input.purpose && readModelInfo;
      let prepared;
      try {
        const selectedEffort =
          boundEffort === undefined ? input.reasoningEffort : nativeEffort;
        // Native titles select the least supported effort.
        // Compaction follows the admitted conversation choice.
        const effort = titleModelInfo
          ? (await titleModelInfo(signal)).reasoning?.efforts[0]?.id
          : selectedEffort === undefined
            ? undefined
            : ReasoningEffortId(selectedEffort);
        prepared = await llm.prepareCall(
          {
            provider: route.provider,
            model: route.model,
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
            ...(input.temperature === undefined
              ? {}
              : { temperature: input.temperature }),
            ...(input.maxTokens === undefined
              ? {}
              : { maxTokens: input.maxTokens }),
            ...(input.stop === undefined ? {} : { stop: input.stop }),
          },
          signal,
        );
        if (
          visualReferences?.length &&
          (!scopeStream || !prepared.inputModalities?.includes('image'))
        )
          throw new ModelGatewayError('REFERENCE_VISUAL_MODEL_REQUIRED');
        onPreparedReasoningEffort?.(prepared.config.reasoningEffort);
      } catch (error) {
        onPredispatchFailure?.('prepare-call', error);
        throw error;
      }
      const stream = () =>
        prepared.stream({
          ...input,
          // Guest replay metadata is never authority to replay native OpenAI
          // items under a shared Host credential. Use DSH's normal neutral
          // history conversion on this route, retaining text and tool history.
          ...(binding.accountModelSelection?.credentialRevision !== undefined ||
          route.provider === 'openai' ||
          route.provider === 'deepseek'
            ? {
                messages: input.messages.map((message) => {
                  if (message.role !== 'assistant') return message;
                  const source = { ...message.source };
                  delete source.replayState;
                  return { ...message, source };
                }),
              }
            : {}),
          ...prepared.config,
          ...(titleModelInfo && {
            reasoningEffort: prepared.config.reasoningEffort,
          }),
          signal,
          sessionId: binding.native.sessionId as GenerateOptions['sessionId'],
        });
      yield* scopeStream
        ? scopeStream(binding, signal, stream, visualReferences)
        : stream();
    },
  };
}

/** Guest-side public DSH provider seam. The host supplies the managed endpoint
 * and optional VM-local egress capability, never an upstream model credential.
 * Neither supplies person/tenant authority. No reconnect, retry, credential
 * refresh or tool protocol is invented here. */
export class GatewayLlmAdapter extends LlmAdapter {
  constructor(
    private readonly endpoint: string,
    private readonly egressCapability?: string,
    private readonly managed?: ManagedGuestModelCall,
  ) {
    super();
  }
  override async listModels(provider: string) {
    const route = this.managed;
    if (!route || route.provider !== provider)
      return super.listModels(provider);
    route.lifetime?.throwIfAborted();
    if (!route.models) return [await this.resolveModel(provider, route.model)];
    const models = route.models.map(({ modelInfo }) => modelInfo);
    const selected = route.platformModelDuringSync?.();
    if (
      selected?.provider !== provider ||
      models.some(({ id }) => id === selected.model)
    )
      return models;
    const authorized = route.platformModels?.find(
      ({ id }) => id === selected.model,
    );
    return authorized ? [...models, authorized] : models;
  }
  override async resolveModel(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ) {
    const route = this.managed;
    if (!route) return super.resolveModel(provider, model, signal);
    signal?.throwIfAborted();
    route.lifetime?.throwIfAborted();
    if (route.provider !== provider)
      throw new ModelGatewayError('BINDING_INVALID');
    if (route.models) {
      const found = route.models.find((value) => value.model === model);
      if (found) return found.modelInfo;
    } else if (route.model === model) {
      return route.modelInfo ?? super.resolveModel(provider, model, signal);
    }
    const platform = route.platformModels?.find(({ id }) => id === model);
    if (platform) return platform;
    // Native image admission and compaction size retained history from its
    // recorded model. Historical descriptors never appear in listModels or
    // confer authority to stream against that model.
    const historical = route.historicalModels?.find(
      (info) => info.provider === provider && info.id === model,
    );
    if (!historical) throw new ModelGatewayError('BINDING_INVALID');
    return {
      ...historical,
      inputModalities: route.modelInfo?.inputModalities,
    };
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    let reference: string | undefined;
    let recipient: string | undefined;
    let managedSelection: string | undefined;
    const invocation = options.signal;
    let signal =
      options.signal && this.managed?.lifetime
        ? AbortSignal.any([options.signal, this.managed.lifetime])
        : options.signal;
    let release: (() => void | Promise<void>) | undefined;
    let validateToolCallIds: true | undefined;
    let recordPersonalMemory: TeamModelProof['recordPersonalMemory'];
    let recordMaterialDisclosure: RecordMaterialDisclosure | undefined;
    try {
      if (this.managed) {
        const { provider, model, sessionId } = options;
        if (
          provider !== this.managed.provider ||
          (this.managed.models
            ? !this.managed.models.some((value) => value.model === model) &&
              !this.managed.platformModels?.some(({ id }) => id === model)
            : model !== this.managed.model) ||
          !sessionId ||
          !signal
        )
          throw new ModelGatewayError('BINDING_INVALID');
        signal.throwIfAborted();
        const projected = await this.managed.prepareTeamModelRequest?.(options);
        if (projected) options = projected.request;
        const history = await (projected?.projectHistory?.(options) ??
          this.managed.prepareAccountModelHistory?.(options));
        if (history) options = history.request;
        const finalized = projected?.finalize?.(options);
        if (finalized?.request) options = finalized.request;
        const team = finalized ?? projected;
        if (team?.revoked) signal = AbortSignal.any([signal, team.revoked]);
        const skill = await this.managed.prepareSkillHistory?.(options, signal);
        if (skill) options = skill.request;
        signal.throwIfAborted();
        const selection = {
          provider,
          model,
          sessionId,
          ...(team?.grantEpoch && { teamGrantEpoch: team.grantEpoch }),
          ...(team?.delegationOffered && {
            teamDelegationOffered: true as const,
          }),
          ...(team?.teamHistorySubjects?.length && {
            teamHistorySubjects: team.teamHistorySubjects,
          }),
          ...(team?.teamHistoryReturns?.length && {
            teamHistoryReturns: team.teamHistoryReturns,
          }),
          ...(team?.mcpHistory?.length && { mcpHistory: team.mcpHistory }),
          ...(team?.mcpTools?.length && { mcpTools: team.mcpTools }),
          ...(team?.subagentGrantEpoch && {
            subagentGrantEpoch: team.subagentGrantEpoch,
          }),
          ...(history?.grant && { brandMediaGrant: history.grant }),
          ...(history?.history?.length && {
            brandMediaHistory: history.history,
          }),
          ...(skill?.fence && { skillHistoryFence: skill.fence }),
          ...(skill?.returnFileProofIds?.length && {
            returnFileProofIds: skill.returnFileProofIds,
          }),
        };
        const issued = this.managed.managedStream
          ? await this.managed.resolveCallReference(
              selection,
              signal,
              options.purpose,
              invocation,
              options.reasoningEffort,
            )
          : options.purpose
            ? await this.managed.resolveCallReference(
                selection,
                signal,
                options.purpose,
              )
            : await this.managed.resolveCallReference(selection, signal);
        if (typeof issued === 'string') reference = issued;
        else {
          release = issued.release;
          recordMaterialDisclosure = issued.recordMaterialDisclosure;
          if ('managedSelection' in issued)
            managedSelection = issued.managedSelection;
          else {
            reference = issued.reference;
            recipient = issued.recipient;
          }
        }
        await team?.assertCurrent?.(signal);
        signal.throwIfAborted();
        if (managedSelection === undefined && !isModelCallReference(reference))
          throw new ModelGatewayError('BINDING_INVALID');
        validateToolCallIds = team?.validateToolCallIds;
        recordPersonalMemory = team?.recordPersonalMemory;
        const skillContext = options;
        if (history?.memoryFrames?.length) {
          const frames = new Map(
            history.memoryFrames.map(({ messageId, digest }) => [
              messageId,
              digest,
            ]),
          );
          options = {
            ...options,
            messages: options.messages.map((message) => {
              const digest =
                message.role === 'assistant'
                  ? frames.get(message.id)
                  : undefined;
              return digest !== undefined
                ? { ...message, [MODEL_PERSONAL_MEMORY_FIELD]: digest }
                : message;
            }),
          };
        }
        // Authorization projections may remove the complete native call and
        // result. Add any proved, request-only correction after all of them.
        options =
          projected?.completeRequest?.(options, [
            selection.teamGrantEpoch,
            selection.subagentGrantEpoch,
            selection.brandMediaGrant,
            selection.skillHistoryFence,
          ]) ?? options;
        team?.recordDispatch?.();
        if (
          options.messages.some(
            (message) => MODEL_PERSONAL_MEMORY_FIELD in message,
          )
        )
          this.managed.observeSkillLoadContext?.(
            skillContext,
            invocation,
            true,
          );
        else this.managed.observeSkillLoadContext?.(skillContext, invocation);
      }
      yield* this.streamRequest(
        options,
        signal,
        reference,
        recipient,
        managedSelection,
        validateToolCallIds,
        recordPersonalMemory,
        recordMaterialDisclosure,
      );
    } catch (error) {
      if (
        !signal?.aborted &&
        (isModelConnectionClosed(error) ||
          (error instanceof TypeError &&
            isModelConnectionFailure(undefined, error.message)))
      )
        throw LlmError.fromFailure(
          {
            message: modelConnectionInterruptedCopy,
            code: 'CONNECTION_CLOSED',
          },
          { cause: error },
        );
      throw error;
    } finally {
      await release?.();
    }
  }
  private async *streamRequest(
    options: GenerateOptions,
    signal: AbortSignal | undefined,
    reference: string | undefined,
    recipient: string | undefined,
    managedSelection: string | undefined,
    validateToolCallIds: true | undefined,
    recordPersonalMemory: TeamModelProof['recordPersonalMemory'],
    recordMaterialDisclosure: RecordMaterialDisclosure | undefined,
  ): AsyncIterable<StreamChunk> {
    const {
      messages,
      system,
      tools,
      toolHistory,
      temperature,
      maxTokens,
      stop,
      reasoningEffort,
      purpose,
    } = options;
    const response = await fetch(this.endpoint, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        'x-allrice-model-contract': String(MODEL_GATEWAY_CONTRACT_VERSION),
        ...(reference === undefined
          ? {}
          : { [MODEL_CALL_REFERENCE_HEADER]: reference }),
        ...(recipient ? { [MODEL_CALL_RECIPIENT_HEADER]: recipient } : {}),
        ...(managedSelection !== undefined && {
          'x-allrice-managed-model-selection': managedSelection,
        }),
        ...(this.egressCapability === undefined
          ? {}
          : { authorization: 'Bearer ' + this.egressCapability }),
      },
      body: JSON.stringify({
        messages,
        system,
        tools,
        toolHistory,
        temperature,
        maxTokens,
        stop,
        reasoningEffort,
        purpose,
      }),
    });
    if (response.status === 413) {
      await response.body?.cancel();
      throw LlmError.fromFailure({
        message: 'Model request exceeds the maximum input size',
        code: 'INPUT_TOO_LARGE',
        status: 413,
      });
    }
    if (!response.body)
      throw new LlmError('Host gateway returned no stream', 'TRANSPORT', {
        status: response.status,
      });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const assembler = validateToolCallIds ? new BlockAssembler() : undefined;
    let buffer = '';
    let terminal = false;
    let exhausted = false;
    try {
      signal?.throwIfAborted();
      const memory = response.headers.get(MODEL_PERSONAL_MEMORY_HEADER);
      const material = response.ok
        ? response.headers.get(MODEL_MATERIAL_DISCLOSURE_HEADER)
        : null;
      const disclosure = material
        ? (JSON.parse(
            Buffer.from(material, 'base64url').toString('utf8'),
          ) as ModelMaterialDisclosure)
        : undefined;
      if (disclosure) recordMaterialDisclosure?.(disclosure);
      if (response.ok && recordPersonalMemory) {
        const digest =
          memory && /^sha256:[a-f0-9]{64}$/u.test(memory) ? memory : undefined;
        recordPersonalMemory(
          digest,
          projectPersonalMemory(messages, digest),
          disclosure?.materialHistory,
        );
      }
      for (;;) {
        signal?.throwIfAborted();
        const result = await reader.read();
        if (result.done) {
          exhausted = true;
          break;
        }
        buffer += decoder.decode(result.value, { stream: true });
        for (;;) {
          const index = buffer.indexOf('\n');
          if (index < 0) break;
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          if (!line) continue;
          const chunk = JSON.parse(line) as StreamChunk;
          if (
            !chunk ||
            ![
              'block-start',
              'text-delta',
              'reasoning-delta',
              'tool-call-delta',
              'block-end',
              'usage',
              'finish',
            ].includes(chunk.type)
          )
            throw new LlmError('Invalid host gateway stream', 'TRANSPORT');
          if (terminal)
            throw new LlmError('Data after host terminal', 'TRANSPORT');
          assembler?.push(chunk);
          if (chunk.type === 'finish') {
            terminal = true;
            // rc.2 discards calls on truncation and settles failed attempts
            // separately. Only an assistant message needs unique call IDs.
            if (
              assembler &&
              chunk.reason.kind !== 'error' &&
              chunk.reason.kind !== 'aborted' &&
              chunk.reason.kind !== 'max-tokens'
            ) {
              const ids = new Set<string>();
              for (const block of assembler.blocks()) {
                if (block.type !== 'tool-call') continue;
                if (ids.has(block.id))
                  throw Error('D_ENTRY_ACCOUNT_DUPLICATE_TOOL_CALL_ID');
                ids.add(block.id);
              }
            }
          }
          yield chunk;
        }
      }
      if (!terminal && response.ok)
        throw LlmError.fromFailure({
          message: modelConnectionInterruptedCopy,
          code: 'CONNECTION_CLOSED',
        });
      if (buffer.trim() || !terminal)
        throw new LlmError(
          'Host gateway stream ended without terminal',
          'TRANSPORT',
        );
    } finally {
      if (!exhausted) await reader.cancel();
      reader.releaseLock();
    }
  }
}

/** Called from the guest's sealed profile in its Cordis fiber. Reuse the
 * native adapter registration with one managed route and no upstream secret. */
export function registerManagedGatewayAdapter(
  llm: Pick<LlmRuntime, 'registerAdapter'>,
  config: {
    readonly origin: string;
    readonly capability: string;
    readonly route: ManagedGuestModelCall;
  },
) {
  const origin = new URL(config.origin);
  if (
    origin.origin !== config.origin ||
    origin.protocol !== 'http:' ||
    origin.username ||
    origin.password ||
    !isModelCallReference(config.capability)
  )
    throw new ModelGatewayError('BINDING_INVALID');
  const route = Object.freeze({ ...config.route });
  return llm.registerAdapter(
    [route.provider],
    new GatewayLlmAdapter(
      new URL('/v1/stream', origin).href,
      config.capability,
      route,
    ),
  );
}
