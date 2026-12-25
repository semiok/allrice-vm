import { expect, it, vi } from 'vitest';
import { DshClientCleanupError } from '../harness/dsh-client-cleanup.js';
import { selectAccountSearchProvider } from './production-account-search-provider.js';

function fixture() {
  const slot = new AbortController();
  const assertCurrent = vi.fn(async () => {});
  const resolve = vi.fn(async () => ({
    slot: 2 as const,
    model: 'gpt-6.2-sol',
    revoked: slot.signal,
    assertCurrent,
  }));
  const call = vi.fn<Parameters<typeof selectAccountSearchProvider>[2]>(
    async (_query: string, _limit: number, signal: AbortSignal) => {
      signal.throwIfAborted();
      return {
        output: 'Public search evidence',
        results: [
          {
            url: 'https://www.iana.org/domains/reserved',
            title: 'Reserved domains',
            publishedAt: '2026-11-30',
          },
          { url: 'http://example.org/guide', snippet: 'A cited guide' },
          { url: 'javascript:alert(1)' },
          { url: 'https://user:secret@example.org/' },
          { title: 'missing URL' },
        ],
        truncated: true,
      };
    },
  );
  const route = selectAccountSearchProvider(undefined, resolve, call)!;
  return { route, slot, assertCurrent, resolve, call };
}

it('routes a configured DeepSeek key exclusively, including provider errors', async () => {
  const { resolve, call } = fixture();
  const deepSeek = {
    search: vi.fn(async () => ({
      ok: false as const,
      error: Error('unavailable'),
    })),
  };
  const signal = new AbortController().signal;
  const route = selectAccountSearchProvider(deepSeek, resolve, call);
  await expect(
    route!.search({ query: 'public query' }, signal),
  ).resolves.toMatchObject({ ok: false });
  expect(resolve).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
  expect(
    selectAccountSearchProvider(undefined, undefined, call),
  ).toBeUndefined();
});

it('projects real search text and only portable citation fields from the pinned slot', async () => {
  const { route, call, assertCurrent } = fixture();
  await expect(
    route.search(
      { query: 'IANA example domains', maxResults: 3 },
      new AbortController().signal,
    ),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      content: 'Public search evidence',
      sources: [
        {
          url: 'https://www.iana.org/domains/reserved',
          title: 'Reserved domains',
          publishedAt: '2026-11-30',
        },
        { url: 'http://example.org/guide', snippet: 'A cited guide' },
      ],
      truncated: true,
    },
  });
  expect(call).toHaveBeenCalledExactlyOnceWith(
    'IANA example domains',
    3,
    expect.any(AbortSignal),
    expect.objectContaining({
      slot: 2,
      model: 'gpt-6.2-sol',
      assertCurrent: expect.any(Function),
    }),
  );
  expect(assertCurrent).toHaveBeenCalledOnce();
});

it('removes hosted citations and separates excerpt rules without rewriting Markdown literals', async () => {
  const { route, call } = fixture();
  const marker = '\uE200cite\uE202turn0search0\uE202turn12news34\uE201';
  const otherMarker = '\uE200cite\uE202opaque\uE201';
  const snippet = 'An uncited excerpt from the search source.';
  const unchanged = [
    'Actual Setext heading',
    '----',
    '',
    '| Key | Value |',
    '| --- | --- |',
    '| A | B |',
    '',
    '~~~ts',
    marker,
    '---',
    '~~~~',
    '',
    '    ' + marker,
    '    ---',
    '',
  ];
  const output = [
    '[A public source](https://example.org/guide)' + marker,
    '---' + marker,
    snippet,
    '-----',
    '| last | table row |',
    '---',
    ...unchanged,
    'Example ' +
      String.fromCharCode(96) +
      marker +
      String.fromCharCode(96) +
      ' ' +
      otherMarker,
  ].join('\r\n');
  call.mockResolvedValueOnce({
    output,
    results: [{ url: 'https://example.org/guide', snippet }],
    truncated: true,
  });

  await expect(
    route.search({ query: 'public guide' }, new AbortController().signal),
  ).resolves.toMatchObject({
    ok: true,
    value: {
      content: [
        '[A public source](https://example.org/guide)',
        '',
        '---',
        snippet,
        '',
        '-----',
        '| last | table row |',
        '',
        '---',
        ...unchanged,
        output.split('\r\n').at(-1),
      ].join('\r\n'),
      sources: [{ url: 'https://example.org/guide', snippet }],
      truncated: true,
    },
  });
});

it.each(['slot_resolve', 'slot_renew', 'codex_broker'] as const)(
  'reports the original error at %s',
  async (stage) => {
    const { route, resolve, call, assertCurrent } = fixture();
    const error = Error('internal details');
    const report = vi.fn();
    if (stage === 'slot_resolve') resolve.mockRejectedValueOnce(error);
    if (stage === 'slot_renew') {
      assertCurrent.mockRejectedValueOnce(error);
      call.mockImplementationOnce(async (_query, _max, signal, selection) => {
        await selection.assertCurrent(signal);
        throw Error('unexpected success');
      });
    }
    if (stage === 'codex_broker') call.mockRejectedValueOnce(error);
    await expect(
      route.search(
        { query: 'public' },
        new AbortController().signal,
        undefined,
        report,
      ),
    ).resolves.toEqual({ ok: false, error });
    expect(report).toHaveBeenCalledExactlyOnceWith({
      stage,
      error,
      aborted: false,
    });
  },
);

it('does not start Codex when the search requires a BrandMedia request write fence', async () => {
  const { route, resolve, call } = fixture();
  const guard = vi.fn(async () => {});
  await expect(
    route.search(
      { query: 'synthetic private query' },
      new AbortController().signal,
      guard,
    ),
  ).resolves.toMatchObject({ ok: false, error: { code: 'DENIED' } });
  expect(resolve).not.toHaveBeenCalled();
  expect(call).not.toHaveBeenCalled();
  expect(guard).not.toHaveBeenCalled();
});

it('cancels the joined provider on slot revocation, and never returns results after logout', async () => {
  const { route, slot, call, assertCurrent } = fixture();
  call.mockImplementationOnce(async (_query, _limit, signal) => {
    slot.abort(Error('slot changed'));
    signal.throwIfAborted();
    throw Error('unexpected success');
  });
  await expect(
    route.search({ query: 'public' }, new AbortController().signal),
  ).resolves.toMatchObject({ ok: false });
  expect(assertCurrent).not.toHaveBeenCalled();

  const next = fixture();
  next.assertCurrent.mockRejectedValueOnce(Error('slot changed during search'));
  await expect(
    next.route.search({ query: 'public' }, new AbortController().signal),
  ).resolves.toMatchObject({ ok: false });
  expect(next.call).toHaveBeenCalledOnce();
});

it('keeps unconfirmed broker termination out of the joined result channel', async () => {
  const { route, call } = fixture();
  call.mockRejectedValueOnce(new DshClientCleanupError(Error('still active')));
  await expect(
    route.search({ query: 'public' }, new AbortController().signal),
  ).rejects.toBeInstanceOf(DshClientCleanupError);
});
