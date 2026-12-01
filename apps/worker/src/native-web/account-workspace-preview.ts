import { z } from 'zod';
import { posix } from 'node:path';
import { accountPreviewMaxBytes } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-workspace-files/remote';
import { encodeResult } from '../d-entry/principal-page-rpc.js';

const endpoints = {
  'workspaceFiles/stat': TYPERT_REMOTE.methods['workspaceFiles/stat'],
  'workspaceFiles/read': TYPERT_REMOTE.methods['workspaceFiles/read'],
  'workspaceFiles/readBytes': TYPERT_REMOTE.methods['workspaceFiles/readBytes'],
} as const;
type PreviewEndpoint = keyof typeof endpoints;
const deny = () => new DataAccessError('authorization_denied');
const workRoot = '/work/employees';
const employeeId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function isAccountPreviewEndpoint(
  endpoint: string,
): endpoint is PreviewEndpoint {
  return Object.hasOwn(endpoints, endpoint);
}

function validateSpelling(path: string, fromBase = false) {
  if (
    !path ||
    path.length > 512 ||
    Array.from(path, (unit) => unit.charCodeAt(0)).some(
      (unit) => unit < 32 || unit === 127,
    )
  )
    throw deny();
  if (
    (path.startsWith('/') ? path.slice(1) : path)
      .split('/')
      .some(
        (part) =>
          !part ||
          (!fromBase && (part === '.' || part === '..')) ||
          part.includes('\\'),
      )
  )
    throw deny();
}

export function accountPreviewPath(
  cwd: string,
  path: string,
  baseFile?: string,
): { absolute: string; relative: string; baseRelative?: string } {
  const resolve = (relativeTo: string, requested: string) => {
    validateSpelling(requested);
    const absolute = requested.startsWith('/')
      ? requested
      : posix.join(relativeTo, requested);
    const relative = posix.relative(workRoot, absolute);
    const [employee, firstPart] = relative.split('/');
    if (
      !employee ||
      !employeeId.test(employee) ||
      !firstPart ||
      relative.length > 512
    )
      throw deny();
    return { absolute, relative };
  };
  if (baseFile === undefined) return resolve(cwd, path);
  const base = resolve(cwd, baseFile);
  if (path.startsWith('/') || path.split('/')[0]?.includes(':')) throw deny();
  validateSpelling(path, true);
  const target = resolve(cwd, posix.join(posix.dirname(base.absolute), path));
  if (target.relative.split('/')[0] !== base.relative.split('/')[0])
    throw deny();
  return { ...target, baseRelative: base.relative };
}

export function accountPreviewRequest(
  method: PreviewEndpoint,
  payload: unknown,
) {
  if (
    !payload ||
    typeof payload !== 'object' ||
    !('args' in payload) ||
    Reflect.ownKeys(payload).length !== 1
  )
    throw deny();
  if (method === 'workspaceFiles/readBytes') {
    const args = endpoints[method]
      .input({ strict: true })
      .create()
      .parse(payload.args);
    const { range, baseFile } = args.options;
    const offset = range?.offset ?? 0;
    const length =
      range === undefined
        ? accountPreviewMaxBytes
        : (range.length ?? 2 * 1024 * 1024);
    checkWindow(
      method,
      offset,
      length,
      0,
      range === undefined ? accountPreviewMaxBytes : 2 * 1024 * 1024,
    );
    return {
      method,
      mode: range === undefined ? ('whole' as const) : ('bytes' as const),
      sessionId: args.workspaceFileScopeId,
      path: args.path,
      baseFile,
      offset,
      length,
    } as const;
  }
  if (method === 'workspaceFiles/read') {
    const args = endpoints[method]
      .input({ strict: true })
      .create()
      .parse(payload.args);
    const offset = args.range.offset ?? 1;
    const length = args.range.limit ?? 5000;
    checkWindow(method, offset, length, 1, 5000);
    return {
      method,
      mode: 'text',
      sessionId: args.workspaceFileScopeId,
      path: args.path,
      baseFile: undefined,
      offset,
      length,
    } as const;
  }
  const args = endpoints[method]
    .input({ strict: true })
    .create()
    .parse(payload.args);
  return {
    method,
    mode: 'stat',
    offset: 0,
    length: 1,
    sessionId: args.workspaceFileScopeId,
    path: args.path,
    baseFile: undefined,
  } as const;
}
export type AccountPreviewRequest = ReturnType<typeof accountPreviewRequest>;

function checkWindow(
  method: PreviewEndpoint,
  offset: number,
  length: number,
  minimum: number,
  maximum: number,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < minimum ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > maximum ||
    !Number.isSafeInteger(offset + length)
  )
    throw new RemoteError(
      'gateway/arguments-invalid',
      'Invalid preview window.',
      { endpoint: method, field: 'range' },
    );
}

const refusedSnapshot = z.discriminatedUnion('error', [
  z.strictObject({ error: z.literal('too-large'), limit: z.int().positive() }),
  z.strictObject({
    error: z.literal('not-regular-file'),
    kind: z.enum(['directory', 'symlink', 'other']),
  }),
]);

const snapshotHeader = z.strictObject({
  bytes: z.int().nonnegative(),
  version: z.string().min(1).max(200),
  eof: z.boolean(),
  lines: z.int().min(0).max(5000),
});

export function accountPreviewResult(
  rpcId: string,
  request: AccountPreviewRequest,
  snapshot: { absolutePath: string; data: Buffer } | null,
) {
  const failure = (
    code: string,
    message: string,
    extra?: Record<string, string | number>,
  ) =>
    Response.json({
      type: 'server-response',
      rpcId,
      result: {
        ok: false,
        error: { code, message, details: { path: request.path, ...extra } },
      },
    });
  if (!snapshot) return failure('workspace-file/not-found', 'File not found.');
  const { data, absolutePath } = snapshot;
  const separator = data.indexOf(10);
  if (separator < 0 || separator > 512) throw deny();
  const header: unknown = JSON.parse(data.toString('utf8', 0, separator));
  const refused = refusedSnapshot.safeParse(header);
  if (refused.success) {
    if (separator !== data.length - 1) throw deny();
    return refused.data.error === 'too-large'
      ? failure(
          'workspace-file/too-large',
          'The file exceeds the preview limit.',
          { limit: refused.data.limit },
        )
      : failure(
          'workspace-file/not-regular-file',
          'The path is not a regular file.',
          { kind: refused.data.kind },
        );
  }
  const { bytes, version, eof, lines } = snapshotHeader.parse(header);
  const window = data.subarray(separator + 1);
  const stat = { absolutePath, version, bytes };
  const { offset, length } = request;
  if (request.method === 'workspaceFiles/stat') {
    if (window.length) throw deny();
    return encodeResult(rpcId, stat, []);
  }
  if (request.method === 'workspaceFiles/readBytes') {
    if (
      window.length > Math.min(length, Math.max(0, bytes - offset)) ||
      eof !== offset + window.length >= bytes
    )
      throw deny();
    return encodeResult(rpcId, { ...stat, offset, eof, data: null }, [
      { path: ['data'], bytes: window },
    ]);
  }
  if (window.length > 2 * 1024 * 1024 || lines > length) throw deny();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(window);
  } catch {
    return failure('workspace-file/not-text', 'The file is not UTF-8 text.');
  }
  if (text.includes('\0'))
    return failure('workspace-file/not-text', 'The file is not UTF-8 text.');
  return encodeResult(rpcId, { ...stat, offset, text, lines, eof }, []);
}
