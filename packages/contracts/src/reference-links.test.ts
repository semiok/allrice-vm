import { describe, expect, it } from 'vitest';
import {
  decodeReferenceShortId,
  encodeReferenceShortId,
  parseReferenceLink,
} from './reference-links.ts';

const revisionId = '10000000-0000-4000-8000-000000000003';
const sourceId = '20000000-0000-4000-8000-000000000004';
const workspaceId = '30000000-0000-4000-8000-000000000005';
const path = '/r/' + encodeReferenceShortId(revisionId);

describe('enterprise material revision links', () => {
  it('round trips the UUID without a lookup by using one canonical 22-character encoding', () => {
    const code = path.slice(3);
    expect(code).toHaveLength(22);
    expect(decodeReferenceShortId(code)).toBe(revisionId);
    const alternate =
      code.slice(0, -1) + String.fromCharCode(code.charCodeAt(21) + 1);
    expect(decodeReferenceShortId(alternate)).toBeUndefined();
    expect(parseReferenceLink('https://example.test' + path)).toEqual({
      revisionId,
    });
    for (const prefix of [
      'http://example.test',
      'https://user@example.test',
      'file://',
    ])
      expect(parseReferenceLink(prefix + path)).toBeUndefined();
    expect(
      parseReferenceLink(
        'https://example.test' + path + '?referenceRevision=' + sourceId,
      ),
    ).toBeUndefined();
  });

  it('accepts one complete legacy locator and refuses ambiguous selectors', () => {
    const url = new URL('https://example.test/chatflow');
    url.search = new URLSearchParams({
      workspaceId,
      referenceSource: sourceId,
      referenceRevision: revisionId,
    }).toString();
    expect(parseReferenceLink(url.href)).toMatchObject({
      revisionId,
      sourceId,
      workspaceId,
    });
    url.searchParams.append('referenceRevision', sourceId);
    expect(parseReferenceLink(url.href)).toBeUndefined();
  });
});
