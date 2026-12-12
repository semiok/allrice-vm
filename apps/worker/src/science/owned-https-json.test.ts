import type { NetworkInterfaceInfo } from 'node:os';
import { networkInterfaces } from 'node:os';
import { EgressError } from '@allrice/egress-gateway';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const dnsMock = vi.hoisted(() => ({
  lookup:
    vi.fn<
      (
        hostname: string,
        options: { all: true; verbatim: true },
      ) => Promise<{ address: string; family: number }[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: dnsMock.lookup,
}));

import {
  assertAllowedScienceHttpsUrl,
  fetchOwnedScienceJson,
  isAllowedSciencePublicAddress,
  resolvePinnedPublicDnsHost,
} from './owned-https-json.js';

describe('owned-https-json DNS pinning & synthetic fake-ip compensation', () => {
  beforeEach(() => {
    dnsMock.lookup.mockReset();
  });

  it('checks own-interface CIDR blocks and IPv6 scope-id canonicalization via BlockList', () => {
    const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
      en0: [
        {
          address: '172.64.149.10',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: '172.64.149.10/24',
        },
        {
          address: '2606:4700:4700:0000:0000:0000:0000:1111%en0',
          netmask: 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
          family: 'IPv6',
          mac: '00:00:00:00:00:01',
          internal: false,
          scopeid: 4,
          cidr: '2606:4700:4700:0000:0000:0000:0000:1111/128',
        },
      ],
    };

    // Baseline: without matching interface entries, both public addresses are allowed.
    expect(isAllowedSciencePublicAddress('172.64.149.197', {})).toBe(true);
    expect(isAllowedSciencePublicAddress('2606:4700:4700::1111', {})).toBe(
      true,
    );
    // Distinct public IPv4/IPv6 outside local interface CIDRs are allowed.
    expect(isAllowedSciencePublicAddress('104.20.26.229', interfaces)).toBe(
      true,
    );
    expect(
      isAllowedSciencePublicAddress('2606:4700:4700::1001', interfaces),
    ).toBe(true);
    // Own-interface IPv4 CIDR subnet match is denied by BlockList.
    expect(isAllowedSciencePublicAddress('172.64.149.197', interfaces)).toBe(
      false,
    );
    // Own-interface IPv6 canonical form matching %scopeid entry is denied by BlockList.
    expect(
      isAllowedSciencePublicAddress('2606:4700:4700::1111', interfaces),
    ).toBe(false);
    // Private, loopback, link-local, synthetic fake-ip, and malformed literals are denied.
    for (const denied of [
      '198.18.0.179',
      '127.0.0.1',
      '10.0.0.1',
      '169.254.169.254',
      '::1',
      'fe80::1',
      'not-an-ip',
    ]) {
      expect(isAllowedSciencePublicAddress(denied, interfaces)).toBe(false);
    }
  });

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

  it('maps PUBLIC_ADDRESS_DENIED, non-public answers, and mismatched IP/family pairs to EgressError(DENIED)', async () => {
    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
        async () => {
          throw new Error('PUBLIC_ADDRESS_DENIED');
        },
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });

    for (const badAnswers of [
      [{ address: '127.0.0.1', family: 4 }],
      [{ address: '198.18.0.179', family: 4 }],
      [{ address: '172.64.149.197', family: 6 }],
      [{ address: '2606:4700:4700::1001', family: 4 }],
      [{ address: '172.64.149.197', family: 99 }],
      [{ address: 'not-an-ip', family: 4 }],
      [],
    ]) {
      await expect(
        resolvePinnedPublicDnsHost(
          'api.materialsproject.org',
          new AbortController().signal,
          async () => badAnswers,
        ),
      ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });
    }
  });

  it('exercises real resolvePublicAddresses and default fetchOwnedScienceJson to fail closed on private and mixed synthetic+private DNS', async () => {
    // 1. Pure public system DNS resolves directly through real resolvePublicAddresses.
    dnsMock.lookup.mockResolvedValueOnce([
      { address: '172.64.149.197', family: 4 },
    ]);
    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
      ),
    ).resolves.toEqual({ address: '172.64.149.197', family: 4 });

    // 2. Mixed synthetic fake-ip + private RFC1918 MUST NOT fall back to DoH and MUST fail closed.
    dnsMock.lookup.mockResolvedValueOnce([
      { address: '198.18.0.179', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(
      resolvePinnedPublicDnsHost(
        'api.materialsproject.org',
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });

    // 3. Default fetchOwnedScienceJson (no custom fetcher) calls real resolvePinnedPublicDnsHost
    //    and fails closed with EgressError(DENIED) before opening any socket on private/mixed DNS.
    dnsMock.lookup.mockResolvedValueOnce([
      { address: '198.18.0.179', family: 4 },
      { address: '10.0.0.1', family: 4 },
    ]);
    await expect(
      fetchOwnedScienceJson(
        new URL('https://api.materialsproject.org/materials/summary/'),
        {
          allowedOrigins: ['https://api.materialsproject.org'],
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });

    dnsMock.lookup.mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }]);
    await expect(
      fetchOwnedScienceJson(
        new URL('https://api.crossref.org/works/10.1063%2F1.4812323'),
        {
          allowedOrigins: ['https://api.crossref.org'],
          signal: new AbortController().signal,
        },
      ),
    ).rejects.toMatchObject({ name: 'EgressError', code: 'DENIED' });
    expect(dnsMock.lookup).toHaveBeenCalledTimes(4);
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
