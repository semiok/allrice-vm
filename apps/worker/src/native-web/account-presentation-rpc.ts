import {
  AppearanceSchema,
  DEntryPageRpcRequestSchema,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  watchDEntryIdentityAuthority,
  writeDEntryAccountSessionMetadata,
} from '@allrice/database';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { clientRequestSchema } from '@deepseek-ai/dsh-client-connection';
import { z } from 'zod';
import type { StageAAccountGuestControl } from './account-runtime.js';

export const accountRpcFailures = new WeakMap<Response, unknown>();

function setSetting<Path extends string, Value extends z.ZodType>(
  path: Path,
  value: Value,
) {
  return z.strictObject({
    op: z.literal('set'),
    path: z.tuple([z.literal(path)]),
    value,
  });
}

// The three roles and ranges are defined by the pinned DSH theme runtime.
const fontSizeSetting = z.union([
  setSetting('fontSize', z.int().min(10).max(22)),
  setSetting('codeFontSize', z.int().min(10).max(16)),
  setSetting('terminalFontSize', z.int().min(10).max(20)),
]);
const fontFamilies = z
  .string()
  .max(512)
  .refine(
    (value) =>
      value === '' ||
      value
        .split(', ')
        .every((name) =>
          /^(?:"[^"'\\<>\p{Cc},]+"|-?[a-z]+(?:-[a-z]+)*)$/iu.test(name),
        ),
  );
const themeSettingChange = z.union([
  setSetting('preference', AppearanceSchema),
  fontSizeSetting,
  setSetting('textFontFamily', fontFamilies),
  setSetting('codeFontFamily', fontFamilies),
  setSetting('terminalFontFamily', fontFamilies),
]);

export const accountPresentationMutationArgs = z.discriminatedUnion('ns', [
  z.strictObject({
    ns: z.literal('ui-theme'),
    ops: z.union([
      z.tuple([themeSettingChange]),
      // DSH's font-size shortcut can change the three roles in one write.
      z
        .array(fontSizeSetting)
        .min(2)
        .max(3)
        .refine(
          (ops) => new Set(ops.map(({ path }) => path[0])).size === ops.length,
        ),
    ]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-chat'),
    ops: z.tuple([
      z.union([
        setSetting('performanceUsage', z.enum(['compact', 'detailed'])),
        setSetting(
          'transcriptView',
          z.enum(['compact', 'standard', 'detailed', 'verbose']),
        ),
        setSetting('collapseTiming', z.enum(['completion', 'next-input'])),
      ]),
    ]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-conversation'),
    ops: z.tuple([setSetting('busyEnter', z.literal('queue'))]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    ns: z.literal('ui-settings'),
    ops: z.tuple([setSetting('enabled', z.boolean())]),
    expectedRevision: z.number().int().nonnegative().optional(),
  }),
]);

export function joinsAccountPresentationWrite(request: {
  endpoint: string;
  envelope: string;
}) {
  if (
    request.endpoint === 'session/rename' ||
    request.endpoint === 'workspace/archiveSession'
  )
    return true;
  if (request.endpoint !== 'settings/mutate') return false;
  try {
    const message = clientRequestSchema.parse(JSON.parse(request.envelope));
    const { args } = DEntryPageRpcRequestSchema.shape.payload.parse(
      message.payload,
    );
    return (
      message.method === request.endpoint &&
      accountPresentationMutationArgs.safeParse(args).success
    );
  } catch {
    // Invalid writes follow ordinary admission and its existing error path.
    return false;
  }
}

export const accountPresentationNamespace = z.enum([
  'ui-theme',
  'ui-chat',
  'ui-conversation',
  'ui-settings',
]);
export const accountPresentationInvalidationArgs = z.tuple([
  accountPresentationNamespace,
  z.number().int().nonnegative(),
]);

const rename = TYPERT_REMOTE.methods['session/rename'];
const renameInput = rename.input({ strict: true }).create();
const renameResult = rename.result.create();

export async function writeAccountPresentation(
  context: RequestContext,
  identity: DEntryIdentity,
  args: z.infer<typeof accountPresentationMutationArgs>,
  scope: DEntryPrincipalControlScope,
  scopeId: string,
  signal: AbortSignal,
) {
  const authority = await watchDEntryIdentityAuthority(
    context,
    {
      workspaceId: identity.workspaceId,
      employeeInstanceId: identity.employeeInstanceId,
      threadId: identity.threadId,
    },
    identity,
    signal,
  );
  try {
    const active = AbortSignal.any([signal, authority.revoked]);
    await authority.assertCurrent(active);
    active.throwIfAborted();
    const result = await scope.invokePage(
      { kind: 'page', scopeId, endpoint: 'settings/mutate', args },
      active,
    );
    active.throwIfAborted();
    return result;
  } finally {
    await authority.close();
  }
}

export async function renameAccountSession(
  context: RequestContext,
  host: DEntryAccountHostKey,
  root: { identity: DEntryIdentity; rootNativeSessionId: string },
  args: unknown,
  scope: Pick<DEntryPrincipalControlScope, 'invokePage'>,
  scopeId: string,
  signal: AbortSignal,
  jobId: string,
  history?: StageAAccountGuestControl['history'],
) {
  const { request } = renameInput.parse(args);
  const { threadId, workspaceId, employeeInstanceId } = root.identity;
  if (!threadId || request.sessionId !== root.rootNativeSessionId)
    throw new DataAccessError('authorization_denied');
  let reply: ReturnType<typeof renameResult.parse> | undefined;
  await writeDEntryAccountSessionMetadata(
    context,
    { threadId, workspaceId, employeeInstanceId },
    host,
    { title: request.title },
    signal,
    async (id, active, beforeNativeWrite) => {
      if (id !== request.sessionId)
        throw new DataAccessError('authorization_denied');
      if (!history) {
        // A directly supplied Principal carrier exposes the native page RPC.
        // Production Guest carriers supply the receipt-aware history port.
        await beforeNativeWrite();
        const result = await scope.invokePage(
          {
            kind: 'page',
            endpoint: 'session/rename',
            scopeId,
            args: { request: { sessionId: id, title: request.title } },
          },
          active,
        );
        reply = renameResult.parse(result.value);
        return { title: reply.title };
      }
      const result = await history.rename(
        id,
        request.title,
        active,
        beforeNativeWrite,
      );
      if (!result.prior && 'title' in result && 'seq' in result)
        reply = renameResult.parse({ title: result.title, seq: result.seq });
      return result;
    },
    jobId,
  );
  signal.throwIfAborted();
  if (!reply) throw Error('Missing native rename acknowledgement');
  return { title: reply.title, seq: reply.seq };
}
