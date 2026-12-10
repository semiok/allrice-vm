import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configuredManagedOrigins,
  configuredPublicOrigin,
  managedFileDownloadUrl,
  parseTrustedPublicOrigin,
  qualifyArtifactDownloadUrls,
  qualifyManagedFileDownloadUrl,
} from './config.js';

const objectId = '00000000-0000-4000-8000-000000000042';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('worker public origin configuration and managed download URLs', () => {
  it('accepts only canonical http(s) origins without credentials, paths, queries, or fragments', () => {
    expect(parseTrustedPublicOrigin('https://allrice.bplabs.xyz')).toBe(
      'https://allrice.bplabs.xyz',
    );
    expect(parseTrustedPublicOrigin('  https://allrice.bplabs.xyz/  ')).toBe(
      'https://allrice.bplabs.xyz',
    );
    expect(parseTrustedPublicOrigin('http://localhost:3311')).toBe(
      'http://localhost:3311',
    );
    expect(parseTrustedPublicOrigin('http://127.0.0.1:3000/')).toBe(
      'http://127.0.0.1:3000',
    );

    for (const invalid of [
      undefined,
      null,
      '',
      '   ',
      '/api/v1/files',
      '//allrice.bplabs.xyz',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://allrice.bplabs.xyz',
      'https://user:pass@allrice.bplabs.xyz',
      'https://allrice.bplabs.xyz/subpath',
      'https://allrice.bplabs.xyz?next=evil',
      'https://allrice.bplabs.xyz#frag',
    ]) {
      expect(parseTrustedPublicOrigin(invalid)).toBeNull();
    }
  });

  it('reads ALLRICE_PUBLIC_URL dynamically and never falls back to a hardcoded domain', () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', '');
    expect(configuredPublicOrigin()).toBeNull();
    expect(configuredManagedOrigins()).toEqual([]);

    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://allrice.bplabs.xyz/');
    expect(configuredPublicOrigin()).toBe('https://allrice.bplabs.xyz');
    expect(configuredManagedOrigins()).toEqual(['https://allrice.bplabs.xyz']);

    vi.stubEnv('ALLRICE_PUBLIC_URL', 'javascript:alert(1)');
    expect(configuredPublicOrigin()).toBeNull();
    expect(configuredManagedOrigins()).toEqual([]);
  });

  it('constructs absolute managed download URLs when configured and relative URLs when unset', () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', '');
    expect(
      managedFileDownloadUrl(objectId, { fileName: '发票审核原型.html' }),
    ).toBe(
      `/api/v1/files/${objectId}/download?name=${encodeURIComponent('发票审核原型.html')}`,
    );
    expect(managedFileDownloadUrl(objectId)).toBe(
      `/api/v1/files/${objectId}/download`,
    );

    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://allrice.bplabs.xyz');
    expect(
      managedFileDownloadUrl(objectId, { fileName: '发票审核原型.html' }),
    ).toBe(
      `https://allrice.bplabs.xyz/api/v1/files/${objectId}/download?name=${encodeURIComponent('发票审核原型.html')}`,
    );
    expect(managedFileDownloadUrl(objectId)).toBe(
      `https://allrice.bplabs.xyz/api/v1/files/${objectId}/download`,
    );
  });

  it('qualifies only safe relative /api/v1/files/ URLs and preserves foreign/unsafe URLs untouched', () => {
    vi.stubEnv('ALLRICE_PUBLIC_URL', 'https://allrice.bplabs.xyz');
    const relative = `/api/v1/files/${objectId}/download?workspaceId=ws-1&name=demo.html`;
    expect(qualifyManagedFileDownloadUrl(relative)).toBe(
      `https://allrice.bplabs.xyz${relative}`,
    );

    for (const untouched of [
      `https://evil.example/api/v1/files/${objectId}/download`,
      `//evil.example/api/v1/files/${objectId}/download`,
      'javascript:alert(1)',
      '/api/v1/files/../../etc/passwd',
      '/api/v1/other',
    ]) {
      expect(qualifyManagedFileDownloadUrl(untouched)).toBe(untouched);
    }

    const payload = {
      project: { id: 'p1' },
      artifacts: [
        { objectId, downloadUrl: relative },
        {
          objectId,
          downloadUrl: `https://evil.example/api/v1/files/${objectId}/download`,
        },
      ],
    };
    const qualified = qualifyArtifactDownloadUrls(payload);
    expect(qualified.artifacts[0]!.downloadUrl).toBe(
      `https://allrice.bplabs.xyz${relative}`,
    );
    expect(qualified.artifacts[1]!.downloadUrl).toBe(
      `https://evil.example/api/v1/files/${objectId}/download`,
    );
    expect(payload.artifacts[0]!.downloadUrl).toBe(relative);
  });
});
