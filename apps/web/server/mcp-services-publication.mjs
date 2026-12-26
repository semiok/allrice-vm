import { URL } from 'node:url';
import { withMcpServicesHttpPublication } from '@allrice/database/mcp-services';

const directory = '/api/v1/me/mcp-services';
const connection = /^\/api\/v1\/me\/mcp-services\/[^/]+$/u;
const connect = /^\/api\/v1\/me\/mcp-services\/[^/]+\/connect$/u;
const oauthCallback = /^\/api\/v1\/mcp\/oauth\/(?:feishu|composio)\/callback$/u;
const employeeMatrix = /^\/api\/v1\/me\/mcp-services\/[^/]+\/employees$/u;
const pendingReceipt = /^\/api\/v1\/me\/mcp-services\/[^/]+\/receipts$/u;
const organizationFeishu =
  /^\/api\/v1\/admin\/organizations\/[^/]+\/feishu-app$/u;
const operationReceipt =
  /^\/api\/v1\/me\/mcp-services\/[^/]+\/receipts\/[^/]+$/u;
const threadDiagnostics = '/api/v1/admin/thread-diagnostics';
const threadTrajectory =
  /^\/api\/v1\/admin\/thread-diagnostics\/[0-9a-f]{64}$/u;

export function handleMcpServicesHttpPublication(request, response, handle) {
  let path;
  try {
    path = decodeURIComponent(
      new URL(request.url ?? '/', 'http://localhost').pathname,
    )
      .replace(/\/{2,}/gu, '/')
      .replace(/\/$/u, '');
  } catch {
    return handle();
  }
  const diagnostic =
    request.method === 'GET' &&
    (path === threadDiagnostics || threadTrajectory.test(path));
  if (!(
    diagnostic ||
    (request.method === 'GET' &&
      (path === directory ||
        oauthCallback.test(path) ||
        pendingReceipt.test(path))) ||
    (['GET', 'POST'].includes(request.method) && operationReceipt.test(path)) ||
    (['GET', 'PUT'].includes(request.method) &&
      (employeeMatrix.test(path) || organizationFeishu.test(path))) ||
    (request.method === 'POST' && connect.test(path)) ||
    (request.method === 'DELETE' && connection.test(path))
  ))
    return handle();

  return withMcpServicesHttpPublication((current) => {
    const end = response.end.bind(response);
    const writeHead = response.writeHead.bind(response);
    const flushHeaders = response.flushHeaders.bind(response);
    let sending = false;
    let publishing = false;
    // Next/HTTP compression may request a flush before ending the empty
    // placeholder. Preserve its headers without admitting bytes early.
    response.writeHead = (status, reason, headers) => {
      if (publishing || !current()) return writeHead(status, reason, headers);
      response.statusCode = status;
      const fields = typeof reason === 'string' ? headers : reason;
      if (Array.isArray(fields)) {
        for (let index = 0; index < fields.length; index += 2)
          response.appendHeader(fields[index], fields[index + 1]);
      } else {
        for (const [key, value] of Object.entries(fields ?? {}))
          response.setHeader(key, value);
      }
      return response;
    };
    response.flushHeaders = () => {
      if (publishing || !current()) flushHeaders();
    };
    response.end = (...args) => {
      const prepare = current();
      if (!prepare) return end(...args);
      if (sending || response.destroyed || response.writableEnded)
        return response;
      sending = true;
      const send = ({ status, body, headers }) => {
        if (response.destroyed || response.writableEnded) return;
        if (response.headersSent) {
          response.destroy();
          return;
        }
        publishing = true;
        response.statusCode = status;
        response.statusMessage = undefined;
        response.removeHeader('content-encoding');
        response.removeHeader('content-length');
        response.setHeader('Content-Type', 'application/json; charset=utf-8');
        response.setHeader('Cache-Control', 'private, no-store');
        response.setHeader('Referrer-Policy', 'no-referrer');
        for (const [name, value] of Object.entries(headers ?? {}))
          response.setHeader(name, value);
        const callback = args.find((arg) => typeof arg === 'function');
        end(body, callback);
      };
      void prepare(send).catch(() =>
        send({
          status: 503,
          body: diagnostic
            ? '{"error":"TRAJECTORY_UNAVAILABLE"}'
            : '{"code":"MCP_TEMPORARILY_UNAVAILABLE"}',
        }),
      );
      return response;
    };
    return handle();
  });
}
