import {
  CodexImageReceiptSchema,
  CodexImageFailureReceiptSchema,
  CodexImageUnknownReceiptSchema,
  type CodexImageFailureReceipt,
  type CodexImageReceipt,
  type CodexImageUnknownReceipt,
  type PlatformModelConfiguration,
} from '@allrice/contracts';
import { createCodexProviderClient } from './codex-search-broker.js';
import { HandlerError } from './errors.js';
import { withDshClient } from './harness/dsh-client-cleanup.js';
import {
  brandMediaCodexEndpoint,
  openBrandMediaRelay,
  type BrandMediaDispatch,
} from './harness/brand-media-egress.js';

export class CodexImageGenerationFailedError extends HandlerError {
  constructor(
    readonly receipt: CodexImageFailureReceipt,
    readonly transportJoined = true,
    options?: ErrorOptions,
  ) {
    const status = receipt.httpStatus;
    const code =
      status === 401 || status === 403
        ? 'IMAGE_AUTH_REQUIRED'
        : status === 429
          ? 'IMAGE_RATE_LIMITED'
          : status === 400 || status === 404
            ? 'IMAGE_MODEL_UNAVAILABLE'
            : 'IMAGE_GENERATION_FAILED';
    const descriptions = {
      IMAGE_AUTH_REQUIRED: '图片授权不可用，请在平台设置中检查 Codex 订阅。',
      IMAGE_RATE_LIMITED: '图片服务额度或速率受限，请稍后再试。',
      IMAGE_MODEL_UNAVAILABLE: '当前订阅暂不支持所选图片模型或参数。',
      IMAGE_GENERATION_FAILED: '图片服务本次未能生成图片，未取得可交付图片。',
    };
    super(code, descriptions[code], false, options);
  }
}

export class CodexImageOutcomeUnknownError extends HandlerError {
  constructor(
    readonly receipt: CodexImageUnknownReceipt,
    readonly transportJoined = true,
    options?: ErrorOptions,
  ) {
    super(
      'IMAGE_RESULT_UNKNOWN',
      '图片服务未返回完整回执，结果待核对。',
      false,
      options,
    );
  }
}

type ImageClient = Pick<
  Awaited<ReturnType<typeof createCodexProviderClient>>,
  'close' | 'generateCodexImage'
>;
type ImageTransport = {
  createClient(
    ...args: Parameters<typeof createCodexProviderClient>
  ): Promise<ImageClient>;
  openRelay: typeof openBrandMediaRelay;
};

export async function requestCodexImage(
  input: {
    configuration: PlatformModelConfiguration;
    prompt: string;
    source?: { mediaType: string; data: string };
    signal?: AbortSignal;
    subscriptionSlot?: 1 | 2;
    dispatchBrandMedia?: BrandMediaDispatch;
  },
  transport: ImageTransport = {
    createClient: createCodexProviderClient,
    openRelay: openBrandMediaRelay,
  },
): Promise<CodexImageReceipt & { transportJoined?: false }> {
  if (input.signal?.aborted)
    throw new HandlerError('IMAGE_CANCELED', '图片任务已取消', false);
  const client = await transport.createClient(
    'codex-images',
    input.subscriptionSlot && input.signal
      ? {
          selection: {
            slot: input.subscriptionSlot,
            model: input.configuration.workModel,
          },
          signal: input.signal,
        }
      : undefined,
  );
  // Cancellation and final cleanup must join the same owned operation. The
  // event listener observes rejection immediately; the awaited owner below
  // still propagates it, including when generation also fails.
  let closeTask: Promise<void> | undefined;
  const closeOnce = () =>
    (closeTask ??= Promise.resolve().then(() => client.close()));
  const cancel = () => {
    void closeOnce().catch(() => undefined);
  };
  input.signal?.addEventListener('abort', cancel, { once: true });
  let observed:
    | CodexImageReceipt
    | CodexImageFailureReceipt
    | CodexImageUnknownReceipt
    | undefined;
  return withDshClient({ close: closeOnce }, async () => {
    let relay: Awaited<ReturnType<typeof openBrandMediaRelay>> | undefined;
    try {
      if (input.signal?.aborted)
        throw new HandlerError('IMAGE_CANCELED', '图片任务已取消', false);
      if (input.dispatchBrandMedia)
        relay = await transport.openRelay(
          [brandMediaCodexEndpoint],
          input.dispatchBrandMedia,
          input.signal,
          { once: true },
        );
      const result = await client.generateCodexImage({
        workModel: input.configuration.workModel,
        imageModel: input.configuration.imageModel,
        prompt: input.prompt,
        ...(relay ? { brandMediaRelay: relay.descriptor } : {}),
        ...(input.source ? { source: input.source } : {}),
      });
      const failure = CodexImageFailureReceiptSchema.safeParse(result);
      if (failure.success) {
        observed = failure.data;
        throw new CodexImageGenerationFailedError(failure.data);
      }
      const uncertain = CodexImageUnknownReceiptSchema.safeParse(result);
      if (uncertain.success) {
        observed = uncertain.data;
        throw new CodexImageOutcomeUnknownError(uncertain.data);
      }
      observed = CodexImageReceiptSchema.parse(result);
      return observed;
    } catch (error) {
      if (
        error instanceof CodexImageGenerationFailedError ||
        error instanceof CodexImageOutcomeUnknownError
      )
        throw error;
      if (error instanceof HandlerError && error.code === 'IMAGE_CANCELED')
        throw error;
      const message = error instanceof Error ? error.message : '';
      const code =
        [
          'IMAGE_AUTH_REQUIRED',
          'IMAGE_SEND_AUTHORITY_DENIED',
          'IMAGE_RATE_LIMITED',
          'IMAGE_MODEL_UNAVAILABLE',
          'IMAGE_GENERATION_FAILED',
          'IMAGE_RESULT_INVALID',
          'IMAGE_CANCELED',
        ].find((c) => message.includes(c)) ?? 'IMAGE_RESULT_UNKNOWN';
      const descriptions: Record<string, string> = {
        IMAGE_AUTH_REQUIRED: '图片授权不可用，请在平台设置中检查 Codex 订阅。',
        IMAGE_SEND_AUTHORITY_DENIED:
          '本次图片请求的插件授权已失效，图片未发送。',
        IMAGE_RATE_LIMITED: '图片服务额度或速率受限，请稍后再试。',
        IMAGE_MODEL_UNAVAILABLE: '当前订阅暂不支持所选图片模型或参数。',
        IMAGE_GENERATION_FAILED: '图片服务未完成本次请求。',
        IMAGE_RESULT_INVALID: '图片服务返回的结果无法验证。',
        IMAGE_CANCELED: '图片任务已取消。',
        IMAGE_RESULT_UNKNOWN:
          '未取得完整图片回执，结果待核对，请勿自动重复生成。',
      };
      throw new HandlerError(code, descriptions[code]!, false);
    } finally {
      input.signal?.removeEventListener('abort', cancel);
      await relay?.close();
    }
  }).catch((error: unknown) => {
    if (
      !observed ||
      error instanceof CodexImageGenerationFailedError ||
      error instanceof CodexImageOutcomeUnknownError
    )
      throw error;
    if (input.dispatchBrandMedia) {
      if ('imageBase64' in observed)
        return { ...observed, transportJoined: false };
      if (observed.status === 'failed')
        throw new CodexImageGenerationFailedError(observed, false, {
          cause: error,
        });
    }
    const { workModel, imageModel, requestId, usage } = observed;
    throw new CodexImageOutcomeUnknownError(
      {
        status: 'unknown',
        workModel,
        imageModel,
        requestId,
        usage,
        ...('httpStatus' in observed && { httpStatus: observed.httpStatus }),
      },
      false,
      { cause: error },
    );
  });
}
