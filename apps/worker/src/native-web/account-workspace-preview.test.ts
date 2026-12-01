import { expect, it } from 'vitest';
import {
  accountPreviewPath,
  accountPreviewRequest,
  accountPreviewResult,
} from './account-workspace-preview.js';

const a = '/work/employees/00000000-0000-1111-8888-111111111111';
const b = '/work/employees/00000000-0000-1111-8888-222222222222';

it('resolves relative and explicit account workspace paths without accepting path escape', () => {
  expect(accountPreviewPath(a, 'report.md').absolute).toBe(a + '/report.md');
  expect(accountPreviewPath(a, b + '/figures/chart.png').absolute).toBe(
    b + '/figures/chart.png',
  );
  expect(
    accountPreviewPath(a, 'chart.png', b + '/figures/report.md').absolute,
  ).toBe(b + '/figures/chart.png');
  for (const path of [
    '/etc/passwd',
    '/work/.allrice-host-private/dsh',
    b + '/x/../report.md',
    '../report.md',
    'a//b',
    '',
  ]) {
    expect(() => accountPreviewPath(a, path)).toThrow();
    expect(() => accountPreviewPath(a, 'example.md', path)).toThrow();
  }
});

it('validates the stock binary codec and transports the exact range in its attachment', async () => {
  const args = {
    workspaceFileScopeId: 'session',
    path: 'file.png',
    options: { range: { offset: 1, length: 2 } },
  };
  const request = accountPreviewRequest('workspaceFiles/readBytes', { args });
  expect(() =>
    accountPreviewRequest('workspaceFiles/readBytes', {
      args: { ...args, options: { ...args.options, sessionId: 'other' } },
    }),
  ).toThrow();
  expect(() =>
    accountPreviewRequest('workspaceFiles/readBytes', {
      args: { ...args, options: { range: { length: -1 } } },
    }),
  ).toThrow();
  const result = await accountPreviewResult('rpc', request, {
    absolutePath: a + '/file.png',
    data: Buffer.from([0, 1, 255, 9]),
  }).formData();
  expect(JSON.parse(result.get('metadata') as string)).toMatchObject({
    result: {
      ok: true,
      value: { data: null, offset: 1, bytes: 4, eof: false },
    },
    attachments: [{ path: ['data'], codec: 'bytes', part: 'bytes-0' }],
  });
  expect(
    Array.from(
      new Uint8Array(await (result.get('bytes-0') as Blob).arrayBuffer()),
    ),
  ).toEqual([1, 255]);
});

it('uses 1-based native text pages and a shared freshness token for the captured bytes', async () => {
  const args = { workspaceFileScopeId: 'session', path: 'file.md' };
  const file = {
    absolutePath: a + '/file.md',
    data: Buffer.from('one\ntwo\nthree\n'),
  };
  const statRequest = accountPreviewRequest('workspaceFiles/stat', { args });
  const stat = await accountPreviewResult('rpc', statRequest, file).json();
  const request = accountPreviewRequest('workspaceFiles/read', {
    args: { ...args, range: { offset: 2, limit: 2 } },
  });
  const page = await accountPreviewResult('rpc', request, file).json();
  expect(page.result.value).toMatchObject({
    ...stat.result.value,
    text: 'two\nthree',
    lines: 2,
    offset: 2,
    eof: true,
  });
  const binary = await accountPreviewResult('rpc', request, {
    ...file,
    data: Buffer.from([0]),
  }).json();
  expect(binary.result.error.code).toBe('workspace-file/not-text');
});
