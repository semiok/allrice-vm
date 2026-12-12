import type {
  BrandMediaWorkspaceBootstrapResult,
  DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import { brandMediaRelease } from '@allrice/contracts';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import { afterEach, expect, it, vi } from 'vitest';
import { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import {
  brandMediaInitialCalendar,
  createBrandMediaReads,
  deniedArticleGroups,
  prefetchBrandMediaReads,
  type BrandMediaPanel,
} from './employee-brand-media-reads';
import { EmployeePluginUnavailableError } from './employee-plugin-carrier-authority';

const id = (value: number) =>
  '00000000-0000-4000-8000-' + String(value).padStart(12, '0');
const scope = {
  organizationId: id(1),
  workspaceId: id(2),
  personId: id(3),
  employeeInstanceId: id(4),
  threadId: id(5),
};
const grant = {
  revision: 1,
  release: brandMediaRelease,
  employee: { revision: 2, versionId: id(6) },
};
const root: DEntryAccountWorkbenchRoot = {
  ...scope,
  vmId: id(7),
  nativeSessionId: 'native-chat',
  nativeWorkspaceId: 'native-workspace',
};
const date = { month: '2026-12', timezone: 'UTC' };
const calendar = { view: 'calendar' as const, ...date };
const draftList = { view: 'articles' as const, state: 'draft' as const };
const context: BrandMediaWorkspaceBootstrapResult['context'] = {
  brands: [{ id: id(8), name: '纸间小岛' }],
  truncated: false,
  publicationPlatforms: ['wechat'],
};
const ready = {
  root,
  identity: {
    ...scope,
    employeeRevision: grant.employee.revision,
    employeeVersionId: grant.employee.versionId,
  },
  bindingRevision: grant.revision,
  context,
  calendar: { view: 'calendar', items: [], complete: true },
} satisfies BrandMediaWorkspaceBootstrapResult;

const close: (() => void)[] = [];
afterEach(() => {
  for (const dispose of close.splice(0)) dispose();
});

function fixture(documentGeneration = 'document-1', useQueries = true) {
  const admission = new AbortController();
  const document = createWorkbenchQueryDocument(
    { documentGeneration, ...scope },
    admission.signal,
  );
  close.push(document.dispose);
  function start(
    selection = scope,
    exactGrant = grant,
    source?: BrandMediaPanel['brandMediaBootstrap'],
    openingMonth?: BrandMediaPanel['brandMediaOpeningMonth'],
  ) {
    const lifetime = new AbortController();
    const panel: BrandMediaPanel = {
      scope: selection,
      grant: exactGrant,
      signal: lifetime.signal,
      returnToChat: vi.fn(),
      write: vi.fn(),
      queries: useQueries
        ? document.openScope(
            {
              workspaceId: selection.workspaceId,
              employeeInstanceId: selection.employeeInstanceId,
              rootId: selection.threadId,
              moduleId: brandMediaRelease.moduleId,
              moduleRevision: exactGrant.revision,
            },
            lifetime.signal,
          )
        : undefined,
      brandMediaBootstrap: source,
      brandMediaOpeningMonth: openingMonth,
    };
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input), 'https://brand.test');
      if (url.pathname.endsWith('/context')) return Response.json(context);
      const view = url.searchParams.get('view');
      if (view === 'calendar') return Response.json({ view, items: [] });
      return Response.json({ view, items: [], nextCursor: null });
    });
    const client = createEmployeeBrandMediaClient(panel, fetcher);
    return {
      client,
      fetcher,
      panel,
      reads: createBrandMediaReads(client, panel),
      lifetime,
    };
  }
  return { admission, start };
}

it('reuses topics for 15 seconds, delivers the next conflict and retries only on reload', async () => {
  const { panel, client, fetcher, reads } = fixture().start();
  const topics = { view: 'topics' as const };
  const reader = new AbortController().signal;
  const started = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
  try {
    const original = await reads.read(topics, reader);
    const reopened = createBrandMediaReads(client, {
      ...panel,
      signal: reader,
    });
    fetcher.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: 'CONFLICT',
            message: '选题的参考资料已撤回。',
            requestId: id(10),
            retryable: false,
          },
        },
        { status: 409 },
      ),
    );
    clock.mockReturnValue(started + 14_999);
    await expect(reopened.read(topics, reader)).resolves.toEqual(original);
    expect(fetcher).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(started + 15_001);
    await expect(reopened.read(topics, reader)).rejects.toMatchObject({
      status: 409,
      message: '选题的参考资料已撤回。',
    });
    expect(fetcher).toHaveBeenCalledTimes(2);
    await reopened.invalidate(['topics']);
    await expect(reopened.read(topics, reader)).resolves.toEqual(original);
    expect(fetcher).toHaveBeenCalledTimes(3);
  } finally {
    clock.mockRestore();
  }
});

it('invalidates topics from a previous visit when an AI receipt arrives on the calendar before opening topics', async () => {
  const { panel, client, fetcher, reads } = fixture().start();
  const topics = { view: 'topics' as const };
  const reader = new AbortController().signal;
  await reads.read(topics, reader);
  const reopen = () =>
    createBrandMediaReads(client, {
      ...panel,
      signal: new AbortController().signal,
    });
  await reopen().read(topics, reader);
  expect(fetcher).toHaveBeenCalledTimes(1);
  const calendarVisit = reopen();
  await calendarVisit.invalidate(['topics']);
  await calendarVisit.read(topics, reader);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('shares the same grant and request key, serves 15s SWR for lists, rechecks article ACLs and invalidates only changed resources', async () => {
  const { reads, fetcher } = fixture().start();
  const reader = new AbortController().signal;
  await expect(
    Promise.all([reads.context(reader), reads.context(reader)]),
  ).resolves.toEqual([context, context]);
  await Promise.all([
    reads.read(draftList, reader),
    reads.read(draftList, reader),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  // Within the 15s SWR window, repeating the same list query hits cache.
  await reads.read(draftList, reader);
  expect(fetcher).toHaveBeenCalledTimes(2);
  // Invalidating only articles forces a fresh list read without evicting context.
  await reads.invalidate(['articles']);
  await reads.read(draftList, reader);
  expect(fetcher).toHaveBeenCalledTimes(3);
  await reads.context(reader);
  expect(fetcher).toHaveBeenCalledTimes(3);
  // Single article reads always recheck per-record ACLs (staleTime: 0).
  const articleInput = { view: 'article' as const, articleId: id(9) };
  fetcher.mockImplementation(async (input) => {
    const url = new URL(String(input), 'https://brand.test');
    if (url.pathname.endsWith('/context')) return Response.json(context);
    if (url.searchParams.get('view') === 'article') {
      return Response.json({
        view: 'article',
        article: {
          id: id(9),
          topicId: id(12),
          workspaceId: scope.workspaceId,
          instanceId: scope.employeeInstanceId,
          title: 'ACL 核验稿件',
          revision: 1,
          createdAt: '2026-12-04T00:00:00.000Z',
          updatedAt: '2026-12-04T00:00:00.000Z',
          requirements: '',
          body: null,
          references: [],
          images: [],
          publication: { state: 'draft', schedule: null, links: null },
        },
      });
    }
    return Response.json({ view: 'articles', items: [], nextCursor: null });
  });
  await reads.read(articleInput, reader);
  await reads.read(articleInput, reader);
  expect(fetcher).toHaveBeenCalledTimes(5);
  await reads.invalidate(['context']);
  await reads.context(reader);
  expect(fetcher).toHaveBeenCalledTimes(6);
});

it('does not reuse revoked, previous-root, other-employee or other-document data', async () => {
  const host = fixture();
  const first = host.start();
  const reader = new AbortController().signal;
  await first.reads.context(reader);
  first.lifetime.abort();
  await expect(first.reads.context(reader)).rejects.toMatchObject({
    name: 'AbortError',
  });
  for (const target of [
    host.start({ ...scope, threadId: id(14) }),
    host.start({ ...scope, employeeInstanceId: id(15) }),
    host.start(scope, { ...grant, revision: 2 }),
    fixture('document-2').start(),
  ]) {
    await target.reads.context(reader);
    expect(target.fetcher).toHaveBeenCalledOnce();
  }
  expect(first.fetcher).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'retires one article without making its retry join the stale read, with query scope %s',
  async (useQueries) => {
    const { reads, fetcher } = fixture('document-1', useQueries).start();
    const signal = new AbortController().signal;
    const callbacks: ((value: Response) => void)[] = [];
    fetcher.mockImplementation(
      () => new Promise((resolve) => callbacks.push(resolve)),
    );
    const a = reads.read({ view: 'article', articleId: id(10) }, signal);
    const b = reads.read({ view: 'article', articleId: id(11) }, signal);
    const rejected = expect(a).rejects.toBeDefined();
    expect(callbacks).toHaveLength(2);
    await reads.invalidate(['article'], new Set([id(10)]));
    expect(fetcher.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetcher.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    const retry = reads.read({ view: 'article', articleId: id(10) }, signal);
    expect(callbacks).toHaveLength(3);
    const article = {
      id: id(11),
      topicId: id(12),
      workspaceId: scope.workspaceId,
      instanceId: scope.employeeInstanceId,
      title: '第二篇稿件',
      revision: 1,
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
      requirements: '',
      body: null,
      references: [],
      images: [],
      publication: { state: 'draft', schedule: null, links: null },
    };
    const updated = { ...article, id: id(10), revision: 2 };
    callbacks[2]!(Response.json({ view: 'article', article: updated }));
    await expect(retry).resolves.toEqual({ view: 'article', article: updated });
    callbacks[0]!(
      Response.json({ view: 'article', article: { ...article, id: id(10) } }),
    );
    callbacks[1]!(Response.json({ view: 'article', article }));
    await rejected;
    await expect(b).resolves.toEqual({ view: 'article', article });
  },
);

it.each([
  ['scope withdrawal', true],
  ['write invalidation on the query scope', true],
  ['write invalidation on the compatibility read', false],
] as const)(
  'discards a late exact read after %s even if transport ignores abort',
  async (reason, scoped) => {
    const { reads, lifetime, fetcher } = fixture('document-1', scoped).start();
    const reader = new AbortController().signal;
    let deliver!: (value: Response) => void;
    fetcher.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          deliver = resolve;
        }),
    );
    const stale = reads.read(calendar, reader);
    const rejected = expect(stale).rejects.toBeDefined();
    const transport = fetcher.mock.calls[0]?.[1]?.signal;
    expect(transport?.aborted).toBe(false);
    if (reason === 'scope withdrawal') lifetime.abort();
    else await reads.invalidate(['calendar']);
    expect(transport?.aborted).toBe(true);
    deliver(Response.json({ view: 'calendar', items: [] }));
    await rejected;
  },
);

it.each([true, false])(
  'shares one exact bootstrap and uses the full calendar read only when required (%s)',
  async (complete) => {
    const source = {
      root,
      calendar: date,
      signal: new AbortController().signal,
      read: vi.fn(async () => ({
        ...ready,
        calendar: { ...ready.calendar, complete },
      })),
    };
    const { reads, fetcher } = fixture().start(scope, grant, source);
    const reader = new AbortController().signal;
    await expect(
      Promise.all([reads.read(calendar, reader), reads.context(reader)]),
    ).resolves.toEqual([{ view: 'calendar', items: [] }, context]);
    expect(source.read).toHaveBeenCalledOnce();
    expect(source.read.mock.lastCall).toEqual([date, expect.any(AbortSignal)]);
    expect(fetcher).toHaveBeenCalledTimes(complete ? 0 : 1);
    await reads.read({ ...calendar, month: '2027-01' }, reader);
    expect(fetcher).toHaveBeenCalledTimes(complete ? 1 : 2);
  },
);

const scheduled = {
  id: id(11),
  topicId: id(12),
  workspaceId: scope.workspaceId,
  instanceId: scope.employeeInstanceId,
  title: '最初获准的稿件',
  revision: 1,
  createdAt: '2026-12-04T00:00:00.000Z',
  updatedAt: '2026-12-04T00:00:00.000Z',
  requirements: '',
  body: null,
  references: [],
  images: [],
  publication: {
    state: 'scheduled' as const,
    schedule: { plannedAt: '2026-12-15T10:00:00.000Z', timezone: 'UTC' },
    links: null,
  },
};

it.each([true, false])(
  'uses only the fresh full month for populated snapshots, preloaded by the carrier: %s',
  async (preloaded) => {
    const old = scheduled;
    const { reads, fetcher } = fixture().start(
      scope,
      grant,
      {
        root,
        calendar: date,
        signal: new AbortController().signal,
        read: async () => ({
          ...ready,
          calendar: { ...ready.calendar, items: [old] },
        }),
      },
      preloaded ? { view: 'calendar', items: [] } : undefined,
    );
    const reader = new AbortController().signal;
    await expect(reads.read(calendar, reader)).resolves.toEqual({
      view: 'calendar',
      items: [],
    });
    expect(fetcher).toHaveBeenCalledTimes(preloaded ? 0 : 1);
  },
);

it.each(['full month', 'hover only', 'pending hover'])(
  'consumes the opening calendar once across remounts, TTL and write invalidation (%s)',
  async (mode) => {
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const { panel, client, fetcher } = fixture().start();
      const input = {
        view: 'calendar' as const,
        ...brandMediaInitialCalendar(),
      };
      const reader = panel.signal;
      const month = (title: string) => ({
        view: 'calendar' as const,
        items: [{ ...scheduled, title }],
      });
      let finish!: (value: Response) => void;
      const held = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      fetcher.mockResolvedValueOnce(Response.json(context));
      if (mode === 'pending hover') fetcher.mockReturnValueOnce(held);
      else fetcher.mockResolvedValueOnce(Response.json(month('M0')));
      const hover = prefetchBrandMediaReads(
        client,
        panel,
        panel.queries!,
        reader,
      );
      if (mode !== 'pending hover') await hover;
      expect(fetcher).toHaveBeenCalledTimes(2);
      const source = {
        root,
        calendar: input,
        signal: reader,
        read: vi.fn(async () => ready),
      };
      const opened = {
        ...panel,
        brandMediaBootstrap: source,
        brandMediaOpeningMonth: mode === 'hover only' ? undefined : month('M1'),
      };
      const mount = () => createBrandMediaReads(client, { ...opened });
      const reads = mount();
      clock.mockReturnValue(start + 1000);
      const first = reads.read(input, reader);
      finish(Response.json(month('M0')));
      await hover;
      const expected = opened.brandMediaOpeningMonth ?? month('M0');
      await expect(first).resolves.toEqual(expected);
      clock.mockReturnValue(start + (mode === 'hover only' ? 14_999 : 15_999));
      await expect(mount().read(input, reader)).resolves.toEqual(expected);
      expect(fetcher).toHaveBeenCalledTimes(2);

      clock.mockReturnValue(start + 16_001);
      fetcher.mockResolvedValueOnce(Response.json(month('M2')));
      await expect(mount().read(input, reader)).resolves.toEqual(month('M2'));
      await expect(reads.read(input, reader)).resolves.toEqual(month('M2'));
      expect(fetcher).toHaveBeenCalledTimes(3);
      await reads.invalidate(['calendar']);
      fetcher.mockResolvedValueOnce(Response.json(month('M3')));
      await expect(mount().read(input, reader)).resolves.toEqual(month('M3'));
      expect(fetcher).toHaveBeenCalledTimes(4);
      expect(source.read).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  },
);

it('retires the opening month before a concurrent write refresh, including on remount', async () => {
  const { panel, client, fetcher } = fixture().start(
    scope,
    grant,
    {
      root,
      calendar: date,
      signal: new AbortController().signal,
      read: async () => ready,
    },
    { view: 'calendar', items: [scheduled] },
  );
  const mount = () => createBrandMediaReads(client, panel);
  const reads = mount();
  const retired = expect(
    reads.read(calendar, panel.signal),
  ).rejects.toBeDefined();
  await reads.invalidate(['calendar']);
  const fresh = mount().read(calendar, panel.signal);
  await retired;
  await expect(fresh).resolves.toEqual({ view: 'calendar', items: [] });
  await expect(reads.read(calendar, panel.signal)).resolves.toEqual({
    view: 'calendar',
    items: [],
  });
  expect(fetcher).toHaveBeenCalledOnce();
});

it.each([
  { ...ready, identity: { ...ready.identity, personId: id(41) } },
  { ...ready, identity: { ...ready.identity, employeeVersionId: id(42) } },
  { ...ready, root: { ...root, nativeSessionId: 'previous-root' } },
  { ...ready, root: { ...root, vmId: id(43) } },
  { ...ready, bindingRevision: 9 },
])(
  'fails closed on a mismatched bootstrap without painting or falling back',
  async (wrong) => {
    const { reads, fetcher } = fixture().start(scope, grant, {
      root,
      calendar: date,
      signal: new AbortController().signal,
      read: async () => wrong,
    });
    const reader = new AbortController().signal;
    await expect(reads.context(reader)).rejects.toBeInstanceOf(
      EmployeePluginUnavailableError,
    );
    await expect(reads.read(calendar, reader)).rejects.toBeInstanceOf(
      EmployeePluginUnavailableError,
    );
    expect(fetcher).not.toHaveBeenCalled();
  },
);

it('passes only exact view input and retires a prior uncached read without F0', async () => {
  const { reads, fetcher } = fixture('compatibility', false).start();
  let deliver!: (value: Response) => void;
  const reader = new AbortController();
  fetcher.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        deliver = resolve;
      }),
  );
  const earlier = reads.read(calendar, reader.signal);
  const rejected = expect(earlier).rejects.toMatchObject({
    name: 'AbortError',
  });
  reader.abort();
  const [path, request] = fetcher.mock.calls[0]!;
  expect(request?.signal?.aborted).toBe(true);
  expect(
    Object.fromEntries(
      new URL(String(path), 'https://brand.test').searchParams,
    ),
  ).toEqual({
    workspaceId: scope.workspaceId,
    threadId: scope.threadId,
    ...calendar,
  });
  deliver(Response.json({ view: 'calendar', items: [] }));
  await rejected;
});

it('retires every filtered list and month, including in-flight reads, after article HTTP 404', async () => {
  const { reads, fetcher } = fixture().start();
  const reader = new AbortController().signal;
  await Promise.all([
    reads.context(reader),
    reads.read(draftList, reader),
    reads.read(calendar, reader),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(3);
  const held = Promise.withResolvers<Response>();
  let signal!: AbortSignal;
  fetcher.mockImplementationOnce(async (_, init) => {
    signal = init!.signal!;
    return held.promise;
  });
  const pending = reads.read({ ...calendar, month: '2027-01' }, reader);
  const cancelled = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(signal).toBeDefined());
  fetcher.mockResolvedValueOnce(Response.json({}, { status: 404 }));
  await expect(
    reads.read({ view: 'article', articleId: id(9) }, reader),
  ).rejects.toMatchObject({ status: 404 });
  await reads.invalidate(deniedArticleGroups, new Set([id(9)]));
  expect(signal.aborted).toBe(true);
  held.resolve(Response.json({ view: 'calendar', items: [] }));
  await cancelled;
  await reads.context(reader);
  expect(fetcher).toHaveBeenCalledTimes(5);
  await Promise.all([
    reads.read(draftList, reader),
    reads.read(calendar, reader),
    reads.read({ ...calendar, month: '2027-01' }, reader),
  ]);
  expect(fetcher).toHaveBeenCalledTimes(8);
});
