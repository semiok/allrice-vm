import { describe, expect, it } from 'vitest';
import { spaLoginEndpoint } from './login-page.js';

describe('SPA login destinations', () => {
  it.each([
    ['https://example.test/api/auth/login', true],
    ['https://example.test/api/login/send_code', true],
    ['https://example.test/api/oauth/token', true],
    ['https://example.test/api/auth/settings/delete', false],
    ['https://example.test/api/auth/login/logout', false],
    ['https://example.test/api/%2e%2e%2flogin', false],
    ['https://example.test/api/payments', false],
    ['https://sub.example.test/api/auth/login', false],
    ['https://other.test/api/auth/login', false],
    ['http://example.test/api/auth/login', false],
  ])(
    'limits %s to a same-origin HTTPS authentication action',
    (url, expected) => {
      expect(spaLoginEndpoint('https://example.test', new URL(url))).toBe(
        expected,
      );
    },
  );
  it.each([
    ['https://edith.xiaohongshu.com/api/sns/web/v1/login/send_code', true],
    ['https://edith.xiaohongshu.com/api/sns/web/v2/login/code', true],
    ['https://edith.xiaohongshu.com/api/sns/web/v1/login/qrcode/create', true],
    ['https://edith.xiaohongshu.com/api/sns/web/v1/login/logout', false],
    [
      'https://edith.xiaohongshu.com/api/sns/web/v1/login/social/bind_phone',
      false,
    ],
    ['https://edith.sit.xiaohongshu.com/api/sns/web/v1/login/send_code', false],
  ])(
    'limits RedNote delegation to its published authentication endpoints at %s',
    (url, expected) => {
      expect(spaLoginEndpoint('https://www.rednote.com', new URL(url))).toBe(
        expected,
      );
      expect(
        spaLoginEndpoint('https://www.xiaohongshu.com', new URL(url)),
      ).toBe(expected);
      expect(spaLoginEndpoint('https://other.example.test', new URL(url))).toBe(
        false,
      );
    },
  );
});
