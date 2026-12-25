import { AsyncLocalStorage } from 'node:async_hooks';
import type { TransactionSql } from 'postgres';
import type { RequestContext } from '@allrice/contracts';
import { getDatabase } from './core/client.ts';
import { DataAccessError } from './data-access-error.ts';
import { withDEntryAccountReadPublication } from './d-entry-account-host.ts';
import {
  lockDEntryAccountBrowser,
  lockDEntryAccountBrowserRelease,
  lockDEntryAccountPublicationSources,
  type DEntryAccountPublicationSource,
} from './d-entry-account-publication.ts';
import { requireCurrentPlatformAdmin } from './platform-authority.ts';

type Publish = (signal: AbortSignal, write: () => void) => Promise<void>;
type Login = {
  personId: string;
  loginSessionId: string;
  publish?: Publish;
  committedWrite?: true;
};
type ResourceScope = {
  organizationId: string;
  workspaceId: string;
  sources?: readonly DEntryAccountPublicationSource[];
  sessionId?: string;
  runId?: string;
  requireExecution?: true;
  lockResource?: (tx: TransactionSql) => Promise<void>;
};
const key = Symbol.for('allrice.d-entry.login-http-publication');
const host = globalThis as typeof globalThis & {
  [key]?: AsyncLocalStorage<{ login?: Login }>;
};
const publication = (host[key] ??= new AsyncLocalStorage());

export function withDEntryLoginHttpPublication<T>(
  handle: (current: () => Login | undefined) => T,
) {
  const state: { login?: Login } = {};
  return publication.run(state, () => handle(() => state.login));
}

export function bindDEntryLoginHttpPublication(login: Login) {
  const state = publication.getStore();
  if (!state) return false;
  state.login = login;
  return true;
}

/** The login ID has already been bound by Web authentication. Hold the live
 * organization, workspace and login and the route's source at the last send. */
export async function publishDEntryScopedLoginOutput(
  scope: Login & ResourceScope,
  signal: AbortSignal,
  write: () => void,
) {
  const { organizationId, workspaceId, personId, sessionId, runId, sources } =
    scope;
  await withDEntryAccountReadPublication(
    getDatabase(),
    signal,
    async (tx, publication) => {
      const login = await lockDEntryAccountBrowser(
        tx,
        scope,
        undefined,
        [workspaceId],
        scope.requireExecution === true,
      );
      if (performance.now() >= login.confirmedExpiredAt)
        throw new DataAccessError('authentication_required');
      if (scope.requireExecution)
        await lockDEntryAccountBrowserRelease(tx, scope, publication.signal);
      if (sources?.length)
        await lockDEntryAccountPublicationSources(tx, {
          organizationId,
          workspaceId,
          personId,
          sources,
        });
      if (sessionId) {
        const [session] = await tx`select id from allrice_chat_sessions
          where id=${sessionId} and organization_id=${organizationId} and workspace_id=${workspaceId}
            and owner_id=${personId} and archived_at is null for share`;
        if (!session) throw new DataAccessError('not_found');
      }
      if (runId) {
        const [run] = await tx`select id from allrice_runs
          where id=${runId} and organization_id=${organizationId} and workspace_id=${workspaceId}
            and (owner_id=${personId} or visibility in ('workspace', 'organization')) for share`;
        if (!run) throw new DataAccessError('not_found');
      }
      await scope.lockResource?.(tx);
      publication.publish(() => {
        if (performance.now() >= login.publishBefore)
          throw new DataAccessError('authentication_required');
        write();
      });
    },
  );
}

export function bindDEntryResourceHttpPublication(
  context: RequestContext,
  resource: Pick<
    ResourceScope,
    | 'workspaceId'
    | 'sources'
    | 'sessionId'
    | 'runId'
    | 'requireExecution'
    | 'lockResource'
  >,
  committedWrite?: true,
) {
  if (context.actor.type !== 'user' || !context.sessionId) return false;
  const login = {
    personId: context.actor.id,
    loginSessionId: context.sessionId,
  };
  return bindDEntryLoginHttpPublication({
    ...login,
    ...(committedWrite && { committedWrite }),
    publish: (signal, write) =>
      publishDEntryScopedLoginOutput(
        { ...login, ...resource, organizationId: context.organizationId },
        signal,
        write,
      ),
  });
}

export function bindDEntryAdminHttpPublication(
  context: RequestContext,
  committedWrite?: true,
) {
  if (context.actor.type !== 'user' || !context.sessionId) return false;
  return bindDEntryLoginHttpPublication({
    personId: context.actor.id,
    loginSessionId: context.sessionId,
    ...(committedWrite && { committedWrite }),
    publish: (signal, write) =>
      withDEntryAccountReadPublication(
        getDatabase(),
        signal,
        async (tx, publication) => {
          await requireCurrentPlatformAdmin(context, tx);
          publication.publish(write);
        },
      ),
  });
}
