import { expect, it, vi } from 'vitest';
import { feishuTools } from './feishu-tools.js';
import { feishuAllowsTool } from './feishu-scopes.js';
import {
  executeFeishuTool,
  executeHostedTool,
  McpProviderNotAccepted,
  providerModelText,
} from './execute.js';

function hostedResult(response: Response) {
  return executeHostedTool({
    fetchProvider: async () => response,
    tool: { slug: 'GMAIL_SEND_EMAIL', version: 'fixture', arguments: {} },
    config: {
      apiKey: 'fixture-key',
      entitySecret: 'fixture-secret',
      authConfigId: 'fixture',
    },
    accountId: 'ca_fixture',
    scope: {
      organizationId: 'org',
      workspaceId: 'work',
      personId: 'person',
      loginSessionId: 'login',
    },
    signal: new AbortController().signal,
  });
}

it.each([
  [200, { successful: false, error: 'Validation failed', log_id: null }],
  [
    400,
    {
      error: {
        message: 'Validation failed',
        code: 999999,
        slug: 'unknown',
        status: 400,
      },
    },
  ],
  [
    404,
    {
      error: {
        message: 'Execution lookup failed',
        code: 1803,
        slug: 'ConnectedAccountError',
        status: 404,
      },
    },
  ],
  [
    400,
    { successful: false, error: { code: 1000, slug: 'invalid', status: 400 } },
  ],
  [400, { error: { code: 1800, slug: 'invalid', status: 404 } }],
  [422, { error: 'Validation failed' }],
  [429, { error: { code: 7800, slug: 'limit', status: 429 } }],
  [502, { error: { code: 1000, slug: 'upstream', status: 502 } }],
] as const)(
  'keeps ambiguous Composio HTTP %s outcomes out of the rejection class',
  async (status, body) => {
    const call = hostedResult(Response.json(body, { status }));
    await expect(call).rejects.toThrow('MCP_PROVIDER_UNAVAILABLE');
    await expect(call).rejects.not.toBeInstanceOf(McpProviderNotAccepted);
  },
);

it.each(['', ' \t ', null])(
  'accepts a successful Composio execution with an empty error value %j',
  async (error) => {
    await expect(
      hostedResult(
        Response.json({ successful: true, error, data: { sent: true } }),
      ),
    ).resolves.toMatchObject({ kind: 'data', value: { sent: true } });
  },
);

it.each([
  [400, 3702, 'parameters'],
  [404, 1800, 'resource'],
] as const)(
  'recognizes structured HTTP %s pre-dispatch rejection without a slug',
  async (status, code, reason) => {
    const result = hostedResult(
      Response.json(
        { error: { code, status, errors: [{ field: 'target' }] } },
        { status },
      ),
    );
    await expect(result).rejects.toBeInstanceOf(McpProviderNotAccepted);
    await expect(result).rejects.toMatchObject({ reason });
  },
);

it.each([400, 404])(
  'normalizes a non-JSON Composio HTTP %s response',
  async (status) => {
    await expect(
      hostedResult(
        new Response('<html>Upstream unavailable</html>', { status }),
      ),
    ).rejects.toMatchObject({ code: 'MCP_PROVIDER_UNAVAILABLE' });
  },
);

it('resolves a knowledge-base file, rechecks authority and downloads only from the official fixed Feishu path', async () => {
  const tool = feishuTools.find(
    ({ name }) => name === 'download_wiki_attachment',
  )!;
  expect(feishuAllowsTool(tool.name, 'drive:drive:readonly')).toBe(false);
  expect(
    feishuAllowsTool(tool.name, 'drive:drive:readonly wiki:wiki:readonly'),
  ).toBe(true);
  const input = tool.prepare({
    node_token: 'node_fixture',
    filename: '附件资料.pdf',
  });
  if (!('feishu' in input)) throw Error('Expected Feishu attachment plan');
  const fetchProvider = vi.fn<typeof fetch>(async () =>
    Response.json({
      code: 0,
      data: { node: { obj_type: 'file', obj_token: 'file_fixture' } },
    }),
  );
  const fetchDownload = vi.fn<typeof fetch>(
    async () => new Response('%PDF-1.6\nfixture\n%%EOF\n'),
  );
  const beforeFollowup = vi.fn<() => Promise<void>>(async () => {});
  const signal = AbortSignal.timeout(2_000);
  const invocation = {
    fetchProvider,
    fetchDownload,
    beforeFollowup,
    tool: input,
    signal,
    token: 'fixture-user-access-token',
    operationId: 'fixture-operation-id',
  };
  const result = await executeFeishuTool(invocation);
  expect(fetchProvider).toHaveBeenCalledWith(
    'https://open.feishu.cn/open-apis/wiki/v2/spaces/get_node?token=node_fixture',
    expect.objectContaining({
      redirect: 'error',
      headers: { authorization: 'Bearer fixture-user-access-token' },
    }),
  );
  expect(fetchDownload).toHaveBeenCalledWith(
    'https://open.feishu.cn/open-apis/drive/v1/files/file_fixture/download',
    expect.objectContaining({ redirect: 'error' }),
  );
  expect(beforeFollowup.mock.invocationCallOrder[0]).toBeLessThan(
    fetchDownload.mock.invocationCallOrder[0]!,
  );
  expect(result).toMatchObject({
    kind: 'download',
    file: { filename: '附件资料.pdf' },
  });
  expect(JSON.stringify(result)).not.toContain(invocation.token);
  beforeFollowup.mockRejectedValueOnce(Error('revoked'));
  await expect(executeFeishuTool(invocation)).rejects.toThrow('revoked');
  expect(fetchDownload).toHaveBeenCalledOnce();
  expect(
    tool.prepare({
      node_token: 'https://127.0.0.1/demo',
      filename: 'x.pdf',
    }),
  ).toEqual({ invalidFields: ['node_token'] });
  expect(tool.prepare({ node_token: 'valid', filename: '../x.pdf' })).toEqual({
    invalidFields: ['filename'],
  });
  fetchDownload.mockResolvedValueOnce(
    new Response(`%PDF-1.6\n${invocation.token}\n%%EOF\n`),
  );
  await expect(executeFeishuTool(invocation)).rejects.toThrow(
    'MCP_PROVIDER_NOT_ACCEPTED',
  );
});

it('keeps a bounded, parseable provider result and removes credential fields and echoed secrets', () => {
  const secret = 'fixture-sensitive-token';
  const text = providerModelText(
    {
      results: Array.from({ length: 100 }, (_, index) => ({
        label: 'record ' + index,
        text: ('long text ' + secret + ' ').repeat(100),
      })),
      access_token: 'another-secret',
    },
    [secret],
  );
  expect(text.length).toBeLessThanOrEqual(20_000);
  expect(JSON.parse(text)).toMatchObject({ truncated: true });
  expect(text).not.toContain(secret);
  expect(text).not.toContain('another-secret');
});
