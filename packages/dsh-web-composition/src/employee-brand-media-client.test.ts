import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { brandMediaRelease } from '@allrice/contracts';
import { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import { EmployeePluginUnavailableError } from './employee-plugin-carrier-authority';

function setup() {
  const fetcher = vi.fn<typeof fetch>();
  const active = new AbortController();
  const scope = {
    organizationId: randomUUID(),
    workspaceId: randomUUID(),
    personId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
  };
  const grant = {
    release: brandMediaRelease,
    revision: 4,
    employee: { revision: 2, versionId: randomUUID() },
  };
  const client = createEmployeeBrandMediaClient(
    { scope, grant, signal: active.signal },
    fetcher,
  );
  return { client, scope, grant, fetcher, active };
}

it('selects only the carrier employee and thread and preserves the request id on retry', async () => {
  const { client, fetcher, scope, grant, active } = setup();
  fetcher.mockImplementationOnce(async () =>
    Response.json({ view: 'topics', items: [], nextCursor: null }),
  );
  await client.read({ view: 'topics' });
  const [path, init] = fetcher.mock.calls[0]!;
  const url = new URL(String(path), 'https://allrice.test');
  expect(url.pathname).toBe(
    `/api/v1/d-entry/panels/${scope.employeeInstanceId}/brand-media/workspace`,
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    view: 'topics',
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  });
  expect(init).toMatchObject({
    signal: active.signal,
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      'x-allrice-expected-viewer-id': scope.personId,
      'x-allrice-organization-id': scope.organizationId,
      'x-allrice-module-binding-revision': '4',
      'x-allrice-employee-revision': '2',
      'x-allrice-employee-version-id': grant.employee.versionId,
    },
  });

  const input = {
    operation: 'topic.delete' as const,
    topicId: randomUUID(),
    expectedRevision: 1,
    requestId: randomUUID(),
  };
  fetcher.mockImplementation(async () =>
    Response.json({
      result: { kind: 'deleted', id: input.topicId },
      replayed: true,
    }),
  );
  expect((await client.command(input)).replayed).toBe(true);
  expect((await client.command(input)).replayed).toBe(true);
  for (const [, request] of fetcher.mock.calls.slice(1)) {
    expect(request).toMatchObject({
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
});

it('uses the authorized AllRice download route and rejects paths before fetching', async () => {
  const { client, fetcher, scope } = setup();
  fetcher.mockResolvedValueOnce(new Response('私有资料'));
  const objectId = randomUUID();
  expect(await (await client.downloadFile(objectId)).text()).toBe('私有资料');
  expect(fetcher.mock.calls[0]![0]).toBe(
    `/api/v1/workbench/files/${objectId}/download?workspaceId=${scope.workspaceId}`,
  );
  await expect(client.previewFile('/guest/private.txt')).rejects.toThrow();
  expect(fetcher).toHaveBeenCalledOnce();
});

it('keeps record conflicts actionable while a rejected grant invalidates the caller', async () => {
  const { client, fetcher } = setup();
  const conflict = (code: 'CONFLICT' | 'VERSION_CONFLICT') =>
    Response.json(
      {
        error: {
          code,
          message: '记录已变化',
          requestId: randomUUID(),
          retryable: false,
        },
      },
      { status: 409 },
    );
  fetcher
    .mockResolvedValueOnce(conflict('CONFLICT'))
    .mockResolvedValueOnce(conflict('VERSION_CONFLICT'));
  await expect(client.read({ view: 'topics' })).rejects.toThrow('记录已变化');
  await expect(client.read({ view: 'topics' })).rejects.toBeInstanceOf(
    EmployeePluginUnavailableError,
  );
});

it('treats a successful selection without text capability as withdrawn', async () => {
  const { client, fetcher, scope } = setup();
  const pin = {
    origin: 'reference' as const,
    sourceId: randomUUID(),
    revisionId: randomUUID(),
  };
  const checksum = 'sha256:' + 'a'.repeat(64);
  const response = (text: boolean) =>
    Response.json({
      viewerId: scope.personId,
      workspaceId: scope.workspaceId,
      selection: {
        sourceId: pin.sourceId,
        revisionId: pin.revisionId,
        revision: 1,
        ownership: { scope: 'company', organizationId: scope.organizationId },
        fileName: '活动指南.txt',
        purpose: '',
        checksum,
        digest: checksum,
      },
      readCapabilities: { text, image: false, archive: false },
    });
  fetcher
    .mockResolvedValueOnce(response(false))
    .mockResolvedValueOnce(response(true));
  await expect(client.referenceName(pin)).rejects.toMatchObject({
    referenceRevisionIds: [pin.revisionId],
  });
  await expect(client.referenceName(pin)).resolves.toBe('活动指南.txt · v1');
});

it('requires a named ready event before exposing the current grant', async () => {
  const { client, fetcher } = setup();
  fetcher.mockResolvedValue(
    new Response('data: {}\n\nevent: unrelated\ndata: {}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }),
  );
  const ready = vi.fn();
  const revoked = vi.fn();
  await client.observe(ready, revoked);
  expect(ready).not.toHaveBeenCalled();
  expect(revoked).toHaveBeenCalledOnce();
});

it.each(['server', 'carrier'] as const)(
  'settles a split ready event and cleans up on %s close',
  async (by) => {
    const { client, fetcher, active } = setup();
    let server!: ReadableStreamDefaultController<Uint8Array>;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        server = controller;
      },
      cancel,
    });
    fetcher.mockResolvedValue(
      new Response(stream, {
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
    );
    const revoked = vi.fn();
    let ready!: () => void;
    const subscribed = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const observed = client.observe(ready, revoked);
    const encoder = new TextEncoder();
    server.enqueue(encoder.encode('event: ready\ndata: {'));
    server.enqueue(encoder.encode('}\n\n'));
    await subscribed;
    if (by === 'server') server.close();
    else active.abort();
    await observed;
    expect(revoked).toHaveBeenCalledTimes(by === 'server' ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(by === 'carrier' ? 1 : 0);
  },
);

it('posts explicit article export to /workspace/export and parses replay receipts', async () => {
  const { client, fetcher, scope, grant, active } = setup();
  const input = {
    articleId: randomUUID(),
    expectedRevision: 3,
    requestId: randomUUID(),
  };
  const payload = {
    articleId: input.articleId,
    articleRevision: 3,
    sessionId: scope.threadId,
    deliverable: {
      objectId: randomUUID(),
      versionId: randomUUID(),
      seriesId: randomUUID(),
      fileName: '品牌故事.md',
      format: 'markdown',
      mediaType: 'text/markdown',
      sizeBytes: 256,
      checksum: 'sha256:' + 'a'.repeat(64),
      role: 'article',
    },
    images: [],
    replayed: true,
  };
  fetcher.mockResolvedValueOnce(Response.json(payload));
  expect(await client.exportDeliverable(input)).toEqual(payload);
  const [path, init] = fetcher.mock.calls[0]!;
  const url = new URL(String(path), 'https://allrice.test');
  expect(url.pathname).toBe(
    `/api/v1/d-entry/panels/${scope.employeeInstanceId}/brand-media/workspace/export`,
  );
  expect(Object.fromEntries(url.searchParams)).toEqual({
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
  });
  expect(init).toMatchObject({
    method: 'POST',
    signal: active.signal,
    body: JSON.stringify(input),
    headers: {
      'content-type': 'application/json',
      'x-allrice-expected-viewer-id': scope.personId,
      'x-allrice-module-binding-revision': String(grant.revision),
    },
  });

  // Preserves status, code, retryable, and structured BrandMedia reason header
  fetcher.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'CONFLICT',
          message: '当前记录正在处理中，本次操作未生效，请稍后重试。',
          requestId: randomUUID(),
          retryable: true,
        },
      },
      { status: 409 },
    ),
  );
  await expect(client.exportDeliverable(input)).rejects.toMatchObject({
    status: 409,
    code: 'CONFLICT',
    retryable: true,
    reason: undefined,
    message: '当前记录正在处理中，本次操作未生效，请稍后重试。',
  });
  fetcher.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: 'CONFLICT',
          message: '这个请求标识已用于另一项操作，请核对原结果。',
          requestId: randomUUID(),
          retryable: false,
        },
      },
      {
        status: 409,
        headers: { 'x-allrice-brand-media-reason': 'request_conflict' },
      },
    ),
  );
  await expect(client.exportDeliverable(input)).rejects.toMatchObject({
    status: 409,
    code: 'CONFLICT',
    retryable: false,
    reason: 'request_conflict',
  });
});
