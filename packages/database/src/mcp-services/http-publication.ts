import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestContext } from '@allrice/contracts';
import type postgres from 'postgres';
import { withDEntryAccountReadPublication } from '../d-entry-account-host.ts';
import {
  lockDEntryAccountBrowser,
  monotonicPortalDeadline,
} from '../d-entry-account-publication.ts';
import { isPlatformAdmin } from '../platform-authority.ts';
import { mcpDatabase, McpServiceError, mcpServiceScope } from './common.ts';

export type McpServiceReadTransaction = postgres.TransactionSql;

type McpServicesReply = {
  status: number;
  body: string;
  headers?: Record<string, string>;
};
type Send = (reply: McpServicesReply) => void;
type Prepare = (send: Send) => Promise<void>;
const publicationKey = Symbol.for('allrice.mcp-services.http-publication');
const host = globalThis as typeof globalThis & {
  [publicationKey]?: AsyncLocalStorage<{ prepare?: Prepare }>;
};
// The production HTTP listener and bundled Next routes share the deferred
// response callback for this request.
const publication = (host[publicationKey] ??= new AsyncLocalStorage());

export function withMcpServicesHttpPublication<T>(
  run: (current: () => Prepare | undefined) => T,
) {
  const request: { prepare?: Prepare } = {};
  return publication.run(request, () => run(() => request.prepare));
}

export function deferMcpServicesHttpReply(prepare: Prepare) {
  const request = publication.getStore();
  if (!request) return false;
  request.prepare = prepare;
  return true;
}

// Use the native account publication's lock order and monotonic login window.
// The supplied send is synchronous. Provider HTTP and product writes finish
// before this read transaction starts and cannot be replayed by its retry.
export async function publishMcpServicesReply(
  context: RequestContext,
  token: string,
  signal: AbortSignal,
  read: (tx: McpServiceReadTransaction) => Promise<string>,
  send: Send,
  options?: {
    sql?: ReturnType<typeof mcpDatabase>;
    requireWritableMembership?: boolean;
    portalExpiresAt?: number | undefined;
    attemptExpiresAt?: number | undefined;
  },
) {
  const sql = options?.sql ?? mcpDatabase();
  const portalExpiresAt = options?.portalExpiresAt;
  const portal = monotonicPortalDeadline(portalExpiresAt);
  const attemptExpiresAt = options?.attemptExpiresAt;
  await withDEntryAccountReadPublication(
    sql,
    signal,
    async (tx, publication) => {
      const scope = mcpServiceScope(context);
      const login = await lockDEntryAccountBrowser(
        tx,
        scope,
        token,
        [scope.workspaceId],
        options?.requireWritableMembership ?? false,
      );
      if (performance.now() >= login.confirmedExpiredAt)
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
      if (await isPlatformAdmin(context, tx))
        throw new McpServiceError('MCP_AUTHORIZATION_DENIED');
      const body = await read(tx);
      const checkedAt = performance.now();
      const [attempt] =
        attemptExpiresAt === undefined
          ? []
          : await tx<{ remaining_ms: number }[]>`
        select (1000 * extract(epoch from (to_timestamp(${attemptExpiresAt}::float8 / 1000)
          - clock_timestamp())))::float8 as remaining_ms`;
      publication.publish(() => {
        const now = performance.now();
        if (
          now >=
            Math.min(login.confirmedExpiredAt, portal.confirmedExpiredAt) ||
          (portalExpiresAt !== undefined && Date.now() >= portalExpiresAt)
        )
          throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
        if (
          now >=
          Math.min(
            login.publishBefore,
            portal.publishBefore,
            checkedAt + (attempt?.remaining_ms ?? Infinity),
          )
        )
          throw new McpServiceError('MCP_TEMPORARILY_UNAVAILABLE');
        send({ status: 200, body });
      });
    },
  );
}
