import { expect, it } from 'vitest';
import { sidebarBrowserAddress } from './sidebar-browser-address';

it.each([
  ['  xiaohongshu.com ', 'https://xiaohongshu.com/'],
  ['www.xiaohongshu.com/explore', 'https://www.xiaohongshu.com/explore'],
  ['https://example.com:443/a?b=c', 'https://example.com/a?b=c'],
  ['HTTPS://EXAMPLE.COM/a', 'https://example.com/a'],
  ['', null],
  ['search terms', null],
  ['https://example.com/a b', null],
  ['example', null],
  ['https://example.com/a#fragment', null],
  ['//example.com', null],
  ['javascript:alert(1)', null],
  ['data:text/html,a', null],
  ['http://example.com', null],
  ['https://user:pass@example.com', null],
  ['https://example.com:8443', null],
  ['example.com:8443/path', null],
])('parses %s as %s', (input, expected) => {
  expect(sidebarBrowserAddress(input)).toBe(expected);
});
