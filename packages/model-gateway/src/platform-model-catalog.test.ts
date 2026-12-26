import { platformModelApiProviders } from '@allrice/contracts/platform-model-api';
import { describe, expect, it, vi } from 'vitest';
import {
  probePlatformModelApi,
  readPlatformModelCatalog,
} from './platform-model-catalog.ts';

describe('platform model API DSH directory', () => {
  it('uses the 14 built-in routes and preserves model-specific effort IDs', async () => {
    const { models } = await readPlatformModelCatalog();
    expect([...models.keys()].sort()).toEqual(
      [...Object.keys(platformModelApiProviders), 'openai-codex'].sort(),
    );
    for (const entries of models.values())
      expect(entries.length).toBeGreaterThan(0);
    expect(
      models
        .get('deepseek')
        ?.find(({ id }) => id === 'deepseek-v4-pro')
        ?.reasoning?.efforts.map(({ id }) => id),
    ).toEqual(['off', 'high', 'max']);
    expect(
      models.get('openai')?.find(({ id }) => id === 'gpt-4.1'),
    ).toMatchObject({ id: 'gpt-4.1' });
    expect(
      models.get('openai')?.find(({ id }) => id === 'gpt-4.1')?.reasoning,
    ).toBeUndefined();
  });

  it('distinguishes authenticated read-only GET from local discovery and failures', async () => {
    const key = 'synthetic-test-api-key';
    const signal = new AbortController().signal;
    const request = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{}'))
      .mockResolvedValueOnce(new Response('{}', { status: 401 }))
      .mockRejectedValueOnce(new Error('synthetic provider failure'));
    await expect(
      probePlatformModelApi('minimax', key, signal, request),
    ).resolves.toBe('unverified');
    expect(request).not.toHaveBeenCalled();
    await expect(
      probePlatformModelApi('anthropic', key, signal, request),
    ).resolves.toBe('connected');
    const [endpoint, init] = request.mock.calls[0]!;
    expect(String(endpoint)).toBe('https://api.anthropic.com/v1/models');
    expect(init?.method ?? 'GET').toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('x-api-key')).toBe(key);
    await expect(
      probePlatformModelApi('google', key, signal, request),
    ).resolves.toBe('rejected');
    expect(String(request.mock.calls[1]![0])).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models',
    );
    expect(
      new Headers(request.mock.calls[1]![1]?.headers).get('x-goog-api-key'),
    ).toBe(key);
    await expect(
      probePlatformModelApi('deepseek', key, signal, request),
    ).resolves.toBe('unverified');
  });
});
