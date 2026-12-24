import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';

import { McpEndpointSchema, McpError } from '@allrice/contracts';
import { HandlerError } from '../errors.js';
import { createPinnedLookup } from '../pinned-lookup.js';
import { isPublicWebAddress } from '../web-fetch.js';
import { mcpNetworkError } from './diagnostics.js';
import { resolveManagedBrowserHostnamePublic } from '../managed-browser.js';

const presetHosts = new Set([
  'mcp.linear.app',
  'api.githubcopilot.com',
  'github.com',
  'open.feishu.cn',
  'backend.composio.dev',
]);

export function validateMcpEndpoint(input: string) {
  const url = new URL(McpEndpointSchema.parse(input));
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    /\.(localhost|local|internal)$/.test(host) ||
    (isIP(host) && !isPublicWebAddress(host))
  )
    throw new McpError('MCP_SOURCE_DENIED');
  return url;
}

/** Each request is confined to its authorized MCP endpoint or SDK-discovered
 * public OAuth destination.
 * DNS is checked for every request and pinned into the actual TLS connection.
 * There is deliberately no production localhost, proxy or redirect exception. */
export function createPinnedMcpFetch(input: {
  endpoint: string;
  bearerToken: string | null;
  signal: AbortSignal;
  assertAuthorized: () => Promise<void>;
  oauthNetwork?: boolean;
  providerApi?: boolean;
  beforeConnect?: () => void;
  responseMaxBytes?: number;
}): typeof fetch {
  const endpoint = new URL(input.endpoint);
  const validate = new URL(endpoint);
  if (input.oauthNetwork) validate.search = '';
  validateMcpEndpoint(validate.href);
  return async (requestInput, init) => {
    const url = new URL(
      typeof requestInput === 'string'
        ? requestInput
        : requestInput instanceof URL
          ? requestInput.href
          : requestInput.url,
    );
    if (
      url.href !== endpoint.href ||
      ![
        'GET',
        'POST',
        'DELETE',
        ...(input.providerApi ? ['PUT'] : []),
      ].includes(init?.method ?? 'GET')
    )
      throw new McpError('MCP_SOURCE_DENIED');
    await input.assertAuthorized();
    input.signal.throwIfAborted();
    init?.signal?.throwIfAborted();
    // Reuse the browser's independently verified public DNS for official
    // presets on TUN networks. The synthetic address is never used in TLS.
    // Custom endpoints keep the existing strict system-DNS policy.
    const addresses = presetHosts.has(url.hostname)
      ? await resolveManagedBrowserHostnamePublic(url.hostname).catch(
          (error: unknown) => {
            if (
              error instanceof HandlerError &&
              error.code === 'BROWSER_ADDRESS_BLOCKED'
            )
              throw new McpError('MCP_SOURCE_DENIED');
            throw mcpNetworkError(error);
          },
        )
      : await lookup(url.hostname, { all: true, verbatim: true });
    if (
      !addresses.length ||
      addresses.some((entry) => !isPublicWebAddress(entry.address))
    )
      throw new McpError('MCP_SOURCE_DENIED');
    const address = {
      address: addresses[0]!.address,
      family: isIP(addresses[0]!.address),
    };
    const body =
      input.oauthNetwork && init?.body instanceof URLSearchParams
        ? init.body.toString()
        : init?.body;
    if (
      body !== undefined &&
      body !== null &&
      (typeof body !== 'string' || Buffer.byteLength(body) > 262_144)
    )
      throw new McpError('MCP_LIMIT');
    const headers = new Headers(init?.headers);
    if (!input.oauthNetwork) {
      if (input.bearerToken)
        headers.set('authorization', `Bearer ${input.bearerToken}`);
      else headers.delete('authorization');
    }
    headers.set('accept-encoding', 'identity');
    headers.delete('host');
    headers.delete('cookie');
    headers.delete('proxy-authorization');
    const signal = AbortSignal.any([
      input.signal,
      ...(init?.signal ? [init.signal] : []),
    ]);
    signal.throwIfAborted();
    input.beforeConnect?.();
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(
        url,
        {
          method: init?.method ?? 'GET',
          headers: Object.fromEntries(headers),
          signal,
          family: address.family,
          lookup: createPinnedLookup(address),
        },
        (response) => {
          const status = response.statusCode ?? 500;
          if (status >= 300 && status < 400) {
            response.destroy();
            reject(new McpError('MCP_SOURCE_DENIED'));
            return;
          }
          if (
            response.headers['content-encoding'] &&
            response.headers['content-encoding'] !== 'identity'
          ) {
            response.destroy();
            reject(new McpError('MCP_LIMIT'));
            return;
          }
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers))
            if (value !== undefined)
              responseHeaders.set(
                name,
                Array.isArray(value) ? value.join(', ') : value,
              );
          if ([204, 205, 304].includes(status)) {
            response.resume();
            resolve(new Response(null, { status, headers: responseHeaders }));
            return;
          }
          let bytes = 0;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              response.on('data', (chunk: Buffer) => {
                bytes += chunk.byteLength;
                if (bytes > (input.responseMaxBytes ?? 1_048_576)) {
                  response.destroy(new McpError('MCP_LIMIT'));
                  return;
                }
                controller.enqueue(new Uint8Array(chunk));
              });
              response.on('end', () => controller.close());
              response.on('error', (error) =>
                controller.error(mcpNetworkError(error)),
              );
            },
            cancel() {
              response.destroy();
              request.destroy();
            },
          });
          resolve(new Response(stream, { status, headers: responseHeaders }));
        },
      );
      request.setTimeout(30_000, () =>
        request.destroy(mcpNetworkError({ code: 'ETIMEDOUT' })),
      );
      request.on('error', (error) =>
        reject(error instanceof McpError ? error : mcpNetworkError(error)),
      );
      request.end(body ?? undefined);
    });
  };
}
