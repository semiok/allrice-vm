import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCodexProviderClient } from './codex-search-broker.js';
import {
  CodexImageGenerationFailedError,
  requestCodexImage,
} from './codex-image-broker.js';

vi.mock('./codex-search-broker.js', () => ({
  createCodexProviderClient: vi.fn(),
}));

const input = {
  configuration: {
    connectionId: '52000000-0000-4000-8000-000000000001',
    workModel: 'gpt-5.6-luna' as const,
    reasoningEffort: 'xhigh' as const,
    timeoutMs: 300000,
    imagesEnabled: true,
    imageModel: 'gpt-image-2.5-sunburst' as const,
  },
  prompt: 'Synthetic portrait',
};
const metadata = {
  workModel: input.configuration.workModel,
  imageModel: input.configuration.imageModel,
  requestId: 'synthetic',
  usage: { inputTokens: 3, outputTokens: 2, cachedInputTokens: null },
};

describe('Codex image provider receipts', () => {
  afterEach(() => vi.resetAllMocks());
  it.each(['success', 'failed', 'unknown', 'invalid'] as const)(
    'handles %s receipt and closes the owned client without retry',
    async (mode) => {
      const raw =
        mode === 'success'
          ? { ...metadata, imageBase64: 'cG5n' }
          : {
              ...metadata,
              status: mode === 'unknown' ? 'unknown' : 'failed',
              ...(mode === 'invalid' ? { imageBase64: 'cG5n' } : {}),
            };
      const generateCodexImage = vi.fn(async () => raw);
      const close = vi.fn(async () => {});
      vi.mocked(createCodexProviderClient).mockResolvedValue({
        generateCodexImage,
        close,
      } as unknown as Awaited<ReturnType<typeof createCodexProviderClient>>);
      if (mode === 'success') {
        await expect(requestCodexImage(input)).resolves.toEqual(raw);
      } else if (mode === 'failed') {
        const failure = await requestCodexImage(input).catch(
          (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(CodexImageGenerationFailedError);
        expect(failure).toMatchObject({
          code: 'IMAGE_GENERATION_FAILED',
          retryable: false,
          receipt: raw,
        });
      } else if (mode === 'unknown') {
        await expect(requestCodexImage(input)).rejects.toMatchObject({
          code: 'IMAGE_RESULT_UNKNOWN',
          receipt: raw,
        });
      } else {
        await expect(requestCodexImage(input)).rejects.toMatchObject({
          code: 'IMAGE_RESULT_UNKNOWN',
          retryable: false,
        });
      }
      expect(generateCodexImage).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['success', 'unknown'])(
    'keeps the observed %s receipt if closing the owned client fails',
    async (status) => {
      const raw =
        status === 'success'
          ? { ...metadata, imageBase64: 'cG5n' }
          : { ...metadata, status, httpStatus: 503 };
      const close = vi.fn(async () => {
        throw Error('fixture close failure');
      });
      vi.mocked(createCodexProviderClient).mockResolvedValue({
        generateCodexImage: async () => raw,
        close,
      } as unknown as Awaited<ReturnType<typeof createCodexProviderClient>>);
      await expect(requestCodexImage(input)).rejects.toMatchObject({
        code: 'IMAGE_RESULT_UNKNOWN',
        transportJoined: false,
        retryable: false,
        receipt: {
          ...metadata,
          status: 'unknown',
          ...(status === 'unknown' && { httpStatus: 503 }),
        },
      });
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('keeps observed usage if the stream ends after an image item without completion', async () => {
    const { generateCodexImage } = await import(
      new URL('../dsh/allrice-codex-images.mjs', import.meta.url).href
    );
    const token = Buffer.from(
      JSON.stringify({
        'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' },
      }),
    ).toString('base64url');
    const frames = [
      {
        type: 'response.output_item.done',
        item: {
          type: 'image_generation_call',
          status: 'completed',
          result: 'cG5n',
        },
      },
      {
        type: 'response.incomplete',
        response: { usage: { input_tokens: 3, output_tokens: 2 } },
      },
    ];
    await expect(
      generateCodexImage(
        {
          getAuth: async () => ({
            auth: { apiKey: 'fixture.' + token + '.fixture' },
          }),
        },
        { ...input.configuration, prompt: input.prompt },
        async () =>
          new Response(
            frames
              .map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n')
              .join(''),
            { headers: { 'x-request-id': metadata.requestId } },
          ),
      ),
    ).resolves.toEqual({ ...metadata, status: 'unknown' });
  });

  it.each(['success', 'failed'])(
    'keeps a known BrandMedia %s even if joining the transport fails',
    async (status) => {
      const raw =
        status === 'success'
          ? { ...metadata, imageBase64: 'cG5n' }
          : { ...metadata, status };
      const work = requestCodexImage(
        { ...input, dispatchBrandMedia: async () => {} },
        {
          async createClient() {
            return {
              async generateCodexImage() {
                return raw;
              },
              async close() {
                throw Error('fixture close failure');
              },
            } as unknown as Awaited<
              ReturnType<typeof createCodexProviderClient>
            >;
          },
          async openRelay() {
            return {
              descriptor: {
                socketPath: '/tmp/brand-media-test',
                token: 'a'.repeat(64),
              },
              async close() {},
            };
          },
        },
      );
      if (status === 'success')
        await expect(work).resolves.toEqual({ ...raw, transportJoined: false });
      else
        await expect(work).rejects.toMatchObject({
          code: 'IMAGE_GENERATION_FAILED',
          transportJoined: false,
          receipt: raw,
        });
    },
  );
});
