import {
  AppearanceSchema,
  DEntrySessionChangeSchema,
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

export const accountThemeUpdateArgs = z.strictObject({
  ns: z.literal('ui-theme'),
  patch: z.strictObject({ preference: AppearanceSchema }),
  expectedRevision: z.number().int().nonnegative().optional(),
});

const rename = TYPERT_REMOTE.methods['session/rename'];
const renameInput = rename.input({ strict: true }).create();
const renameResult = rename.result
  .create()
  .pipe(z.object({ title: z.string(), seq: z.number() }));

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
  const change = DEntrySessionChangeSchema.parse({ title: request.title });
  if (!('title' in change)) throw new DataAccessError('authorization_denied');
  let reply: z.infer<typeof renameResult> | undefined;
  await writeDEntryAccountSessionMetadata(
    context,
    { threadId, workspaceId, employeeInstanceId },
    host,
    change,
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
          args: { request: { sessionId: id, title: change.title } },
        },
        active,
      );
      reply = renameResult.parse(result.value);
      return { title: reply.title };
    },
  );
  signal.throwIfAborted();
  if (!reply) throw Error('Missing native rename acknowledgement');
  return reply;
}
