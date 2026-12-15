import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EmployeeMemoryRecord } from '@allrice/contracts';
import {
  adminEmployeeMemorySourceReader,
  employeeMemoryClient,
  MemoryAccessLost,
  MemoryClientError,
  memorySaveUnknown,
  memoryUnknown,
  memorySourceReadFailed,
  personalEmployeeMemorySourceReader,
  type MemoryWriteStore,
} from './employee-memory-client';

import {
  createEmployeeMemoryPageWrites,
  readEmployeeMemoryPageWrites,
  type EmployeeMemoryDraftSlot,
} from './employee-memory-page-writes';

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const target = {
  scopeId: 'organization/workspace/viewer',
  workspaceId: id(1),
  instanceId: id(2),
  headers: {},
};
const at = '2026-11-11T00:00:00.000Z';
const record: EmployeeMemoryRecord = {
  id: id(3),
  summary: '先写结论',
  details: '  保留原文\n\n第二段  ',
  hasDetails: true,
  state: 'pending',
  revision: 1,
  pairDigest: `sha256:${'a'.repeat(64)}`,
  capturedAt: at,
  updatedAt: at,
};
const pair = { summary: '先写结论', details: record.details };
const ack = (
  memory = { ...record, state: 'active' as const, revision: 2 },
  status = 200,
) =>
  Response.json(
    {
      schemaVersion: 2,
      memory,
      counts: { active: 1, pending: 0 },
    },
    { status },
  );
const denied = (status: number) =>
  Response.json(
    {
      error: {
        code: 'AUTHORIZATION_DENIED',
        requestId: id(99),
        message: 'denied',
        retryable: false,
      },
    },
    { status },
  );
const conflict = (reason: string, message = 'not a UI discriminator') =>
  Response.json(
    {
      error: {
        code: 'CONFLICT',
        requestId: id(99),
        message,
        retryable: false,
        details: {
          domain: 'employee_memory',
          reason,
        },
      },
    },
    { status: 409 },
  );
afterEach(() => vi.unstubAllGlobals());

it('checks the original reference without issuing another memory write', async () => {
  const request = vi.fn(async () =>
    Response.json({ status: 'applied', current: false }),
  );
  vi.stubGlobal('fetch', request);
  const result = await employeeMemoryClient(target, new Map()).receipt(
    id(89),
    new AbortController().signal,
  );
  expect(result).toBe('已执行，条目后来有变化。');
  expect(request).toHaveBeenCalledExactlyOnceWith(
    '/api/v1/memories/check',
    expect.objectContaining({
      method: 'POST',
      body: expect.any(String),
    }),
  );
  const [, options] = vi.mocked(fetch).mock.calls[0]!;
  expect(JSON.parse(String(options!.body))).toEqual({
    workspaceId: target.workspaceId,
    instanceId: target.instanceId,
    reference: id(89),
  });
});

it('treats an archived employee as lost access without treating other 409 errors as revoked', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(
        {
          error: {
            code: 'EMPLOYEE_INSTANCE_ARCHIVED',
            message: 'archived',
            retryable: false,
            requestId: id(99),
          },
        },
        { status: 409 },
      ),
    ),
  );
  const client = employeeMemoryClient(target, new Map());
  await expect(client.list()).rejects.toBeInstanceOf(MemoryAccessLost);
  await expect(client.detail(record)).rejects.toBeInstanceOf(MemoryAccessLost);
  await expect(client.save(pair, record)).rejects.toBeInstanceOf(
    MemoryAccessLost,
  );

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => conflict('cas_conflict')),
  );
  await expect(client.list()).rejects.not.toBeInstanceOf(MemoryAccessLost);
  await expect(client.save(pair, record)).rejects.toMatchObject({
    reason: 'cas_conflict',
  });
});

describe('native memory across chat navigation', () => {
  const employee = {
    organizationId: id(101),
    personId: id(102),
    workspaceId: target.workspaceId,
    employeeInstanceId: target.instanceId,
  };

  it('retries an uncertain edit with its original key and CAS after a replacement document', async () => {
    const host = {} as Window;
    const bind = createEmployeeMemoryPageWrites();
    const first = bind(host, 'first-chat', employee);
    const sent: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        sent.push(JSON.parse(String(init.body)));
        if (sent.length === 1) throw Error('receipt lost');
        return ack();
      }),
    );
    const save = (scopeId: string, row: EmployeeMemoryRecord) =>
      readEmployeeMemoryPageWrites(host, scopeId, employee)!.mutate(
        { action: 'save', row, pair },
        () => {},
        {},
      );
    await expect(save('first-chat', record)).rejects.toThrow();
    first();
    bind(host, 'second-chat', employee);
    expect(
      readEmployeeMemoryPageWrites(host, 'first-chat', employee),
    ).toBeUndefined();
    await save('second-chat', {
      ...record,
      revision: 8,
      pairDigest: 'sha256:' + 'b'.repeat(64),
    });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it('isolates the bridge by issued document and full employee scope', () => {
    const host = {} as Window;
    const bind = createEmployeeMemoryPageWrites();
    const first = bind(host, 'first-chat', employee);
    const owned = readEmployeeMemoryPageWrites(host, 'first-chat', employee);
    for (const field of [
      'organizationId',
      'workspaceId',
      'personId',
      'employeeInstanceId',
    ] as const) {
      expect(
        readEmployeeMemoryPageWrites(host, 'first-chat', {
          ...employee,
          [field]: id(98),
        }),
      ).toBeUndefined();
    }
    const other = { ...employee, employeeInstanceId: id(42) };
    const second = bind(host, 'second-chat', other);
    first();
    const replacement = readEmployeeMemoryPageWrites(
      host,
      'second-chat',
      other,
    );
    expect(replacement).toBeDefined();
    expect(
      readEmployeeMemoryPageWrites(host, 'second-chat', employee),
    ).toBeUndefined();
    expect(
      readEmployeeMemoryPageWrites(host, 'first-chat', employee),
    ).toBeUndefined();
    expect(owned).toBeDefined();
    second();
    expect(
      readEmployeeMemoryPageWrites(host, 'second-chat', other),
    ).toBeUndefined();
  });

  it('transfers a pane draft only to the authorized replacement frame sharing its slot', () => {
    const host = {} as Window;
    const bind = createEmployeeMemoryPageWrites();
    const slot: EmployeeMemoryDraftSlot = { current: null };
    const oldFrame = {} as Window;
    const frame = {} as Window;
    const retire = bind(
      host,
      'first',
      employee,
      undefined,
      () => oldFrame,
      slot,
    );
    const old = readEmployeeMemoryPageWrites(
      host,
      'first',
      employee,
      oldFrame,
    )!;
    const draft = { row: null, summary: '还没保存', details: '保留原文' };
    old.writeDraft?.(draft);
    retire();
    expect(old.readDraft?.()).toBeNull();
    bind(host, 'replacement', employee, undefined, () => frame, slot);
    expect(
      readEmployeeMemoryPageWrites(host, 'replacement', employee, oldFrame),
    ).toBeUndefined();
    const replacement = readEmployeeMemoryPageWrites(
      host,
      'replacement',
      employee,
      frame,
    )!;
    expect(replacement.readDraft?.()).toEqual(draft);
    old.writeDraft?.(null);
    expect(replacement.readDraft?.()).toEqual(draft);
    bind(host, 'new-page', employee, undefined, () => frame, { current: null });
    expect(
      readEmployeeMemoryPageWrites(
        host,
        'new-page',
        employee,
        frame,
      )?.readDraft?.(),
    ).toBeNull();
  });

  it('keeps distinct employee bridges and fences writes from an inactive or retired frame', async () => {
    const host = {} as Window;
    const bind = createEmployeeMemoryPageWrites();
    const other = { ...employee, employeeInstanceId: id(42) };
    const firstFrame = {} as Window;
    const secondFrame = {} as Window;
    let active = 'first';
    const retire = bind(
      host,
      'first',
      employee,
      () => active === 'first',
      () => firstFrame,
    );
    bind(
      host,
      'second',
      other,
      () => active === 'second',
      () => secondFrame,
    );
    const first = readEmployeeMemoryPageWrites(
      host,
      'first',
      employee,
      firstFrame,
    )!;
    const second = readEmployeeMemoryPageWrites(
      host,
      'second',
      other,
      secondFrame,
    )!;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(
      readEmployeeMemoryPageWrites(host, 'second', other, firstFrame),
    ).toBeUndefined();
    expect(
      readEmployeeMemoryPageWrites(host, 'second', employee, secondFrame),
    ).toBeUndefined();
    active = 'second';
    const fetcher = vi.fn(async () => ack());
    vi.stubGlobal('fetch', fetcher);
    const write = (bridge: typeof first) =>
      bridge.mutate({ action: 'save', pair, row: record }, () => {}, {});
    await expect(write(first)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).not.toHaveBeenCalled();
    retire();
    await write(second);
    expect(fetcher).toHaveBeenCalledOnce();
    bind(host, 'new-login', { ...other, personId: id(67) });
    expect(
      readEmployeeMemoryPageWrites(host, 'second', other, secondFrame),
    ).toBeUndefined();
    await expect(write(second)).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it('notifies a new same-employee document when a retired document commits', async () => {
    const host = {} as Window;
    const bind = createEmployeeMemoryPageWrites();
    const retire = bind(host, 'first-chat', employee);
    const before = readEmployeeMemoryPageWrites(host, 'first-chat', employee)!;
    const oldPane = vi.fn();
    before.subscribe(oldPane);
    const source = {};
    let sent!: () => void;
    let respond!: (response: Response) => void;
    const dispatched = new Promise<void>((resolve) => {
      sent = resolve;
    });
    const receipt = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const fetcher = vi.fn(() => {
      sent();
      return receipt;
    });
    vi.stubGlobal('fetch', fetcher);

    const write = before.mutate(
      { action: 'save', pair, row: record },
      () => {},
      source,
    );
    await dispatched;
    retire();
    bind(host, 'second-chat', employee);
    const after = readEmployeeMemoryPageWrites(host, 'second-chat', employee)!;
    const newPane = vi.fn();
    const unsubscribe = after.subscribe(newPane);
    expect(newPane).not.toHaveBeenCalled();
    respond(ack());
    await write;
    expect(newPane).toHaveBeenCalledExactlyOnceWith(source);
    expect(oldPane).not.toHaveBeenCalled();
    await expect(
      before.mutate({ action: 'save', pair, row: record }, () => {}, source),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetcher).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
});

describe('native memory tab lifetime', () => {
  it('lets the dispatched DELETE settle after the panel closes without replay', async () => {
    const lifetime = new AbortController();
    let dispatched!: (init: RequestInit) => void;
    const sent = new Promise<RequestInit>((resolve) => {
      dispatched = resolve;
    });
    let settle!: (response: Response) => void;
    const reply = new Promise<Response>((resolve) => {
      settle = resolve;
    });
    const fetcher = vi.fn((_url, init: RequestInit) => {
      dispatched(init);
      return reply;
    });
    vi.stubGlobal('fetch', fetcher);
    const writes: MemoryWriteStore = new Map();
    const client = employeeMemoryClient(target, writes, {
      lifetimeSignal: lifetime.signal,
    });
    const attempt = client.remove(record);
    const request = await sent;
    expect(request).toMatchObject({
      method: 'DELETE',
      headers: { accept: 'application/json' },
    });
    expect(request.keepalive).toBeUndefined();
    expect(request.signal).toBeUndefined();
    expect(JSON.parse(request.body as string)).toMatchObject({
      idempotencyKey: expect.any(String),
      expectedRevision: record.revision,
      pairDigest: record.pairDigest,
    });
    lifetime.abort();
    const reopened = employeeMemoryClient(target, writes);
    await expect(reopened.remove(record)).rejects.toBeInstanceOf(
      MemoryClientError,
    );
    settle(
      Response.json({
        status: 'recorded',
        operationKey: JSON.parse(request.body as string).idempotencyKey,
      }),
    );
    await expect(attempt).resolves.toBeNull();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(writes.size).toBe(0);
  });
  it('sends no write or operation key if the tab closes before dispatch', async () => {
    const lifetime = new AbortController();
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    const writes: MemoryWriteStore = new Map();
    const client = employeeMemoryClient(target, writes, {
      lifetimeSignal: lifetime.signal,
    });
    const attempt = client.save(pair, null);
    const closed = Error('native tab closed');
    lifetime.abort(closed);
    await expect(attempt).rejects.toBe(closed);
    expect(fetcher).not.toHaveBeenCalled();
    expect(writes.size).toBe(0);
  });

  it('joins the original write receipt while canceling reads on a retired tab', async () => {
    const lifetime = new AbortController();
    let sent!: () => void;
    const dispatch = new Promise<void>((done) => {
      sent = done;
    });
    let reply!: (response: Response) => void;
    const pending = new Promise<Response>((done) => {
      reply = done;
    });
    const fetcher = vi.fn(async () => {
      sent();
      return pending;
    });
    vi.stubGlobal('fetch', fetcher);
    const writes: MemoryWriteStore = new Map();
    const client = employeeMemoryClient(target, writes, {
      lifetimeSignal: lifetime.signal,
    });
    const attempt = client.save(pair, null);
    await dispatch;
    const closed = Error('native tab closed');
    lifetime.abort(closed);
    await expect(client.detail(record)).rejects.toBe(closed);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(writes.size).toBe(1);
    reply(ack({ ...record, state: 'active', revision: 1 }, 201));
    await expect(attempt).resolves.toMatchObject({ memory: { id: record.id } });
    expect(writes.size).toBe(0);
  });
});

describe('employee memory v2 consumer operation identity', () => {
  it('keeps a lost creation key through GET and later denial while allowing an explicitly different addition', async () => {
    const writes: MemoryWriteStore = new Map();
    const bodies: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: RequestInit) => {
        if (init?.method !== 'POST')
          return Response.json({
            schemaVersion: 2,
            workspaceId: id(1),
            instanceId: id(2),
            counts: { active: 0, pending: 0 },
            nextActiveCursor: null,
            nextPendingCursor: null,
            pageVersion: 'sha256:' + 'a'.repeat(64),
            collectionVersion: 'sha256:' + 'b'.repeat(64),
            active: [],
            pending: [],
          });
        bodies.push(JSON.parse(String(init.body)));
        attempt++;
        if (attempt === 1) throw Error('ack lost');
        if (attempt === 2) return denied(403);
        const submitted = bodies.at(-1)!;
        return ack(
          {
            ...record,
            summary: String(submitted.summary),
            details: submitted.details as string | null,
            hasDetails: submitted.details !== null,
            state: 'active',
            revision: 1,
          },
          201,
        );
      }),
    );
    const client = employeeMemoryClient(target, writes);
    await expect(client.save(pair, null)).rejects.toThrow(memorySaveUnknown);
    await client.list();
    await expect(client.save(pair, null)).rejects.toThrow();
    await client.save({ summary: '另一条明确的新记忆', details: null }, null);
    await client.save(pair, null);
    expect(bodies[0]?.idempotencyKey).toBe(bodies[1]?.idempotencyKey);
    expect(bodies[0]?.idempotencyKey).toBe(bodies[3]?.idempotencyKey);
    expect(bodies[2]?.idempotencyKey).not.toBe(bodies[0]?.idempotencyKey);
    expect(bodies[0]).toMatchObject({
      ...pair,
      workspaceId: id(1),
      instanceId: id(2),
    });
    expect(writes.size).toBe(0);
  });

  it.each([401, 403, 404, 409])(
    'retains original edit CAS after an unknown result followed by %s and a refreshed row',
    async (status) => {
      const writes: MemoryWriteStore = new Map();
      const bodies: Array<Record<string, unknown>> = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init: RequestInit) => {
          bodies.push(JSON.parse(String(init.body)));
          if (bodies.length === 1) return new Response('{}', { status: 503 });
          if (bodies.length === 2)
            return status === 409 ? conflict('cas_conflict') : denied(status);
          return ack();
        }),
      );
      const client = employeeMemoryClient(target, writes);
      await expect(client.save(pair, record)).rejects.toThrow(
        memorySaveUnknown,
      );
      const refreshed = {
        ...record,
        revision: 4,
        pairDigest: `sha256:${'b'.repeat(64)}`,
      };
      await expect(client.save(pair, refreshed)).rejects.toThrow();
      expect(writes.size).toBe(1);
      expect(JSON.stringify([...writes.values()])).not.toContain(pair.details);
      await client.save(pair, refreshed);
      expect(bodies).toEqual([bodies[0], bodies[0], bodies[0]]);
      expect(bodies[2]).toMatchObject({
        expectedRevision: 1,
        pairDigest: record.pairDigest,
        details: record.details,
      });
      expect(writes.size).toBe(0);
    },
  );

  it('uses structured memory reason and never treats unrelated 409/message text as CAS', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: 'CONFLICT',
              requestId: id(99),
              message: 'cas_conflict',
              retryable: false,
            },
          },
          { status: 409 },
        ),
      )
      .mockResolvedValueOnce(conflict('cas_conflict'));
    vi.stubGlobal('fetch', fetch);
    const client = employeeMemoryClient(target, new Map());
    expect(client).not.toHaveProperty('confirm');
    await expect(client.save(pair, record)).rejects.toThrow(memoryUnknown);
    await expect(client.save(pair, record)).rejects.toThrow(
      '记忆已变化，请重新读取后再操作。',
    );
  });

  it('keeps nonempty details byte-for-byte, clears only with null, and rejects mismatched success receipts', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        const body = JSON.parse(String(init.body));
        bodies.push(body);
        if (bodies.length === 1)
          return ack({ ...record, id: id(8), state: 'active', revision: 2 });
        return ack({
          ...record,
          details: body.details,
          hasDetails: body.details !== null,
          state: 'active',
          revision: Number(body.expectedRevision) + 1,
        });
      }),
    );
    const client = employeeMemoryClient(target, new Map());
    await expect(client.save(pair, record)).rejects.toThrow(memorySaveUnknown);
    await client.save(pair, record);
    expect(bodies[0]).toEqual(bodies[1]);
    expect(bodies[1]?.details).toBe(record.details);
    await client.save(
      { summary: record.summary, details: null },
      {
        ...record,
        state: 'active',
        revision: 2,
        pairDigest: `sha256:${'b'.repeat(64)}`,
      },
    );
    expect(bodies[2]).toHaveProperty('details', null);
    expect(bodies[2]?.idempotencyKey).not.toBe(bodies[1]?.idempotencyKey);
    expect(
      bodies.every(
        (body) => !('content' in body) && !('contentDigest' in body),
      ),
    ).toBe(true);
  });

  it('isolates identical unknown requests by employee, viewer and tenant headers without retaining private text', async () => {
    const writes: MemoryWriteStore = new Map();
    const keys: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init: RequestInit) => {
        keys.push(JSON.parse(String(init.body)).idempotencyKey);
        throw Error('network');
      }),
    );
    for (const scope of [
      target,
      { ...target, instanceId: id(9) },
      { ...target, scopeId: 'another-viewer' },
      { ...target, headers: { 'x-allrice-organization-id': id(10) } },
    ])
      await expect(
        employeeMemoryClient(scope, writes).save(pair, null),
      ).rejects.toThrow(memorySaveUnknown);
    expect(new Set(keys).size).toBe(4);
    await expect(
      employeeMemoryClient(target, writes).save(pair, null),
    ).rejects.toThrow(memorySaveUnknown);
    expect(keys[4]).toBe(keys[0]);
    const stored = JSON.stringify([...writes]);
    expect(stored).not.toContain(pair.summary);
    expect(stored).not.toContain(pair.details);
    expect(stored).not.toContain('another-viewer');
  });
});

describe('employee memory source projection consumer', () => {
  const source = {
    sourceType: 'message' as const,
    sourceLabel: '模型提取候选',
    capturedAt: at,
  };
  it('fails closed without a qualified host reader and makes no legacy HTTP request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await expect(
      employeeMemoryClient(target, new Map()).source(
        record,
        new AbortController().signal,
      ),
    ).rejects.toThrow(memorySourceReadFailed);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('passes only the current personal selector and cancellation to the named host reader', async () => {
    const readSource = vi.fn().mockResolvedValue(source);
    const signal = new AbortController().signal;
    const client = employeeMemoryClient(target, new Map(), { readSource });
    expect(await client.source(record, signal)).toEqual(source);
    expect(readSource).toHaveBeenCalledExactlyOnceWith(
      {
        workspaceId: target.workspaceId,
        instanceId: target.instanceId,
        memoryId: record.id,
      },
      signal,
    );
    const lost = new MemoryAccessLost();
    readSource.mockRejectedValueOnce(lost);
    await expect(client.source(record, signal)).rejects.toBe(lost);
    readSource.mockResolvedValueOnce({
      ...source,
      rawMessage: 'not permitted',
    });
    await expect(client.source(record, signal)).rejects.toThrow();
  });
  it('suppresses a late host result after cancellation without inventing a source revision', async () => {
    let release!: (value: typeof source) => void;
    const readSource = vi.fn(
      () =>
        new Promise<typeof source>((resolve) => {
          release = resolve;
        }),
    );
    const controller = new AbortController();
    const client = employeeMemoryClient(target, new Map(), { readSource });
    const pending = client.source(record, controller.signal);
    controller.abort();
    release(source);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    readSource.mockClear();
    await expect(
      client.source(record, controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(readSource).not.toHaveBeenCalled();
  });
  it('binds the personal source URL and existing tenant headers, with a read-only retry and request cancellation', async () => {
    const headers = { 'x-allrice-workspace-id': target.workspaceId };
    const readSource = personalEmployeeMemorySourceReader(headers);
    // The browser uses the captured session scope even if the caller replaces
    // its selection headers while an old request is pending.
    headers['x-allrice-workspace-id'] = id(90);
    const client = employeeMemoryClient(target, new Map(), { readSource });
    let complete!: (value: Response) => void;
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(Response.json(source))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            complete = resolve;
          }),
      );
    vi.stubGlobal('fetch', fetch);
    const controller = new AbortController();
    await expect(client.source(record, controller.signal)).rejects.toThrow(
      memorySourceReadFailed,
    );
    await expect(client.source(record, controller.signal)).resolves.toEqual(
      source,
    );
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      `/api/v1/memories/${record.id}/source?workspaceId=${target.workspaceId}&instanceId=${target.instanceId}`,
      {
        headers: { 'x-allrice-workspace-id': target.workspaceId },
        cache: 'no-store',
        signal: controller.signal,
      },
    );
    const pending = client.source(record, controller.signal);
    controller.abort();
    complete(Response.json(source));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
  it.each([401, 403, 404])(
    'preserves admin source %s as whole-memory access loss',
    async (status) => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(denied(status)));
      const read = adminEmployeeMemorySourceReader({
        organizationId: id(7),
        ownerId: id(8),
        instanceId: id(2),
      });
      await expect(
        read(record, new AbortController().signal),
      ).rejects.toBeInstanceOf(MemoryAccessLost);
    },
  );
  it('uses only the administrator endpoint and strict minimal response, with read-only retry', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('{}', { status: 503 }))
      .mockResolvedValueOnce(Response.json(source))
      .mockResolvedValueOnce(Response.json({ ...source, sourceId: id(99) }));
    vi.stubGlobal('fetch', fetch);
    const read = adminEmployeeMemorySourceReader({
      organizationId: id(7),
      ownerId: id(8),
      instanceId: id(2),
    });
    const signal = new AbortController().signal;
    await expect(read(record, signal)).rejects.toThrow(memorySourceReadFailed);
    expect(await read(record, signal)).toEqual(source);
    expect(fetch).toHaveBeenNthCalledWith(
      2,
      `/api/v1/admin/organizations/${id(7)}/employee-memories/${record.id}/source?ownerId=${id(8)}&instanceId=${id(2)}`,
      { cache: 'no-store', signal },
    );
    await expect(read(record, signal)).rejects.toThrow();
    expect(
      fetch.mock.calls.every(([, init]) => !init.method && !init.body),
    ).toBe(true);
  });
});
