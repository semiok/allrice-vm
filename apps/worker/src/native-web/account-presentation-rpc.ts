import {
  AppearanceSchema,
  type DEntryAccountHostKey,
  type DEntryIdentity,
  type RequestContext,
} from '@allrice/contracts';
import {
  DataAccessError,
  writeDEntryAccountSessionMetadata,
} from '@allrice/database';
import type { DEntryPrincipalControlScope } from '@allrice/d-entry-principal/types';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { z } from 'zod';

export const accountThemeMutationArgs = z.strictObject({
  ns: z.literal('ui-theme'),
  ops: z.tuple([
    z.strictObject({
      op: z.literal('set'),
      path: z.tuple([z.literal('preference')]),
      value: AppearanceSchema,
    }),
  ]),
  expectedRevision: z.number().int().nonnegative().optional(),
});

export const accountThemeInvalidationArgs = z.tuple([
  z.literal('ui-theme'),
  z.number().int().nonnegative(),
]);

const rename = TYPERT_REMOTE.methods['session/rename'];
const renameInput = rename.input({ strict: true }).create();
const renameResult = rename.result.create();

export async function renameAccountSession(
  context: RequestContext,
  host: DEntryAccountHostKey,
  root: { identity: DEntryIdentity; rootNativeSessionId: string },
  args: unknown,
  scope: DEntryPrincipalControlScope,
  scopeId: string,
  signal: AbortSignal,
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
    },
  );
  signal.throwIfAborted();
  if (!reply) throw Error('Missing native rename acknowledgement');
  return { title: reply.title, seq: reply.seq };
}
