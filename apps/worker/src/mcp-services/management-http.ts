import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  accountEntrySessionHeader,
  sessionRevocationReasonHeader,
  UuidSchema,
} from '@allrice/contracts';
import {
  McpServiceAppKeySchema,
  McpServiceDisconnectRequestSchema,
} from '@allrice/contracts/mcp-services';
import { authenticateSession, withQueuedDatabaseRead } from '@allrice/database';
import {
  McpServiceError,
  mcpServiceProblem,
} from '@allrice/database/mcp-services';
import { dEntryBearer } from '../d-entry/http.js';
import { createMcpServicesOAuth, isMcpOAuthOrigin } from './oauth/callback.js';
import { hostedAccountId } from './oauth/composio.js';

const identity = {
  organizationId: UuidSchema,
  workspaceId: UuidSchema,
  sessionId: UuidSchema,
};
const origin = z.string().max(512).refine(isMcpOAuthOrigin);
const appKey = McpServiceAppKeySchema;
const requestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ ...identity, operation: z.literal('feishu-binding') }),
  z.strictObject({
    ...identity,
    operation: z.literal('connect'),
    appKey,
    origin,
  }),
  z.strictObject({
    ...identity,
    operation: z.literal('callback'),
    appKey,
    origin,
    state: z.string().length(43),
    cancelled: z.boolean(),
    code: z.string().min(1).max(4096).optional(),
    accountId: hostedAccountId.optional(),
    portalExpiresAt: z.int().positive().optional(),
  }),
  z.strictObject({
    ...identity,
    operation: z.literal('disconnect'),
    appKey,
    ...McpServiceDisconnectRequestSchema.shape,
  }),
]);

export function createMcpServicesManagementHttp(
  lifetime: AbortSignal,
  service = createMcpServicesOAuth({ lifetime }),
  authenticate = authenticateSession,
) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url !== '/internal/mcp-services') return false;
    const disconnected = new AbortController();
    const signal = AbortSignal.any([
      lifetime,
      disconnected.signal,
      AbortSignal.timeout(25_000),
    ]);
    const onClose = () => disconnected.abort();
    response.once('close', onClose);
    const headers = {
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'content-type': 'application/json; charset=utf-8',
    };
    try {
      if (request.method !== 'POST') {
        response.writeHead(405, { ...headers, Allow: 'POST' }).end();
        return true;
      }
      const token = dEntryBearer(request);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        signal.throwIfAborted();
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += bytes.length;
        if (size > 8192) throw new McpServiceError('MCP_INVALID_REQUEST');
        chunks.push(bytes);
      }
      const input = requestSchema.parse(
        JSON.parse(Buffer.concat(chunks).toString('utf8')),
      );
      const context = await withQueuedDatabaseRead(signal, () =>
        authenticate(
          token,
          {
            organizationId: input.organizationId,
            workspaceId: input.workspaceId,
          },
          'employee',
          { reportAccountDisabled: true },
        ),
      );
      if (
        !context ||
        context.sessionId !== input.sessionId ||
        context.organizationId !== input.organizationId ||
        context.workspaceId !== input.workspaceId
      )
        throw new McpServiceError('MCP_AUTHENTICATION_REQUIRED');
      let body: unknown;
      switch (input.operation) {
        case 'feishu-binding':
          body = {
            binding: await withQueuedDatabaseRead(signal, () =>
              service.feishuBinding(context),
            ),
          };
          break;
        case 'connect':
          body = await service.connect(
            context,
            input.appKey,
            input.origin,
            signal,
          );
          break;
        case 'callback':
          body = { result: await service.complete(context, input, signal) };
          break;
        case 'disconnect':
          body = await service.disconnect(
            context,
            input.appKey,
            input.connectionGeneration,
            signal,
          );
          break;
      }
      if (!response.destroyed)
        response.writeHead(200, headers).end(JSON.stringify(body));
    } catch (error) {
      const { status, code, loginSessionId } = mcpServiceProblem(error);
      if (status >= 500 && !response.destroyed) {
        console.warn('[mcp-services] management request failed', { code });
      }
      if (!response.destroyed)
        response
          .writeHead(status, {
            ...headers,
            ...(loginSessionId && {
              [accountEntrySessionHeader]: loginSessionId,
              [sessionRevocationReasonHeader]: code,
            }),
          })
          .end(JSON.stringify({ code }));
    } finally {
      response.off('close', onClose);
    }
    return true;
  };
}
