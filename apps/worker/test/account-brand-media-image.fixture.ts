import { createServer } from 'node:http';
import { expect, vi } from 'vitest';
import {
  closeServer,
  listen,
} from '../../../packages/model-gateway/src/gateway.fixture.ts';
import * as broker from '../src/codex-image-broker.js';
import {
  openBrandMediaRelay,
  type BrandMediaRelay,
} from '../src/harness/brand-media-egress.js';
import { brandMediaFixturePng } from './account-brand-media-ai.fixture.js';

/** A deterministic loopback response behind the real parser, private relay,
 * first-write transaction and usage receipt. No provider credentials are used. */
export async function openBrandMediaImageFixture(input: {
  requestId: string;
  outputTokens: number;
}) {
  const requestImage = broker.requestCodexImage;
  const { generateCodexImage } = (await import(
    new URL('../dsh/allrice-codex-images.mjs', import.meta.url).href
  )) as {
    generateCodexImage(
      models: { getAuth(): Promise<{ auth: { apiKey: string } }> },
      params: unknown,
      request: (url: string, options: RequestInit) => Promise<Response>,
    ): Promise<Record<string, unknown>>;
  };
  const { relayBrandMediaPost } = (await import(
    new URL('../dsh/allrice-brand-media-relay.mjs', import.meta.url).href
  )) as {
    relayBrandMediaPost(
      relay: BrandMediaRelay,
      endpoint: string,
      options: RequestInit,
    ): Promise<Response>;
  };
  const provider = vi.fn((description: string) => description);
  const server = createServer((request, response) => {
    void (async () => {
      expect(request.method).toBe('POST');
      expect(request.headers['x-allrice-provider-token']).toBeUndefined();
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      expect(body.tools).toEqual([
        expect.objectContaining({
          type: 'image_generation',
          action: 'generate',
        }),
      ]);
      provider(body.input[0].content[0].text);
      const events = [
        {
          type: 'response.output_item.done',
          item: {
            type: 'image_generation_call',
            status: 'completed',
            result: brandMediaFixturePng,
          },
        },
        {
          type: 'response.completed',
          response: {
            usage: { input_tokens: 12, output_tokens: input.outputTokens },
          },
        },
      ];
      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': input.requestId,
      });
      response.end(
        events
          .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
          .join(''),
      );
    })().catch((error: Error) => response.destroy(error));
  });
  const endpoint = (await listen(server)) + '/codex/responses';
  const fixtureToken = Buffer.from(
    JSON.stringify({
      'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' },
    }),
  ).toString('base64url');
  const request = vi
    .spyOn(broker, 'requestCodexImage')
    .mockImplementation((operation) =>
      requestImage(operation, {
        async createClient() {
          return {
            async generateCodexImage(params) {
              if (!params.brandMediaRelay)
                throw Error('Missing private BrandMedia image relay');
              const relay = params.brandMediaRelay;
              return generateCodexImage(
                {
                  async getAuth() {
                    return {
                      auth: { apiKey: 'fixture.' + fixtureToken + '.fixture' },
                    };
                  },
                },
                params,
                (_url, options) =>
                  relayBrandMediaPost(relay, endpoint, options),
              );
            },
            async close() {},
          };
        },
        openRelay: (_endpoints, dispatch, signal, options) =>
          openBrandMediaRelay([endpoint], dispatch, signal, options),
      }),
    );
  return {
    provider,
    async close() {
      request.mockRestore();
      await closeServer(server);
    },
  };
}
