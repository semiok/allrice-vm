import { withDatabaseShortRead } from '@allrice/database';
import { Context } from '@deepseek-ai/cordis';
import Llm, {
  LlmError,
  LLM_FAILURE_CODES,
  type LlmFailure,
  type LlmResolvedModelInfo,
} from '@deepseek-ai/dsh-llm';
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai';
import {
  createLaunchEnvironmentSnapshot,
  DSH_LAUNCH_ENVIRONMENT_KEY,
} from '@deepseek-ai/dsh-launch-environment';
import {
  isPlatformModelApiProvider,
  type PlatformModelApiProvider,
} from '@allrice/contracts/platform-model-api';
import {
  platformApiModelsInScope,
  readPlatformApiCredentials,
  readPlatformModelApiSettings,
} from '@allrice/database/platform-model-api';
import {
  createDshGatewayProvider,
  createOwnedModelTransport,
  ModelGatewayError,
  type GatewayProvider,
  type ModelCallBinding,
} from '@allrice/model-gateway';
import { readPlatformModelCatalog } from '@allrice/model-gateway/platform-model-catalog';
import { createLinkedAbortSignal } from '@allrice/person-vm';
import type { BusinessTransaction } from './production-dentry-business.js';
import {
  createProductionModelImages,
  type ReadProductionModelImage,
} from './production-model-images.js';

const credentialName = 'ALLRICE_PLATFORM_MODEL_API_KEY';

export function platformApiClassifier(
  provider: PlatformModelApiProvider,
  baseURL: string,
  model: string,
): GatewayProvider['classify'] {
  const chat = { kind: 'model', protocol: 'openai-chat-completions' } as const;
  const responses = { kind: 'model', protocol: 'openai-responses' } as const;
  const messages = { kind: 'model', protocol: 'anthropic-messages' } as const;
  const generate = {
    kind: 'model',
    protocol: 'google-generate-content',
  } as const;
  const routes = new Map<
    string,
    NonNullable<ReturnType<GatewayProvider['classify']>>
  >([
    [`${baseURL}/chat/completions`, chat],
    [`${baseURL}/responses`, responses],
  ] as const);
  if (
    provider === 'anthropic' ||
    provider === 'minimax' ||
    provider === 'minimax-cn'
  ) {
    routes.clear();
    routes.set(`${baseURL}/v1/messages`, messages);
    routes.set(`${baseURL}/v1/messages?beta=true`, messages);
  } else if (provider === 'google') {
    routes.clear();
    routes.set(
      `${baseURL}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`,
      generate,
    );
  }
  return (input, init) => {
    const request = input instanceof Request ? input : undefined;
    if ((init?.method ?? request?.method)?.toUpperCase() !== 'POST')
      return null;
    return routes.get(request?.url ?? String(input)) ?? null;
  };
}

function safeFailure(failure: LlmFailure): LlmFailure {
  const { code, status, providerRetryAfterMs, offloadImages } = failure;
  return {
    code:
      Object.hasOwn(LLM_FAILURE_CODES, code) ||
      /^HTTP_[1-5][0-9]{2}$/.test(code)
        ? code
        : 'UNKNOWN',
    message: '模型提供商暂时无法完成请求。',
    status,
    providerRetryAfterMs,
    offloadImages,
  };
}

function safeError(error: unknown) {
  if (error instanceof ModelGatewayError)
    return new ModelGatewayError(error.code);
  if (error instanceof LlmError)
    return LlmError.fromFailure(safeFailure(error.failure));
  return new ModelGatewayError('PROVIDER_FAILED');
}

export async function createProductionPlatformApiRuntime(
  lifetime: AbortSignal,
  ownerId: string,
  readModelImage: ReadProductionModelImage,
) {
  const catalog = await readPlatformModelCatalog();
  lifetime.throwIfAborted();
  const transport = createOwnedModelTransport(ownerId);
  const images = createProductionModelImages(readModelImage);
  function modelInfo(call: ModelCallBinding): LlmResolvedModelInfo {
    const model = catalog.models
      .get(call.provider)
      ?.find((model) => model.id === call.model);
    if (!model || !isPlatformModelApiProvider(call.provider))
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    return model;
  }

  async function readCurrent(
    call: ModelCallBinding,
    signal: AbortSignal,
    tx: BusinessTransaction,
  ) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    const model = modelInfo(call);
    const choice = call.accountModelSelection;
    const effort = choice?.reasoningEffort;
    if (
      choice?.credentialRevision === undefined ||
      (effort === 'none'
        ? !!model.reasoning?.defaultEffort
        : !model.reasoning?.efforts.some(({ id }) => id === effort))
    )
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    const state = await readPlatformModelApiSettings(tx);
    const entry = state.providers.find(
      (entry) =>
        entry.id === call.provider &&
        entry.connectionId === choice.connectionId &&
        entry.revision === choice.credentialRevision,
    );
    if (
      !entry ||
      !platformApiModelsInScope(entry).some(({ id }) => id === call.model)
    )
      throw new ModelGatewayError('AUTHORIZATION_DENIED');
    const [credential] = await readPlatformApiCredentials(
      { ...state, providers: [entry] },
      tx,
    );
    if (!credential) throw new ModelGatewayError('AUTHORIZATION_DENIED');
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    return credential;
  }

  function provider(call: ModelCallBinding): GatewayProvider {
    if (!isPlatformModelApiProvider(call.provider))
      throw new ModelGatewayError('BINDING_INVALID');
    const baseURL = catalog.directory.get(call.provider)?.defaultBaseURL;
    const url = baseURL && URL.parse(baseURL);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new ModelGatewayError('UNSUPPORTED_UPSTREAM');
    const info = modelInfo(call);
    const route = {
      provider: call.provider,
      model: call.model,
      transport: 'sse' as const,
      classify: platformApiClassifier(
        call.provider,
        url.href.replace(/\/$/, ''),
        call.model,
      ),
    };
    return {
      classify: route.classify,
      fetchOwned: transport.fetchOwned,
      requireTransportProof: true,
      confirmTransportClosed: transport.confirmClosed,
      async assertVisualInput(signal) {
        signal.throwIfAborted();
        if (!info.inputModalities?.includes('image'))
          throw new ModelGatewayError('REFERENCE_VISUAL_MODEL_REQUIRED');
      },
      async assertDispatchCurrent(signal) {
        return {
          assertCurrent() {
            signal.throwIfAborted();
            lifetime.throwIfAborted();
          },
        };
      },
      async *stream(
        binding,
        input,
        signal,
        onPredispatchFailure,
        visualReferences,
        onEffort,
      ) {
        using active = createLinkedAbortSignal([signal, lifetime]);
        const credential = await withDatabaseShortRead(
          active.signal,
          (tx, checking) => readCurrent(binding, checking, tx),
        );
        const context = new Context();
        try {
          context.provide(
            DSH_LAUNCH_ENVIRONMENT_KEY,
            createLaunchEnvironmentSnapshot([
              {
                source: 'process',
                values: { [credentialName]: credential.apiKey },
              },
            ]),
          );
          await context.plugin(Llm).await();
          await context.plugin(images.plugin).await();
          await context
            .plugin(PiAi, {
              providers: {
                [route.provider]: {
                  apiKeyEnv: credentialName,
                  baseURL: url.href.replace(/\/$/, ''),
                  transport: 'sse',
                  // Carry complete authorized history on every request. Anthropic
                  // threads otherwise send a suffix tied to a credential's history.
                  ...(route.provider === 'anthropic' && {
                    compat: { supportsMessageThreads: false },
                  }),
                },
              },
            })
            .await();
          active.signal.throwIfAborted();
          const adapter = createDshGatewayProvider(
            context.llm,
            route,
            undefined,
            undefined,
            images.stream,
            undefined,
            async () => info,
          );
          for await (const frame of adapter.stream(
            binding,
            input,
            active.signal,
            (stage, error, checkpoint) =>
              onPredispatchFailure?.(stage, safeError(error), checkpoint),
            visualReferences,
            onEffort,
          )) {
            if (
              frame.type === 'finish' &&
              (frame.reason.kind === 'error' || frame.reason.kind === 'aborted')
            )
              yield {
                ...frame,
                reason: {
                  ...frame.reason,
                  failure: safeFailure(frame.reason.failure),
                },
              };
            else yield frame;
          }
        } catch (error) {
          throw safeError(error);
        } finally {
          await context.fiber.dispose().catch((error) => {
            throw safeError(error);
          });
        }
      },
    };
  }

  return {
    async assertCurrent(
      call: ModelCallBinding,
      signal: AbortSignal,
      tx?: BusinessTransaction,
    ) {
      if (tx) await readCurrent(call, signal, tx);
      else
        await withDatabaseShortRead(signal, (read, checking) =>
          readCurrent(call, checking, read),
        );
      return lifetime;
    },
    provider,
    close: transport.close,
    confirmTransportStopped: transport.stoppedEvidence,
    models: Array.from(catalog.models).flatMap(([provider, models]) =>
      isPlatformModelApiProvider(provider) ? models : [],
    ),
  };
}
