import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { RequestContext } from '@allrice/contracts';
import * as database from '@allrice/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DELETE, GET, PATCH, POST } from './route';
import { handleDEntryLoginHttp } from '../../../../../server/login-publication.mjs';

const ports = vi.hoisted(() => ({
  authenticate: vi.fn(),
  read: vi.fn(),
  readPromptReceipt: vi.fn(),
  readThreadPublicationSource: vi.fn(),
  bindPublication: vi.fn(),
  retireUnrecordedPrompt: vi.fn(),
  cancel: vi.fn(),
  editQueued: vi.fn(),
  skip: vi.fn(),
}));
vi.mock('../../../../../lib/identity/session', () => ({
  bindRequestContext: () => ports.authenticate,
  getRequestContext: ports.authenticate,
}));
vi.mock('@allrice/database', async (importOriginal) => ({
  ...(await importOriginal<typeof database>()),
  bindDEntryResourceHttpPublication: ports.bindPublication,
  createDEntryTaskQueue: () => ({
    read: ports.read,
    readPromptReceipt: ports.readPromptReceipt,
    readThreadPublicationSource: ports.readThreadPublicationSource,
    retireUnrecordedPrompt: ports.retireUnrecordedPrompt,
    cancel: ports.cancel,
    editQueued: ports.editQueued,
    skipUncertain: ports.skip,
  }),
}));

const context: RequestContext = {
  actor: { type: 'user', id: randomUUID() },
  sessionId: randomUUID(),
  requestId: randomUUID(),
  workspaceId: randomUUID(),
  organizationId: randomUUID(),
  authenticatedAt: '2026-11-30T00:00:00.000Z',
  memberships: [],
};
const employeeInstanceId = randomUUID();

function request(
  query = '',
  method = 'GET',
  overrides: Record<string, string> = {},
  body?: string,
) {
  return new Request(
    'https://staff.example/api/v1/me/native-task-queue' + query,
    {
      method,
      headers: {
        origin: 'https://staff.example',
        ...(body !== undefined && { 'content-type': 'application/json' }),
        'x-allrice-expected-viewer-id': context.actor.id,
        'x-allrice-expected-session-id': context.sessionId,
        'x-allrice-expected-organization-id': context.organizationId,
        'x-allrice-expected-workspace-id': context.workspaceId ?? '',
        ...overrides,
      },
      ...(body !== undefined && { body }),
    },
  );
}

describe('current account queue HTTP adapter', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    ports.authenticate.mockResolvedValue(context);
    ports.bindPublication.mockReturnValue(true);
    ports.readThreadPublicationSource.mockResolvedValue({
      workspaceId: context.workspaceId,
      employeeInstanceId,
    });
  });

  it('passes only the authenticated scope, cursor and thread to the read query', async () => {
    const thread = randomUUID();
    ports.read.mockResolvedValue({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
    });
    const response = await GET(
      request('?after=123&threadId=' + thread + '&personId=' + randomUUID()),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(ports.read).toHaveBeenCalledExactlyOnceWith(context, '123', thread);
    expect(await response.json()).toEqual({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
    });
  });

  it('rejects stale login scope, invalid cursor and cross-origin mutation without touching tasks', async () => {
    expect(
      (
        await GET(
          request('', 'GET', { 'x-allrice-expected-session-id': randomUUID() }),
        )
      ).status,
    ).toBe(409);
    expect((await GET(request('?after=9223372036854775808'))).status).toBe(400);
    expect(
      (
        await DELETE(
          request('?id=' + randomUUID(), 'DELETE', {
            origin: 'https://other.example',
          }),
        )
      ).status,
    ).toBe(403);
    ports.authenticate.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect(ports.read).not.toHaveBeenCalled();
    expect(ports.cancel).not.toHaveBeenCalled();
  });

  it('looks up an original prompt only under the current login and exact thread', async () => {
    const threadId = randomUUID();
    const requestId = 'original-prompt';
    const query = '?' + new URLSearchParams({ threadId, requestId });
    expect((await GET(request('?requestId=' + requestId))).status).toBe(400);
    expect((await GET(request(query + '&after=3'))).status).toBe(400);
    expect(
      (
        await GET(
          request(query, 'GET', {
            'x-allrice-expected-session-id': randomUUID(),
          }),
        )
      ).status,
    ).toBe(409);
    expect(ports.readPromptReceipt).not.toHaveBeenCalled();
    const receipt = { requestId, state: 'failed', nativeAccepted: true };
    ports.readPromptReceipt
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ ...receipt, textDigest: 'a'.repeat(64) });
    const reply = await GET(request(query));
    expect(reply.headers.get('cache-control')).toBe('private, no-store');
    expect(await reply.json()).toEqual({ receipt });
    expect(ports.readPromptReceipt).toHaveBeenCalledExactlyOnceWith(
      context,
      threadId,
      requestId,
      {},
    );
    expect(await (await GET(request(query))).json()).toEqual({ receipt: null });
    expect((await GET(request(query + '&includeTextDigest=1'))).status).toBe(
      400,
    );
    const proof = await GET(
      request(
        query + '&includeTextDigest=1&employeeInstanceId=' + employeeInstanceId,
      ),
    );
    expect(await proof.json()).toEqual({
      receipt: { ...receipt, textDigest: 'a'.repeat(64) },
    });
    expect(ports.readPromptReceipt).toHaveBeenLastCalledWith(
      context,
      threadId,
      requestId,
      {
        includeTextDigest: true,
      },
    );
    expect(ports.read).not.toHaveBeenCalled();
  });

  it.each([
    ['GET', 'digest'],
    ['GET', 'receipt'],
    ['GET', 'thread'],
    ['POST', 'retire-unrecorded'],
    ['POST', 'dismiss-unconfirmed'],
  ] as const)(
    'withholds scoped queue data after authorization changes at the HTTP sink (%s %s)',
    async (method, mode) => {
      const threadId = randomUUID();
      const requestId = 'original-prompt';
      const query =
        '?' +
        new URLSearchParams({
          threadId,
          ...(mode !== 'thread' && { requestId }),
          ...((mode === 'digest' || mode === 'dismiss-unconfirmed') && {
            employeeInstanceId,
            includeTextDigest: '1',
          }),
          ...(method === 'POST' && { action: mode }),
        });
      const digest = 'b'.repeat(64);
      const resource = {
        workspaceId: context.workspaceId,
        sources: [{ threadId, employeeInstanceId }],
      };
      let revoked = false;
      const publish = vi.fn(async (_signal, write) => {
        if (revoked) throw new database.DataAccessError('authorization_denied');
        write();
      });
      ports.bindPublication.mockImplementation(
        (_context, _resource, committedWrite) =>
          database.bindDEntryLoginHttpPublication({
            personId: context.actor.id,
            loginSessionId: context.sessionId!,
            publish,
            committedWrite,
          }),
      );
      ports.readPromptReceipt.mockImplementation(async () => {
        revoked = true;
        return {
          requestId,
          state: 'running',
          nativeAccepted: true,
          textDigest: digest,
        };
      });
      ports.read.mockImplementation(async () => {
        revoked = true;
        return { firstPrompt: { text: digest }, tasks: [], nextCursor: null };
      });
      const server = createServer((incoming, outgoing) => {
        void handleDEntryLoginHttp(incoming, outgoing, async () => {
          const api = method === 'GET' ? GET : POST;
          const reply = await api(request(query, method));
          outgoing.writeHead(reply.status, Object.fromEntries(reply.headers));
          outgoing.end(Buffer.from(await reply.arrayBuffer()));
        }).catch(() => outgoing.destroy());
      });
      server.listen(0, '127.0.0.1');
      try {
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const reply = await fetch(
          `http://127.0.0.1:${port}/api/v1/me/native-task-queue${query}`,
          { method },
        );
        expect(reply.status).toBe(403);
        expect(await reply.text()).not.toContain(digest);
        expect(publish).toHaveBeenCalledOnce();
        expect(ports.bindPublication).toHaveBeenCalledWith(
          context,
          resource,
          method === 'POST' ? true : undefined,
        );
        expect(ports.retireUnrecordedPrompt).toHaveBeenCalledTimes(
          method === 'POST' ? 1 : 0,
        );
        if (method === 'POST')
          expect(ports.retireUnrecordedPrompt).toHaveBeenCalledWith(
            context,
            threadId,
            requestId,
            { dismissClosedDispatch: mode === 'dismiss-unconfirmed' },
          );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );

  it('reports a lost cancel race without pretending the task was removed', async () => {
    const id = randomUUID();
    ports.cancel.mockResolvedValueOnce('already_started');
    const response = await DELETE(request('?id=' + id, 'DELETE'));
    expect(await response.json()).toEqual({ outcome: 'already_started' });
    expect(ports.cancel).toHaveBeenCalledExactlyOnceWith(context, id);
    ports.cancel.mockRejectedValueOnce(
      new database.DataAccessError('not_found'),
    );
    expect((await DELETE(request('?id=' + id, 'DELETE'))).status).toBe(404);
  });

  it('forwards the exact lead thread only for a valid team cancellation', async () => {
    const id = randomUUID();
    const teamThreadId = randomUUID();
    expect(
      (await DELETE(request('?id=' + id + '&teamThreadId=invalid', 'DELETE')))
        .status,
    ).toBe(400);
    expect(ports.cancel).not.toHaveBeenCalled();
    ports.cancel.mockResolvedValueOnce('already_started');
    const query = '?' + new URLSearchParams({ id, teamThreadId });
    const response = await DELETE(request(query, 'DELETE'));
    expect(await response.json()).toEqual({ outcome: 'already_started' });
    expect(ports.cancel).toHaveBeenCalledExactlyOnceWith(
      context,
      id,
      teamThreadId,
    );
  });

  it('requires the exact task and session for a same-origin skip', async () => {
    const id = randomUUID();
    const threadId = randomUUID();
    const query = '?' + new URLSearchParams({ id, threadId });
    expect((await POST(request('?id=' + id, 'POST'))).status).toBe(400);
    expect(
      (await POST(request(query, 'POST', { origin: 'https://other.example' })))
        .status,
    ).toBe(403);
    expect(
      (
        await POST(
          request(query, 'POST', {
            'x-allrice-expected-workspace-id': randomUUID(),
          }),
        )
      ).status,
    ).toBe(409);
    expect(ports.skip).not.toHaveBeenCalled();
    ports.skip.mockResolvedValue('requested');
    const response = await POST(request(query, 'POST'));
    expect(response.status).toBe(202);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(await response.json()).toEqual({ outcome: 'requested' });
    expect(ports.skip).toHaveBeenCalledExactlyOnceWith(context, id, threadId);
  });

  it('reads a specific skip outcome only on the first page of its Session', async () => {
    const skipTaskId = randomUUID();
    const threadId = randomUUID();
    const query = '?' + new URLSearchParams({ threadId, skipTaskId });
    expect((await GET(request('?skipTaskId=' + skipTaskId))).status).toBe(400);
    expect((await GET(request(query + '&after=3'))).status).toBe(400);
    expect(ports.read).not.toHaveBeenCalled();
    ports.read.mockResolvedValue({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
      skipOutcome: 'withdrawn',
    });
    const response = await GET(request(query));
    expect((await response.json()).skipOutcome).toBe('withdrawn');
    expect(ports.read).toHaveBeenCalledExactlyOnceWith(
      context,
      undefined,
      threadId,
      skipTaskId,
    );
  });

  it('edits a queued pure-text prompt via same-origin PATCH and rejects invalid inputs before PG', async () => {
    const id = randomUUID();
    const query = '?id=' + id;
    expect(
      (
        await PATCH(
          request(
            query,
            'PATCH',
            { origin: 'https://other.example' },
            JSON.stringify({ text: '已修改' }),
          ),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await PATCH(
          request(
            query,
            'PATCH',
            { 'x-allrice-expected-session-id': randomUUID() },
            JSON.stringify({ text: '已修改' }),
          ),
        )
      ).status,
    ).toBe(409);
    expect(
      (
        await PATCH(
          request(
            '?id=not-a-uuid',
            'PATCH',
            {},
            JSON.stringify({ text: '已修改' }),
          ),
        )
      ).status,
    ).toBe(400);
    for (const invalidBody of [
      '{',
      JSON.stringify({}),
      JSON.stringify({ text: '' }),
      JSON.stringify({ text: '   \n\t ' }),
      JSON.stringify({ text: 'hello\u0000world' }),
      '{"text":"hello\\ud800world"}',
      '{"text":"hello\\udc00world"}',
      JSON.stringify({ text: 'a'.repeat(512 * 1024 + 1) }),
      JSON.stringify({ text: '中'.repeat(174762) + 'abc' }),
      JSON.stringify({ text: 'ok', extra: true }),
    ]) {
      const rejected = await PATCH(request(query, 'PATCH', {}, invalidBody));
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: { code: 'invalid_text', field: 'text' },
      });
    }
    // Oversized streaming request without Content-Length must be cut off before buffering.
    let streamCancelled = false;
    let emitted = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (emitted === 0) {
          controller.enqueue(new TextEncoder().encode('{"text":"'));
          emitted += 1;
          return;
        }
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));
        emitted += 1;
      },
      cancel() {
        streamCancelled = true;
      },
    });
    const chunkedRequest = new Request(
      'https://app.example/api/v1/me/native-task-queue' + query,
      {
        method: 'PATCH',
        headers: {
          origin: 'https://app.example',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-allrice-expected-viewer-id': context.actor.id,
          'x-allrice-expected-session-id': context.sessionId,
          'x-allrice-expected-organization-id': context.organizationId,
          'x-allrice-expected-workspace-id': context.workspaceId ?? '',
        },
        body: oversizedStream,
        duplex: 'half',
      } as RequestInit,
    );
    const rejectedStream = await PATCH(chunkedRequest);
    expect(rejectedStream.status).toBe(400);
    expect(await rejectedStream.json()).toMatchObject({
      error: { code: 'invalid_text', field: 'text' },
    });
    expect(streamCancelled).toBe(true);
    // Invalid raw UTF-8 bytes must fail decoding instead of silently turning into U+FFFD.
    const invalidUtf8Request = new Request(
      'https://app.example/api/v1/me/native-task-queue' + query,
      {
        method: 'PATCH',
        headers: {
          origin: 'https://app.example',
          'sec-fetch-site': 'same-origin',
          'content-type': 'application/json',
          'x-allrice-expected-viewer-id': context.actor.id,
          'x-allrice-expected-session-id': context.sessionId,
          'x-allrice-expected-organization-id': context.organizationId,
          'x-allrice-expected-workspace-id': context.workspaceId ?? '',
        },
        body: new Uint8Array([
          0x7b, 0x22, 0x74, 0x65, 0x78, 0x74, 0x22, 0x3a, 0x22, 0xff, 0xfe,
          0x22, 0x7d,
        ]),
      },
    );
    const rejectedUtf8 = await PATCH(invalidUtf8Request);
    expect(rejectedUtf8.status).toBe(400);
    expect(await rejectedUtf8.json()).toMatchObject({
      error: { code: 'invalid_text', field: 'text' },
    });
    expect(ports.editQueued).not.toHaveBeenCalled();

    ports.editQueued.mockResolvedValueOnce('edited');
    const ok = await PATCH(
      request(query, 'PATCH', {}, JSON.stringify({ text: '修改后的内容' })),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('private, no-store');
    expect(await ok.json()).toEqual({ outcome: 'edited' });
    expect(ports.editQueued).toHaveBeenCalledExactlyOnceWith(
      context,
      id,
      '修改后的内容',
    );

    ports.editQueued.mockResolvedValueOnce('already_started');
    const started = await PATCH(
      request(query, 'PATCH', {}, JSON.stringify({ text: '再改一次' })),
    );
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({ outcome: 'already_started' });

    ports.editQueued.mockResolvedValueOnce('not_editable');
    const unsupported = await PATCH(
      request(query, 'PATCH', {}, JSON.stringify({ text: '再改一次' })),
    );
    expect(unsupported.status).toBe(200);
    expect(await unsupported.json()).toEqual({ outcome: 'not_editable' });

    ports.editQueued.mockRejectedValueOnce(
      new database.DataAccessError('not_found'),
    );
    expect(
      (
        await PATCH(
          request(query, 'PATCH', {}, JSON.stringify({ text: '再改一次' })),
        )
      ).status,
    ).toBe(404);

    ports.editQueued.mockRejectedValueOnce(
      new database.DataAccessError('authorization_denied'),
    );
    expect(
      (
        await PATCH(
          request(query, 'PATCH', {}, JSON.stringify({ text: '再改一次' })),
        )
      ).status,
    ).toBe(403);
  });

  it('retries transient PG 55P03 and 40P01 errors across queue operations', async () => {
    const id = randomUUID();
    const threadId = randomUUID();
    const lockTimeout = Object.assign(
      new Error('canceling statement due to lock timeout'),
      {
        code: '55P03',
      },
    );
    const deadlock = Object.assign(new Error('deadlock detected'), {
      code: '40P01',
    });

    ports.editQueued
      .mockRejectedValueOnce(lockTimeout)
      .mockResolvedValueOnce('edited');
    const editRes = await PATCH(
      request('?id=' + id, 'PATCH', {}, JSON.stringify({ text: '重试成功' })),
    );
    expect(editRes.status).toBe(200);
    expect(await editRes.json()).toEqual({ outcome: 'edited' });
    expect(ports.editQueued).toHaveBeenCalledTimes(2);

    ports.cancel
      .mockRejectedValueOnce(deadlock)
      .mockResolvedValueOnce('cancelled');
    const cancelRes = await DELETE(request('?id=' + id, 'DELETE'));
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toEqual({ outcome: 'cancelled' });
    expect(ports.cancel).toHaveBeenCalledTimes(2);

    ports.skip
      .mockRejectedValueOnce(lockTimeout)
      .mockResolvedValueOnce('requested');
    const skipRes = await POST(
      request('?' + new URLSearchParams({ id, threadId }), 'POST'),
    );
    expect(skipRes.status).toBe(202);
    expect(await skipRes.json()).toEqual({ outcome: 'requested' });
    expect(ports.skip).toHaveBeenCalledTimes(2);

    ports.read.mockRejectedValueOnce(lockTimeout).mockResolvedValueOnce({
      activeLimit: 4,
      tasks: [],
      nextCursor: null,
    });
    const readRes = await GET(request());
    expect(readRes.status).toBe(200);
    expect(ports.read).toHaveBeenCalledTimes(2);
  });

  it('maps exhausted PG concurrency errors to retryable HTTP 503 (never 409) without leaking DB details', async () => {
    const id = randomUUID();
    ports.editQueued.mockRejectedValue(
      Object.assign(
        new Error('ERROR: deadlock detected on allrice_d_entry_task_queue'),
        { code: '40P01', table_name: 'allrice_d_entry_task_queue' },
      ),
    );
    const busyRes = await PATCH(
      request('?id=' + id, 'PATCH', {}, JSON.stringify({ text: '并发修改' })),
    );
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('cache-control')).toBe('private, no-store');
    expect(busyRes.headers.get('retry-after')).toBe('1');
    const busyBody = await busyRes.json();
    expect(busyBody).toEqual({
      error: {
        code: 'queue_busy',
        message: '任务队列正在并发更新，请稍后重试。',
        retryable: true,
      },
    });
    expect(ports.editQueued).toHaveBeenCalledTimes(3);

    ports.cancel.mockRejectedValueOnce(
      Object.assign(
        new Error('duplicate key value violates unique constraint "secret_uq"'),
        { code: '23505', constraint_name: 'secret_uq' },
      ),
    );
    const conflictRes = await DELETE(request('?id=' + id, 'DELETE'));
    expect(conflictRes.status).toBe(503);
    expect(conflictRes.headers.get('retry-after')).toBe('1');
    const conflictBody = await conflictRes.json();
    expect(conflictBody).toEqual({
      error: {
        code: 'queue_conflict',
        message: '任务状态刚刚发生变化，请刷新后重试。',
        retryable: true,
      },
    });
    expect(JSON.stringify(conflictBody)).not.toContain('secret_uq');
    expect(ports.cancel).toHaveBeenCalledTimes(1);
  });
});
