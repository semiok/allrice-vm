import {
  PlatformModelApiProbeSchema,
  PlatformModelApiWriteSchema,
  type PlatformModelApiState,
} from '@allrice/contracts/platform-model-api';
import { DataAccessError, readPlatformModelSettings } from '@allrice/database';
import {
  PlatformModelApiConflict,
  PlatformModelApiInvalid,
  readPlatformApiCredentialForProbe,
  readPlatformApiCredentials,
  readPlatformModelApiSettings,
  readPlatformCodexWorkModelIds,
  writePlatformModelApiSettings,
} from '@allrice/database/platform-model-api';
import {
  platformApiModel,
  probePlatformModelApi,
  readPlatformModelCatalog,
} from '@allrice/model-gateway/platform-model-catalog';
import { pgConcurrencyErrorResponse } from '../../../../../lib/execution/responses';
import { requirePlatformAdminContext } from '../../../../../lib/identity/platform-admin';
import { sameOriginBrowserWrite } from '../../../../../lib/identity/request-origin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const headers = { 'Cache-Control': 'private, no-store' };
const messages: Record<PlatformModelApiInvalid['reason'], string> = {
  key: '请输入该提供商的 API 密钥。',
  models: '所选模型或推理强度已不可用，请重新选择。',
  default: '请保留当前平台默认工作模型，或先保存另一个默认模型。',
  inactive: '提供商当前不可用，请刷新后再试。',
  'credential-unavailable': '暂时无法保存模型凭据，请联系管理员。',
};
const error = (status: number, message: string) =>
  Response.json({ error: { message } }, { status, headers });

function fail(cause: unknown) {
  if (cause instanceof PlatformModelApiConflict)
    return error(409, '模型配置已更新，请刷新后重试。');
  if (cause instanceof PlatformModelApiInvalid)
    return error(
      cause.reason === 'credential-unavailable' ? 503 : 422,
      messages[cause.reason],
    );
  if (cause instanceof DataAccessError) {
    if (cause.code === 'authentication_required')
      return error(401, '请先登录管理后台。');
    if (cause.code === 'authorization_denied')
      return error(403, '平台管理员专用。');
    if (cause.code === 'not_found') return error(404, '找不到该提供商。');
  }
  if (pgConcurrencyErrorResponse(cause, { log: false }))
    return error(503, '模型配置正在更新，请稍后重试。');
  // Provider exceptions, request bodies, and SQL parameters can contain secrets.
  return error(503, '暂时无法读取或保存模型配置。');
}

export async function GET(request: Request) {
  try {
    await requirePlatformAdminContext(request);
    const [settings, catalog, legacy, codex] = await Promise.all([
      readPlatformModelApiSettings(),
      readPlatformModelCatalog(),
      readPlatformModelSettings(),
      readPlatformCodexWorkModelIds(),
    ]);
    const keys = await readPlatformApiCredentials(settings);
    const available = new Set(keys.map(({ id }) => id));
    const catalogs: PlatformModelApiState['catalogs'][number][] = [];
    if (codex.length)
      catalogs.push({
        provider: 'openai-codex',
        models: (catalog.models.get('openai-codex') ?? [])
          .filter(({ id }) => codex.includes(id))
          .map(platformApiModel),
      });
    for (const provider of settings.providers) {
      if (!available.has(provider.id)) continue;
      const allowed = new Set(
        provider.modelIds ?? provider.models.map(({ id }) => id),
      );
      catalogs.push({
        provider: provider.id,
        models: (catalog.models.get(provider.id) ?? [])
          .filter(({ id }) => allowed.has(id))
          .map(platformApiModel),
      });
    }
    const defaultModel =
      settings.defaultModel === undefined
        ? {
            provider: 'openai-codex' as const,
            model: legacy.configuration.workModel,
            reasoningEffort: legacy.configuration.reasoningEffort,
          }
        : settings.defaultModel;
    const result: PlatformModelApiState = {
      revision: settings.revision,
      providers: settings.providers.map(({ id, mask, modelIds }) => ({
        id,
        mask,
        modelIds,
        enabled: available.has(id),
      })),
      catalogs,
      defaultModel,
    };
    return Response.json(result, { headers });
  } catch (cause) {
    return fail(cause);
  }
}

function guardWrite(request: Request) {
  if (!sameOriginBrowserWrite(request)) return error(403, '请求来源无效。');
  if (!request.headers.get('content-type')?.startsWith('application/json'))
    return error(415, '请提交 JSON 配置。');
}

export async function PUT(request: Request) {
  const invalid = guardWrite(request);
  if (invalid) return invalid;
  try {
    const context = await requirePlatformAdminContext(request);
    const payload = PlatformModelApiWriteSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!payload.success) return error(422, '模型配置格式无效。');
    const input = payload.data;
    const catalog = await readPlatformModelCatalog();
    const provider =
      input.action === 'default' ? input.selection.provider : input.provider;
    await writePlatformModelApiSettings(
      context,
      input,
      (catalog.models.get(provider) ?? []).map(platformApiModel),
    );
    return Response.json({ revision: input.revision + 1 }, { headers });
  } catch (cause) {
    return fail(cause);
  }
}

export async function POST(request: Request) {
  const invalid = guardWrite(request);
  if (invalid) return invalid;
  try {
    const context = await requirePlatformAdminContext(request);
    const payload = PlatformModelApiProbeSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!payload.success)
      return error(422, '请选择内置提供商并核对 API 密钥格式。');
    const { provider, apiKey } = payload.data;
    const catalog = await readPlatformModelCatalog();
    const models = (catalog.models.get(provider) ?? []).map(platformApiModel);
    if (!models.length) return error(422, '该提供商暂无内置对话模型。');
    const key =
      apiKey ?? (await readPlatformApiCredentialForProbe(context, provider));
    if (!key) return error(422, messages.key);
    const status = await probePlatformModelApi(provider, key, request.signal);
    return Response.json({ models, status }, { headers });
  } catch (cause) {
    return fail(cause);
  }
}
