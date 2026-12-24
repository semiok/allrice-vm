import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  finishDEntryA2Write,
  getDatabase,
  lockDEntryA2AttachmentOperation,
  recordDEntryA2Write,
} from '@allrice/database';
import {
  acknowledgeDeliveredMcpOperation,
  claimMcpRuntimeOperation,
  mcpServiceProblem,
  readMcpRuntimeReceipt,
  withMcpServiceTransaction,
  type McpRuntimePrincipal,
  settleMcpRuntimeOperation,
} from '@allrice/database/mcp-services';
import type { McpServiceAppKey } from '@allrice/contracts/mcp-services';
import { EgressError } from '@allrice/egress-gateway';
import type { AccountHostCapabilityHandler } from '../../native-web/account-host/reverse-envelope.js';
import {
  accountMcpApps,
  accountMcpCallKey,
  accountMcpHistoryLimit,
  accountMcpOperationId,
  accountMcpPinKey,
  accountMcpResultKey,
  accountMcpScopeHeader,
  accountMcpWire,
  decodeMcpHeader,
  mcpArgumentsDigest,
  type AccountMcpCall,
  type AccountMcpRpc,
  type AccountMcpReverseCommand,
} from '../../native-web/account-capabilities/mcp/wire.js';
import { mcpServicesConfiguration } from '../oauth/callback.js';
import { createFeishuOAuth } from '../oauth/feishu.js';
import { refreshFeishuCredentials } from '../oauth/refresh.js';
import { hostedTools } from '../providers/composio-tools.js';
import { feishuTools } from '../providers/feishu-tools.js';
import {
  executeFeishuTool,
  executeHostedTool,
  managedFeishuDownload,
  McpProviderNotAccepted,
  providerModelText,
  type McpProviderResult,
} from '../providers/execute.js';
import { createMcpRuntimeAdmission } from './admission.js';

const wire = accountMcpWire(z);
const toolCall = z.looseObject({
  name: z.string().max(256),
  arguments: z.unknown().optional(),
});
const historyRequest = z.object({
  history: z.array(wire.pin).max(accountMcpHistoryLimit).optional(),
});
const controlledTools = { ...hostedTools, feishu: feishuTools };
const catalog = Object.fromEntries(
  Object.entries(controlledTools).map(([app, tools]) => [
    app,
    tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: z.toJSONSchema(tool.inputSchema, {
        io: 'input',
        target: 'draft-07',
      }),
      annotations: {
        readOnlyHint: tool.access === 'read',
        destructiveHint: false,
      },
    })),
  ]),
);
const headers = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
};

export function decodeAccountMcpRequest(
  request: IncomingMessage,
  json: unknown,
): AccountMcpReverseCommand {
  if (
    request.headers['mcp-session-id'] !== undefined ||
    request.headers.origin !== undefined
  )
    throw new EgressError('DENIED');
  try {
    const { id, hostGeneration, mount } = wire.scope.parse(
      decodeMcpHeader(request.headers[accountMcpScopeHeader]),
    );
    const rpc = wire.rpc.parse(json);
    const sealed = rpc.params?._meta;
    const call = [
      'tools/call',
      'allrice/ack',
      'allrice/authorize-attachment',
      'allrice/recover',
    ].includes(rpc.method)
      ? z.object({ [accountMcpCallKey]: wire.call }).parse(sealed)[
          accountMcpCallKey
        ]
      : undefined;
    return {
      command: 'mcp-runtime' as const,
      generation: hostGeneration,
      args: { id, mount, rpc, call },
    };
  } catch {
    throw new EgressError('DENIED');
  }
}

function responseResult(
  response: ServerResponse,
  signal: AbortSignal,
  payload: string,
) {
  signal.throwIfAborted();
  response.writeHead(200, headers).end(payload);
}

function responseError(
  response: ServerResponse,
  rpc: AccountMcpRpc,
  code: number,
  message: string,
  preDispatch?: true,
) {
  response.writeHead(200, headers).end(
    JSON.stringify({
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      error: {
        code,
        message,
        ...(preDispatch && { data: { notDispatched: true as const } }),
      },
    }),
  );
}

function textResult(text: string, options?: { error?: true; meta?: object }) {
  return {
    ...(options?.error && { isError: true }),
    content: [{ type: 'text' as const, text }],
    ...(options?.meta && { _meta: { [accountMcpResultKey]: options.meta } }),
  };
}

function pendingReceipt(id: string, appKey: McpServiceAppKey) {
  return textResult(
    `应用写入或外发结果待核对。请先到应用中核对，再查看原回执 /api/v1/me/mcp-services/${appKey}/receipts/${id}。`,
    { error: true, meta: { unknown: id } },
  );
}

const grantChange = z.object({
  organizationId: z.uuid(),
  workspaceId: z.uuid().optional(),
  personId: z.uuid().optional(),
  employeeInstanceId: z.uuid().optional(),
  appKey: wire.appKey,
});

function observeGrantChanges(
  db: () => ReturnType<typeof getDatabase>,
  lifetime: AbortSignal,
) {
  type Observation = {
    scope: McpRuntimePrincipal;
    apps: AccountMcpCall['sources'];
    stop: AbortController;
  };
  const pending = new Set<Observation>();
  let listening: Promise<unknown> | undefined;
  let observed = false;
  const revoke = (item: Observation) =>
    item.stop.abort(new EgressError('DENIED'));
  lifetime.addEventListener(
    'abort',
    () => {
      for (const item of pending) revoke(item);
    },
    { once: true },
  );

  async function subscribe(item: Observation) {
    listening ??= db()
      .listen(
        'allrice_mcp_runtime_grant',
        (payload) => {
          let value: unknown;
          try {
            value = JSON.parse(payload);
          } catch {
            return;
          }
          const change = grantChange.safeParse(value).data;
          if (!change) return;
          for (const record of pending) {
            const { scope, apps } = record;
            if (
              scope.organizationId === change.organizationId &&
              (!change.workspaceId ||
                scope.workspaceId === change.workspaceId) &&
              (!change.personId || scope.personId === change.personId) &&
              apps.some(
                (grant) =>
                  grant.appKey === change.appKey &&
                  (!change.employeeInstanceId ||
                    grant.employeeInstanceId === change.employeeInstanceId),
              )
            )
              revoke(record);
          }
        },
        () => {
          if (observed) for (const record of pending) revoke(record);
          observed = true;
        },
      )
      .then(async (listener) => {
        const close = () => {
          void listener.unlisten().catch(() => {});
        };
        if (lifetime.aborted) close();
        else lifetime.addEventListener('abort', close, { once: true });
      })
      .catch((error: unknown) => {
        listening = undefined;
        throw error;
      });
    pending.add(item);
    try {
      await listening;
      lifetime.throwIfAborted();
      return {
        signal: item.stop.signal,
        [Symbol.dispose]() {
          pending.delete(item);
        },
      };
    } catch (error) {
      pending.delete(item);
      throw error;
    }
  }
  return subscribe;
}

export function createAccountMcpGateway(options: {
  lifetime: AbortSignal;
  db?: ReturnType<typeof getDatabase>;
  configuration?: ReturnType<typeof mcpServicesConfiguration>;
  fetchProvider?: typeof fetch;
  fetchDownload?: typeof fetch;
}) {
  const db = () => options.db ?? getDatabase();
  const config = options.configuration ?? mcpServicesConfiguration();
  const fetchProvider = options.fetchProvider ?? fetch;
  const feishuOAuth = createFeishuOAuth(fetchProvider);
  const watchGrant = observeGrantChanges(db, options.lifetime);

  const dispatch: AccountHostCapabilityHandler = async (
    request,
    response,
    active,
  ) => {
    if (request.body.command !== 'mcp-runtime') throw new EgressError('DENIED');
    const { rpc, call, mount } = request.body.args;
    const signal = AbortSignal.any([
      active,
      request.entry.stop.signal,
      options.lifetime,
    ]);
    if (rpc.id === undefined) {
      if (
        rpc.method === 'notifications/initialized' ||
        rpc.method === 'notifications/cancelled'
      ) {
        response.writeHead(202, { 'cache-control': 'no-store' }).end();
      } else response.writeHead(400).end();
      return;
    }
    const encode = (result: object) =>
      JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result });
    const send = (result: object) =>
      responseResult(response, signal, encode(result));
    const admission = createMcpRuntimeAdmission(db(), config);
    let registration: string | undefined;
    let mayHaveDispatched = false;
    try {
      switch (rpc.method) {
        case 'server/discover':
          return responseError(response, rpc, -32601, 'Method not found');
        case 'initialize': {
          const advertised = rpc.params?.protocolVersion;
          const supported = [
            '2024-11-05',
            '2025-03-26',
            '2025-06-18',
            '2025-11-25',
          ];
          return send({
            protocolVersion:
              typeof advertised === 'string' && supported.includes(advertised)
                ? advertised
                : '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'allrice-managed-mcp', version: '1' },
          });
        }
        case 'ping':
          return send({});
        case 'allrice/catalog': {
          if (mount || call) throw new EgressError('DENIED');
          const grant = await admission.catalog(
            request,
            accountMcpApps,
            signal,
            historyRequest.parse(rpc.params ?? {}).history,
          );
          return send({
            ...grant,
            services: grant.services.map((service) => ({
              ...service,
              writes: controlledTools[service.appKey]
                .filter(({ access }) => access === 'write')
                .map(({ name }) => name),
            })),
          });
        }
        case 'tools/list': {
          if (!mount) throw new EgressError('DENIED');
          const { services } = await admission.catalog(
            request,
            [mount.appKey],
            signal,
          );
          const grant = services.find(
            ({ generation }) => generation === mount.generation,
          );
          return send({
            tools: grant
              ? catalog[mount.appKey]?.filter(
                  ({ name }) => !grant.tools || grant.tools.includes(name),
                )
              : [],
          });
        }
        case 'tools/call':
        case 'allrice/ack':
        case 'allrice/authorize-attachment':
        case 'allrice/recover':
          break;
        default:
          return responseError(response, rpc, -32601, 'Method not found');
      }

      if (!mount || !call) throw new EgressError('DENIED');
      const { name, arguments: args = {} } = toolCall.parse(rpc.params);
      const appKey = mount.appKey;
      if (
        call.name !== `mcp__${appKey}__${name}` ||
        call.nativeSessionId !== request.id ||
        (rpc.method === 'tools/call' &&
          call.argumentsDigest !== mcpArgumentsDigest(args))
      )
        throw new EgressError('DENIED');
      const tool = controlledTools[appKey].find((tool) => tool.name === name);
      const authorizedCall = { request, pin: mount, proof: call, signal };
      const id = accountMcpOperationId(call);
      if (rpc.method === 'allrice/recover') {
        if (tool?.access !== 'write') throw new EgressError('DENIED');
        const receipt = await admission.withCall(
          authorizedCall,
          (_scope, context, _current, tx) =>
            readMcpRuntimeReceipt(context, appKey, id, tx),
        );
        return send({ receipt: receipt && { outcome: receipt.outcome } });
      }
      if (rpc.method === 'allrice/ack') {
        if (tool?.access !== 'write') throw new EgressError('DENIED');
        await admission.withCall(
          { ...authorizedCall, lock: true },
          (scope, _context, _current, tx) =>
            acknowledgeDeliveredMcpOperation(
              tx,
              { ...scope, appKey },
              id,
              scope.employeeInstanceId,
              request.id,
              call.taskId,
            ),
        );
        return send({});
      }
      if (rpc.method === 'allrice/authorize-attachment') {
        if (appKey !== 'feishu' || !name.startsWith('download_'))
          throw new EgressError('DENIED');
        await admission.withCall(
          { ...authorizedCall, lock: true, write: true },
          async (_scope, _context, current, tx) => {
            if (!('tools' in current) || !current.tools.includes(name))
              throw new EgressError('DENIED');
            await lockDEntryA2AttachmentOperation(tx, id);
            await recordDEntryA2Write(
              tx,
              request.entry.host,
              request.job.jobId,
              request.origin!.binding,
              id,
            );
          },
        );
        return send({});
      }
      const prepared = await admission.withCall(
        authorizedCall,
        (scope, context, authority) => ({
          scope,
          context,
          authority,
          input:
            !('tools' in authority) || authority.tools.includes(name)
              ? tool?.prepare(args)
              : undefined,
        }),
      );
      const { input } = prepared;
      if (!tool || !input)
        return responseError(response, rpc, -32602, 'Tool unavailable', true);
      const publish = (result: object, providerResult = false) => {
        const payload = encode(result);
        return admission.withCall(
          { ...authorizedCall, lock: true },
          (_scope, _context, live) => {
            if (providerResult && 'tools' in live && !live.tools.includes(name))
              throw new EgressError('DENIED');
            return responseResult(response, signal, payload);
          },
        );
      };
      if ('invalidFields' in input) {
        return await publish(
          textResult(
            `参数校验失败。请按工具参数定义修正 ${input.invalidFields.join('、')} 后重试。尚未调用应用。`,
            { error: true, meta: { notDispatched: true } },
          ),
        );
      }

      const writing = tool.access === 'write';
      const start = prepared.authority;
      using watch = await watchGrant({
        scope: prepared.scope,
        apps: [start.pin, ...call.sources],
        stop: new AbortController(),
      });
      const providerSignal = AbortSignal.any([
        signal,
        watch.signal,
        AbortSignal.timeout(writing ? 30_000 : 15_000),
      ]);
      const credentials =
        'feishu' in input && 'app' in start && start.app
          ? await refreshFeishuCredentials(
              prepared.context,
              start.app,
              feishuOAuth,
              providerSignal,
              options.lifetime,
              db(),
              start.connection,
            )
          : undefined;
      const secrets = [
        credentials?.accessToken ?? '',
        credentials?.refreshToken ?? '',
        'app' in start ? start.app.secret : '',
        'hosted' in start ? start.hosted.apiKey : '',
        'hosted' in start ? start.hosted.entitySecret : '',
      ].filter(Boolean);
      const assertUnchanged = (current: typeof start) => {
        if (
          current.connection.composio_connected_account_id !==
            start.connection.composio_connected_account_id ||
          current.connection.credential_revision !==
            (credentials?.credentialRevision ??
              start.connection.credential_revision) ||
          accountMcpPinKey(current.pin) !== accountMcpPinKey(start.pin) ||
          ('tools' in current && !current.tools.includes(name))
        )
          throw new EgressError('DENIED');
      };
      const dispatch = await admission.withCall(
        {
          ...authorizedCall,
          signal: providerSignal,
          lock: true,
          write: writing,
        },
        async (scope, _context, current, tx) => {
          assertUnchanged(current);
          if (!writing) return;
          const receipt = await claimMcpRuntimeOperation(
            tx,
            { ...scope, appKey },
            {
              id,
              employeeInstanceId: scope.employeeInstanceId,
              nativeSessionId: request.id,
              taskId: call.taskId,
              tool: call.name,
              generation: current.pin.generation,
              argumentsDigest: call.argumentsDigest,
            },
          );
          if (receipt.claimed) {
            await lockDEntryA2AttachmentOperation(tx, id);
            await recordDEntryA2Write(
              tx,
              request.entry.host,
              request.job.jobId,
              request.origin!.binding,
              id,
            );
            registration = id;
          }
          return receipt;
        },
      );
      if (dispatch?.claimed === false) {
        // A settled receipt is the answer to a duplicate, never another send.
        return await publish(
          dispatch.receipt.outcome === 'unknown'
            ? pendingReceipt(dispatch.receipt.id, appKey)
            : textResult(
                `原操作已处理，回执 ${dispatch.receipt.id}，状态 ${dispatch.receipt.outcome}。如未收到结果，请核对原回执。`,
                {
                  ...(dispatch.receipt.outcome === 'succeeded'
                    ? dispatch.receipt.id === id
                      ? { meta: { acknowledgement: id } }
                      : { error: true, meta: { unknown: dispatch.receipt.id } }
                    : { meta: { notDispatched: true } }),
                },
              ),
        );
      }

      const ledger = { ...prepared.scope, appKey };
      const sendProvider: typeof fetch = (url, init) => {
        providerSignal.throwIfAborted();
        mayHaveDispatched = true;
        return fetchProvider(url, init);
      };
      let upstream: McpProviderResult;
      try {
        providerSignal.throwIfAborted();
        if ('feishu' in input && credentials) {
          upstream = await executeFeishuTool({
            fetchProvider: sendProvider,
            fetchDownload: options.fetchDownload ?? managedFeishuDownload,
            tool: input,
            operationId: id,
            token: credentials.accessToken,
            sensitive: secrets,
            signal: providerSignal,
            beforeFollowup: () =>
              admission.withCall(
                { ...authorizedCall, signal: providerSignal, lock: true },
                (_scope, _context, authority) => assertUnchanged(authority),
              ),
          });
        } else if ('hosted' in input && 'hosted' in start && start.hosted) {
          upstream = await executeHostedTool({
            fetchProvider: sendProvider,
            tool: input.hosted,
            config: start.hosted,
            scope: prepared.scope,
            accountId: start.accountId,
            signal: providerSignal,
          });
        } else throw new EgressError('DENIED');
        if (writing) {
          const reference =
            upstream.kind === 'data' &&
            upstream.reference &&
            !secrets.some(
              (secret) =>
                upstream.kind === 'data' &&
                upstream.reference?.includes(secret),
            )
              ? upstream.reference
              : null;
          await settleMcpRuntimeOperation(
            db(),
            ledger,
            id,
            'succeeded',
            reference,
          );
        }
      } catch (error) {
        const refused =
          !mayHaveDispatched || error instanceof McpProviderNotAccepted;
        if (writing && refused)
          await settleMcpRuntimeOperation(db(), ledger, id, 'rejected', null);
        return await publish(
          writing && !refused
            ? pendingReceipt(id, appKey)
            : textResult(
                refused
                  ? '应用拒绝了请求。请核对连接权限和目标资源。'
                  : '暂时无法读取应用结果。',
                {
                  error: true,
                  ...(refused && { meta: { notDispatched: true } }),
                },
              ),
        );
      }

      // Publication holds only current short PG locks, after supplier I/O and
      // receipt settlement. The response contains no provider credential.
      const source = {
        ...start.pin,
        ...(appKey === 'feishu' && { feishuTool: name }),
      };
      return await publish(
        upstream.kind === 'download'
          ? textResult('飞书附件已读取。', {
              meta: { pin: source, download: upstream.file },
            })
          : textResult(
              providerModelText(
                writing
                  ? { receiptId: id, result: upstream.value }
                  : upstream.value,
                secrets,
              ),
              {
                meta: {
                  pin: source,
                  ...(writing && { acknowledgement: id }),
                },
              },
            ),
        true,
      );
    } catch (error) {
      if (signal.aborted || response.headersSent || response.destroyed)
        throw error;
      const { code, status } = mcpServiceProblem(error);
      // Do not reflect RPC input, provider responses, token or PG diagnostics.
      if (status >= 500 && code !== 'MCP_PROVIDER_UNAVAILABLE')
        console.warn('[mcp-services] runtime request failed', { code });
      const denied =
        error instanceof EgressError || status === 403 || status === 401;
      return responseError(
        response,
        rpc,
        denied ? -32001 : -32002,
        denied
          ? '当前员工或连接无权使用该应用。'
          : '应用暂不可用。请核对连接后再试。',
        mayHaveDispatched || registration ? undefined : true,
      );
    } finally {
      if (registration) {
        const id = registration;
        await withMcpServiceTransaction(db(), (tx) =>
          finishDEntryA2Write(
            tx,
            request.entry.host,
            request.job.jobId,
            request.id,
            id,
            'possibly-committed',
          ),
        );
      }
    }
  };
  return dispatch;
}
