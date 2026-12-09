import { expect, it } from 'vitest';
import {
  accountOfficePreviewRequest,
  accountPreviewPath,
  assertAccountPreviewBaseFile,
  accountPreviewRequest,
  accountPreviewResult,
  isAccountOfficePreviewEndpoint,
} from './account-workspace-preview.js';

const a = '/work/employees/00000000-0000-1111-8888-111111111111';
const b = '/work/employees/00000000-0000-1111-8888-222222222222';

function frame(bytes: number, data: Buffer, eof = true, lines = 0) {
  return Buffer.concat([
    Buffer.from(
      JSON.stringify({ bytes, version: 'fixture-version', eof, lines }) + '\n',
    ),
    data,
  ]);
}

it('resolves relative and explicit account workspace paths without accepting path escape', () => {
  expect(accountPreviewPath(a, 'report.md').absolute).toBe(a + '/report.md');
  expect(accountPreviewPath(a, b + '/figures/chart.png').absolute).toBe(
    b + '/figures/chart.png',
  );
  expect(
    accountPreviewPath(a, './chart.png', b + '/figures/report.md').absolute,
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
    data: frame(4, Buffer.from([1, 255]), false),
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
    data: frame(14, Buffer.from('two\nthree'), true, 2),
  };
  const statRequest = accountPreviewRequest('workspaceFiles/stat', { args });
  const stat = await accountPreviewResult('rpc', statRequest, {
    ...file,
    data: frame(14, Buffer.alloc(0)),
  }).json();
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
    data: frame(1, Buffer.from([0]), true, 1),
  }).json();
  expect(binary.result.error.code).toBe('workspace-file/not-text');
});

it('requires the actual regular base file receipt before resolving relative resources', () => {
  expect(() =>
    assertAccountPreviewBaseFile(frame(10, Buffer.alloc(0)), 'index.html'),
  ).not.toThrow();
  const denied = Buffer.from(
    JSON.stringify({ error: 'not-regular-file', kind: 'symlink' }) + '\n',
  );
  expect(() => assertAccountPreviewBaseFile(denied, 'index.html')).toThrow(
    'Base path is not a regular file.',
  );
});

it('recognizes and strictly validates office preview endpoints', () => {
  expect(isAccountOfficePreviewEndpoint('officeToPdf/generation')).toBe(true);
  expect(isAccountOfficePreviewEndpoint('officeToPdf/render')).toBe(true);
  expect(isAccountOfficePreviewEndpoint('workspaceFiles/read')).toBe(false);
  expect(
    accountOfficePreviewRequest('officeToPdf/generation', { args: {} }),
  ).toEqual({ method: 'officeToPdf/generation' });
  expect(() =>
    accountOfficePreviewRequest('officeToPdf/generation', {
      args: { extra: true },
    }),
  ).toThrow();
  expect(
    accountOfficePreviewRequest('officeToPdf/render', {
      args: {
        workspaceFileScopeId: 'root-session',
        path: 'report.docx',
        priority: 'foreground',
      },
    }),
  ).toEqual({
    method: 'officeToPdf/render',
    sessionId: 'root-session',
    path: 'report.docx',
  });
  expect(() =>
    accountOfficePreviewRequest('officeToPdf/render', {
      args: {
        workspaceFileScopeId: 'root-session',
        path: 'report.docx',
        priority: 'urgent',
      },
    }),
  ).toThrow();
});
