import { z } from 'zod';
import { posix } from 'node:path';
import {
  accountPreviewMaxBytes,
  delegatedArtifactPreviewPath,
  DeliveryFormatSchema,
  UuidSchema,
  type DelegatedArtifactReference,
  type StorageObject,
  type StoragePort,
} from '@allrice/contracts';
import { DataAccessError, readArtifactBytes } from '@allrice/database';
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol';
import { previewOfficePdf } from '@allrice/office-runtime/preview';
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

const officePreviewEndpoints = new Set([
  'officeKit/generation',
  'officeKit/render',
]);
const officePreviewGenerationRequest = z.strictObject({
  args: z.strictObject({}),
});
const officePreviewRenderRequest = z.strictObject({
  args: z.strictObject({
    workspaceFileScopeId: z.string().min(1).max(256),
    path: z.string().min(1).max(512),
    priority: z.enum(['foreground', 'background']),
  }),
});

export function isAccountPreviewEndpoint(
  endpoint: string,
): endpoint is PreviewEndpoint {
  return Object.hasOwn(endpoints, endpoint);
}

export function isAccountOfficePreviewEndpoint(
  endpoint: string,
): endpoint is 'officeKit/generation' | 'officeKit/render' {
  return officePreviewEndpoints.has(endpoint);
}

export function accountOfficePreviewRequest(
  method: 'officeKit/generation' | 'officeKit/render',
  payload: unknown,
) {
  if (method === 'officeKit/generation') {
    officePreviewGenerationRequest.parse(payload);
    return { method } as const;
  }
  const { args } = officePreviewRenderRequest.parse(payload);
  return {
    method,
    sessionId: args.workspaceFileScopeId,
    path: args.path,
  } as const;
}

export function accountDelegatedPreviewAddress(
  path: string,
  baseFile?: string,
) {
  const prefix = '/.allrice-delegated-artifacts/';
  if (baseFile?.startsWith(prefix)) throw deny();
  if (!path.startsWith(prefix)) return;
  if (baseFile !== undefined) throw deny();
  const [id, suffix, ...extra] = path.slice(prefix.length).split('.');
  const file = {
    id: UuidSchema.parse(id),
    format: DeliveryFormatSchema.parse(suffix),
  };
  if (extra.length || delegatedArtifactPreviewPath(file) !== path) throw deny();
  return file;
}

/** Give the native workspace preview transport the verified, immutable bytes.
 * The synthetic address cannot be sent to the Guest filesystem. */
export async function readAccountDelegatedPreview(
  request: AccountPreviewRequest,
  { id, format }: Pick<DelegatedArtifactReference, 'id' | 'format'>,
  object: StorageObject,
  storage: StoragePort,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const snapshot = (bytes: number, body: Uint8Array) =>
    Buffer.concat([
      Buffer.from(
        JSON.stringify({ bytes, version: id, eof: true, lines: 0 }) + '\n',
      ),
      body,
    ]);
  const tooLarge = () =>
    Buffer.from(
      JSON.stringify({ error: 'too-large', limit: accountPreviewMaxBytes }) +
        '\n',
    );
  if (request.mode === 'stat')
    return snapshot(object.sizeBytes, Buffer.alloc(0));
  if (request.mode !== 'whole' || format === 'zip') throw deny();
  if (object.sizeBytes > accountPreviewMaxBytes) return tooLarge();

  const contents =
    format === 'docx' || format === 'pptx'
      ? (
          await previewOfficePdf({
            objectId: object.id,
            checksum: object.checksum!,
            sizeBytes: object.sizeBytes,
            format,
            signal,
            async read(active, maximum) {
              active.throwIfAborted();
              const bytes = await readArtifactBytes(storage, object, maximum);
              active.throwIfAborted();
              return bytes;
            },
          })
        ).pdf
      : await readArtifactBytes(storage, object, accountPreviewMaxBytes);
  signal.throwIfAborted();
  if (contents.byteLength > accountPreviewMaxBytes) return tooLarge();
  return snapshot(contents.byteLength, contents);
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
  if (path.startsWith('/') || /^[a-z][a-z0-9+.-]*:/iu.test(path)) throw deny();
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
    if (range !== undefined && length > 2 * 1024 * 1024)
      throw new RemoteError(
        'workspace-file/too-large',
        'The requested byte window is too large.',
        { path: args.path, limit: 2 * 1024 * 1024 },
      );
    checkWindow(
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
    checkWindow(offset, length, 1, 5000);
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
    throw new RemoteError('gateway/bad-request', 'Invalid preview window.', {});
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

export function assertAccountPreviewBaseFile(
  data: Buffer | null,
  path: string,
) {
  if (data === null)
    throw new RemoteError('workspace-file/not-found', 'Base file not found.', {
      path,
    });
  const separator = data.indexOf(10);
  if (separator < 0 || separator > 512 || separator !== data.length - 1)
    throw deny();
  const header: unknown = JSON.parse(data.toString('utf8', 0, separator));
  const refused = refusedSnapshot.safeParse(header);
  if (refused.success) {
    if (refused.data.error === 'too-large')
      throw new RemoteError(
        'workspace-file/too-large',
        'Base file exceeds the preview limit.',
        { path, limit: refused.data.limit },
      );
    throw new RemoteError(
      'workspace-file/not-regular-file',
      'Base path is not a regular file.',
      { path, kind: refused.data.kind },
    );
  }
  snapshotHeader.parse(header);
}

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
