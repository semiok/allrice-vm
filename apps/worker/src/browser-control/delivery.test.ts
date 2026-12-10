import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrowserObservationSchema } from '@allrice/contracts';
import { browserScreenshotDelivery } from './delivery.js';

beforeEach(() => {
  vi.stubEnv('ALLRICE_PUBLIC_URL', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
});
const observation = BrowserObservationSchema.parse({
  version: 1,
  id: '00000000-0000-4000-8000-000000000001',
  profileId: '00000000-0000-4000-8000-000000000002',
  fence: 1,
  revision: 1,
  url: 'https://example.com/',
  title: 'Example Domain',
  text: 'Example Domain',
  elements: [],
  screenshotObjectId: '00000000-0000-4000-8000-000000000003',
  capturedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  pageDigest: 'sha256:' + '1'.repeat(64),
});
describe('browser screenshot delivery', () => {
  it('links the validated screenshot without interpreting page text as a file identity', () => {
    const result = browserScreenshotDelivery({
      status: 'succeeded',
      observation,
    });
    expect(result.screenshot?.downloadUrl).toBe(
      '/api/v1/files/00000000-0000-4000-8000-000000000003/download?name=browser-00000000-0000-4000-8000-000000000001.png',
    );
    expect(result.screenshot?.mediaType).toBe('image/png');
  });
  it('qualifies screenshot downloadUrl with ALLRICE_PUBLIC_URL when configured and fails closed on invalid origins', () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://allrice.bplabs.xyz/');
    const absolute = browserScreenshotDelivery({
      status: 'succeeded',
      observation,
    });
    expect(absolute.screenshot?.downloadUrl).toBe(
      'https://allrice.bplabs.xyz/api/v1/files/00000000-0000-4000-8000-000000000003/download?name=browser-00000000-0000-4000-8000-000000000001.png',
    );

    vi.stubEnv('ALLRICE_PUBLIC_URL', 'javascript:alert(1)');
    const fallback = browserScreenshotDelivery({
      status: 'succeeded',
      observation,
    });
    expect(fallback.screenshot?.downloadUrl).toBe(
      '/api/v1/files/00000000-0000-4000-8000-000000000003/download?name=browser-00000000-0000-4000-8000-000000000001.png',
    );
  });
  it('never delivers an old or missing screenshot on a non-success receipt', () => {
    expect(
      browserScreenshotDelivery({ status: 'unknown', observation }),
    ).toEqual({});
    expect(
      browserScreenshotDelivery({ status: 'succeeded', observation: null }),
    ).toEqual({});
    expect(
      browserScreenshotDelivery({
        status: 'succeeded',
        observation: { ...observation, screenshotObjectId: null },
      }),
    ).toEqual({});
  });
});
