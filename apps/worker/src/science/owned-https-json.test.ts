import { networkInterfaces } from 'node:os';
import { EgressError } from '@allrice/egress-gateway';
import { describe, expect, it, vi } from 'vitest';
import {
  assertAllowedScienceHttpsUrl,
  fetchOwnedScienceJson,
  resolvePinnedPublicDnsHost,
} from './owned-https-json.js';

describe('owned-https-json DNS pinning & synthetic fake-ip compensation', () => {
  it('resolves public hostnames through resolvePublicAddresses (including Clash Verge 198.18.0.0/15 DoH compensation) while preserving own-interface denial', async () => {
    let observedPredicate: ((address: string) => boolean) | undefined;
    const resolver = vi.fn(
      async (
        hostname: string,
        predicate: (address: string) => boolean,
        signal?: AbortSignal,
      ) => {
        expect(hostname).toBe('api.materialsproject.org');
        expect(signal).toBeInstanceOf(AbortSignal);
        observedPredicate = predicate;
        // Predicate must accept real public IPs, reject private/synthetic fake-ip,
        // and reject every local network interface IP.
        expect(predicate('1.1.1.1')).toBe(true);
        expect(predicate('13.224.161.90')).toBe(true);
        expect(predicate('198.18.0.179')).toBe(false);
        expect(predicate('127.0.0.1')).toBe(false);
        expect(predicate('10.0.0.1')).toBe(false);
        expect(predicate('169.254.169.254')).toBe(false);
        const localAddrs = Object.values(networkInterfaces()).flatMap(
          (items) => items?.map((item) => item.address) ?? [],
        );
        for (const addr of localAddrs) {
          expect(predicate(addr)).toBe(false);
        }
        return [{ address: '13.224.161.90', family: 4 }];
      },
    );

    const pinned = await resolvePinnedPublicDnsHost(
      'api.materialsproject.org',
      new AbortController().signal,
      resolver,
    );
    expect(pinned).toEqual({ address: '13.224.161.90', family: 4 });
    expect(observedPredicate).toBeTypeOf('function');
  });

  it('maps PUBLIC_ADDRESS_DENIED and any non-public or own-interface answer to EgressError(DENIED)', async () => {
    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
        async () => {
          throw new Error('PUBLIC_ADDRESS_DENIED');
        },
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });

    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
        async () => [{ address: '127.0.0.1', family: 4 }],
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });

    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
        async () => [{ address: '198.18.0.179', family: 4 }],
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });
  });

  it('propagates transient DNS unavailability errors without misclassifying them as DENIED', async () => {
    const transient = new Error('PUBLIC_DNS_UNAVAILABLE');
    await expect(
      resolvePinnedPublicDnsHost(
        'api.crossref.org',
        new AbortController().signal,
        async () => {
          throw transient;
        },
      ),
    ).rejects.toBe(transient);
  });

  it('rejects non-HTTPS, IP literals, credentials, ports, and disallowed origins', () => {
    const allowed = ['https://api.materialsproject.org'];
    expect(() =>
      assertAllowedScienceHttpsUrl(
        new URL('https://api.materialsproject.org/materials/summary/'),
        allowed,
      ),
    ).not.toThrow();

    for (const bad of [
      'http://api.materialsproject.org/materials/summary/',
      'https://13.224.161.90/materials/summary/',
      'https://user:pass@api.materialsproject.org/materials/summary/',
      'https://api.materialsproject.org:8443/materials/summary/',
      'https://evil.example/materials/summary/',
    ]) {
      expect(() => assertAllowedScienceHttpsUrl(new URL(bad), allowed)).toThrow(
        EgressError,
      );
    }
  });

  it('rethrows DENIED from fetcher and maps transient network errors to network_error', async () => {
    await expect(
      fetchOwnedScienceJson(
        new URL('https://api.materialsproject.org/materials/summary/'),
        {
          allowedOrigins: ['https://api.materialsproject.org'],
          signal: new AbortController().signal,
          fetcher: async () => {
            throw new EgressError('DENIED');
          },
        },
      ),
    ).rejects.toMatchObject({ code: 'DENIED' });

    await expect(
      fetchOwnedScienceJson(
        new URL('https://api.crossref.org/works/10.1063%2F1.4812323'),
        {
          allowedOrigins: ['https://api.crossref.org'],
          signal: new AbortController().signal,
          fetcher: async () => {
            throw new Error('PUBLIC_DNS_UNAVAILABLE');
          },
        },
      ),
    ).resolves.toEqual({ kind: 'network_error' });
  });
});
