import { Context } from '@deepseek-ai/cordis';
import Llm, { type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm';
import * as PiAi from '@deepseek-ai/dsh-llm-pi-ai';
import { PLATFORM_WORK_MODELS } from '@allrice/contracts';
import {
  platformModelApiProviders,
  type PlatformApiModel,
  type PlatformModelApiProvider,
} from '@allrice/contracts/platform-model-api';

export function managedCodexModel(model: string) {
  if (
    !['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'].includes(model)
  )
    return { id: model };
  return {
    id: model,
    ...(model === 'gpt-6.2-sol' ? { name: 'GPT-6.2 Sol' } : {}),
    contextWindow: 272000,
    input: ['text', 'image'] as ('text' | 'image')[],
    reasoningEfforts: {
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
    },
  };
}

async function buildCatalog() {
  const ctx = new Context();
  try {
    await ctx.plugin(Llm).await();
    await ctx
      .plugin(PiAi, {
        providers: {
          ...Object.fromEntries(
            Object.keys(platformModelApiProviders).map((id) => [
              id,
              { transport: 'sse' },
            ]),
          ),
          'openai-codex': {
            transport: 'sse',
            models: PLATFORM_WORK_MODELS.map(managedCodexModel),
          },
        },
      })
      .await();
    const providers = await Promise.all(
      ctx.llm
        .listProviders()
        .map(
          async ({ id }) =>
            [
              id,
              await Promise.all(
                (await ctx.llm.listModels(id)).map(({ id: model }) =>
                  ctx.llm.resolveModelInfo(id, model),
                ),
              ),
            ] as const,
        ),
    );
    return {
      models: new Map<string, readonly LlmResolvedModelInfo[]>(providers),
      directory: new Map(
        ctx.llm
          .listConfigurableProviders()
          .map((entry) => [entry.provider, entry]),
      ),
    };
  } finally {
    await ctx.fiber.dispose();
  }
}

let catalog: ReturnType<typeof buildCatalog> | undefined;
export function readPlatformModelCatalog() {
  return (catalog ??= buildCatalog().catch((error) => {
    catalog = undefined;
    throw error;
  }));
}

export function platformApiModel(info: LlmResolvedModelInfo): PlatformApiModel {
  return {
    id: info.id,
    name: info.name,
    ...(info.reasoning && {
      reasoning: {
        efforts: info.reasoning.efforts.map(({ id, name }) => ({ id, name })),
        defaultEffort: info.reasoning.defaultEffort,
      },
    }),
  };
}

/** Read-only authenticated listing endpoints. Other built-ins still have a DSH catalog. */
const probeProtocols: Partial<
  Record<PlatformModelApiProvider, 'bearer' | 'anthropic' | 'google'>
> = {
  openai: 'bearer',
  anthropic: 'anthropic',
  deepseek: 'bearer',
  google: 'google',
  moonshotai: 'bearer',
  'moonshotai-cn': 'bearer',
  xai: 'bearer',
};
export async function probePlatformModelApi(
  provider: PlatformModelApiProvider,
  key: string,
  signal: AbortSignal,
  request = globalThis.fetch,
): Promise<'connected' | 'rejected' | 'unverified'> {
  const protocol = probeProtocols[provider];
  const endpoint = (await readPlatformModelCatalog()).directory.get(
    provider,
  )?.defaultBaseURL;
  if (!protocol || !endpoint) return 'unverified';
  const url = new URL(endpoint);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return 'unverified';
  url.pathname =
    protocol === 'anthropic'
      ? '/v1/models'
      : `${url.pathname.replace(/\/$/, '')}/models`;
  const headers = new Headers({ accept: 'application/json' });
  if (protocol === 'anthropic') {
    headers.set('x-api-key', key);
    headers.set('anthropic-version', '2023-06-01');
  } else if (protocol === 'google') headers.set('x-goog-api-key', key);
  else headers.set('authorization', `Bearer ${key}`);
  try {
    const response = await request(url, {
      headers,
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) return 'rejected';
    return response.ok ? 'connected' : 'unverified';
  } catch {
    return 'unverified';
  }
}
