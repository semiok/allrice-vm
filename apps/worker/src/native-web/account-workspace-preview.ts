import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { accountPreviewMaxBytes } from '@allrice/contracts';
import { DataAccessError } from '@allrice/database';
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

function validateSpelling(path: string) {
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
        (part) => !part || part === '.' || part === '..' || part.includes('\\'),
      )
  )
    throw deny();
}

export function accountPreviewPath(
  cwd: string,
  path: string,
  baseFile?: string,
) {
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
  const base =
    baseFile === undefined
      ? cwd
      : posix.dirname(resolve(cwd, baseFile).absolute);
  return resolve(base, path);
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
      offset,
      length,
      0,
      range === undefined ? accountPreviewMaxBytes : 2 * 1024 * 1024,
    );
    return {
      method,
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
    checkWindow(offset, length, 1, 5000);
    return {
      method,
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
    sessionId: args.workspaceFileScopeId,
    path: args.path,
    baseFile: undefined,
  } as const;
}
type PreviewRequest = ReturnType<typeof accountPreviewRequest>;

function checkWindow(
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
    throw deny();
}

export function accountPreviewResult(
  rpcId: string,
  request: PreviewRequest,
  snapshot: { absolutePath: string; data: Buffer } | null,
) {
  const failure = (code: string, message: string) =>
    Response.json({
      type: 'server-response',
      rpcId,
      result: {
        ok: false,
        error: {
          code,
          message,
          details: { path: request.path },
        },
      },
    });
  if (!snapshot) return failure('workspace-file/not-found', 'File not found.');
  const { data, absolutePath } = snapshot;
  const stat = {
    absolutePath,
    version: createHash('sha256').update(data).digest('hex'),
    bytes: data.length,
  };
  if (request.method === 'workspaceFiles/stat')
    return encodeResult(rpcId, stat, []);
  const { offset, length } = request;
  if (request.method === 'workspaceFiles/readBytes') {
    const part = data.subarray(offset, offset + length);
    return encodeResult(
      rpcId,
      { ...stat, offset, eof: offset + part.length >= data.length, data: null },
      [{ path: ['data'], bytes: part }],
    );
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return failure('workspace-file/not-text', 'The file is not UTF-8 text.');
  }
  if (text.includes('\0'))
    return failure('workspace-file/not-text', 'The file is not UTF-8 text.');
  let start = 0;
  let index = 1;
  while (index < offset && start < text.length) {
    const newline = text.indexOf('\n', start);
    start = newline === -1 ? text.length : newline + 1;
    index += 1;
  }
  const page = [];
  while (page.length < length && start < text.length) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    page.push(text.slice(start, end));
    start = newline === -1 ? end : end + 1;
  }
  const contents = page.join('\n');
  if (Buffer.byteLength(contents) > 2 * 1024 * 1024)
    return failure(
      'workspace-file/too-large',
      'The selected page exceeds the preview limit.',
    );
  return encodeResult(
    rpcId,
    {
      ...stat,
      offset,
      text: contents,
      lines: page.length,
      eof: start >= text.length,
    },
    [],
  );
}
