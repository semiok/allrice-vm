import { expect, it, vi } from 'vitest';
import {
  VocationalPanelCache,
  panelReadRetryable,
} from '../src/employee-vocational-panel-cache';
import { VocationalSkillRequestError } from '../src/employee-vocational-skills-http';

const scope = {
  organizationId: 'organization',
  personId: 'person',
  loginSessionId: 'login',
  workspaceId: 'workspace',
  employeeInstanceId: 'employee',
  threadId: 'thread',
};
const signal = new AbortController().signal;

it('retains only projections for the exact login, tenant, workspace, employee, thread and category', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['skill']);
  expect(cache.get(scope, 'skills')).toEqual(['skill']);
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  for (const field of Object.keys(scope))
    expect(
      cache.get({ ...scope, [field]: 'different' }, 'skills'),
    ).toBeUndefined();
  cache.reset();
  expect(cache.get(scope, 'skills')).toBeUndefined();
});

it('drops responses started before a write invalidation and can refresh afterward', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['before write']);
  const prior = Promise.withResolvers<string[]>();
  const entered = Promise.withResolvers<void>();
  const load = cache.load(
    scope,
    'skills',
    signal,
    () => {
      entered.resolve();
      return prior.promise;
    },
    { revalidate: true },
  );
  await entered.promise;
  cache.invalidate('skills');
  expect(cache.get(scope, 'skills')).toBeUndefined();
  const aborted = expect(load).rejects.toMatchObject({ name: 'AbortError' });
  await cache.load(scope, 'skills', signal, async () => ['after write']);
  prior.resolve(['stale']);
  await aborted;
  expect(cache.get(scope, 'skills')).toEqual(['after write']);
});

it('coalesces matching reads across tab lifetimes and refreshes once when stale', async () => {
  const cache = new VocationalPanelCache();
  const first = new AbortController();
  const second = new AbortController();
  const reply = Promise.withResolvers<string[]>();
  const load = vi.fn(() => reply.promise);
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const departed = cache.load(scope, 'skills', first.signal, load);
    const reopened = cache.load(scope, 'skills', second.signal, load);
    first.abort();
    reply.resolve(['authoritative catalog']);
    await expect(departed).rejects.toMatchObject({ name: 'AbortError' });
    expect(await reopened).toEqual(['authoritative catalog']);
    expect(await cache.load(scope, 'skills', signal, load)).toEqual([
      'authoritative catalog',
    ]);
    expect(load).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 2_001);
    expect(cache.get(scope, 'skills')).toEqual(['authoritative catalog']);
    await Promise.all([
      cache.load(scope, 'skills', signal, load),
      cache.load(scope, 'skills', signal, load),
    ]);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it('coalesces detail requests for the same pin without caching private body text', async () => {
  const cache = new VocationalPanelCache();
  const read = vi.fn(async () => 'private detail');
  const detail = { detail: 'exact workflow pin' };
  await Promise.all([
    cache.load(scope, 'workflows', signal, read, detail),
    cache.load(scope, 'workflows', signal, read, detail),
  ]);
  expect(read).toHaveBeenCalledOnce();
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  await cache.load(scope, 'workflows', signal, read, detail);
  expect(read).toHaveBeenCalledTimes(2);
});

it('isolates a delayed catalog across employee and workspace switches', async () => {
  const cache = new VocationalPanelCache();
  const oldView = new AbortController();
  const held = Promise.withResolvers<string[]>();
  const old = cache.load(scope, 'skills', oldView.signal, () => held.promise);
  const replacement = {
    ...scope,
    workspaceId: 'another-workspace',
    employeeInstanceId: 'another-employee',
  };
  const current = await cache.load(replacement, 'skills', signal, async () => [
    'the selected employee',
  ]);
  const rejected = expect(old).rejects.toMatchObject({ name: 'AbortError' });
  oldView.abort();
  held.resolve(['the previous employee']);
  await rejected;
  expect(current).toEqual(['the selected employee']);
  expect(cache.get(replacement, 'skills')).toEqual(current);
  cache.reset();
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(replacement, 'skills')).toBeUndefined();
});

it('purges a denied workflow without carrying its private list on a late GET', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['allowed skills']);
  await cache.load(scope, 'workflows', signal, async () => [
    'private workflow',
  ]);
  const prior = Promise.withResolvers<string[]>();
  const load = cache.load(scope, 'workflows', signal, () => prior.promise, {
    revalidate: true,
  });
  const forbidden = new VocationalSkillRequestError(403);
  cache.readFailed(scope, 'workflows', forbidden);
  prior.resolve(['stale workflow']);
  await expect(load).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(panelReadRetryable(forbidden)).toBe(false);
});

it('retires the login and erases every category on 401', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['private skill']);
  await cache.load(scope, 'subagent', signal, async () => ['private plugin']);
  const unauthorized = new VocationalSkillRequestError(401);
  cache.readFailed(scope, 'subagent', unauthorized);
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(scope, 'subagent')).toBeUndefined();
  expect(cache.blocked(scope)).toBe(true);
  await expect(
    cache.load(scope, 'skills', signal, async () => []),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(panelReadRetryable(unauthorized)).toBe(false);
});

it('retires all read categories and employees of a workspace after its 403', async () => {
  const cache = new VocationalPanelCache();
  const colleague = { ...scope, employeeInstanceId: 'colleague' };
  await cache.load(scope, 'skills', signal, async () => ['private skill']);
  await cache.load(colleague, 'subagent', signal, async () => [
    'private plugin',
  ]);
  const forbidden = new VocationalSkillRequestError(403, 'workspace');
  cache.readFailed(scope, 'workflows', forbidden);
  expect(cache.get(scope, 'skills')).toBeUndefined();
  expect(cache.get(colleague, 'subagent')).toBeUndefined();
  expect(cache.blocked(colleague)).toBe(true);
  expect(panelReadRetryable(forbidden)).toBe(false);
});

it('evicts a withdrawn workflow across the employee threads without cancelling an authority reply', async () => {
  const cache = new VocationalPanelCache();
  const otherThread = { ...scope, threadId: 'other-thread' };
  const colleague = { ...scope, employeeInstanceId: 'colleague' };
  await cache.load(scope, 'workflows', signal, async () => ['withdrawn']);
  await cache.load(otherThread, 'workflows', signal, async () => ['withdrawn']);
  await cache.load(colleague, 'workflows', signal, async () => ['current']);
  const held = Promise.withResolvers<string[]>();
  const revalidate = cache.load(
    scope,
    'workflows',
    signal,
    () => held.promise,
    {
      revalidate: true,
    },
  );
  cache.forgetEmployeeResource(otherThread, 'workflows');
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  expect(cache.get(otherThread, 'workflows')).toBeUndefined();
  expect(cache.get(colleague, 'workflows')).toEqual(['current']);
  const denied = new VocationalSkillRequestError(403, 'workspace');
  held.reject(denied);
  await expect(revalidate).rejects.toBe(denied);
  expect(cache.get(colleague, 'workflows')).toBeUndefined();
});

it('discards an older successful list after another thread withdraws its detail', async () => {
  const cache = new VocationalPanelCache();
  const earlier = Promise.withResolvers<string[]>();
  const oldRead = cache.load(scope, 'workflows', signal, () => earlier.promise);
  cache.forgetEmployeeResource({ ...scope, threadId: 'next' }, 'workflows');
  const current = cache.load(scope, 'workflows', signal, async () => [
    'current',
  ]);
  await expect(current).resolves.toEqual(['current']);
  earlier.resolve(['withdrawn']);
  await expect(oldRead).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'workflows')).toEqual(['current']);
});

it('discards the same workflow detail across threads when another reader sees 404', async () => {
  const cache = new VocationalPanelCache();
  const otherThread = { ...scope, threadId: 'other-thread' };
  const detail = { detail: 'exact workflow pin' };
  const held = Promise.withResolvers<string>();
  const inFlight = cache.load(
    scope,
    'workflows',
    signal,
    () => held.promise,
    detail,
  );
  const discarded = expect(inFlight).rejects.toMatchObject({
    name: 'AbortError',
  });
  const notFound = new VocationalSkillRequestError(404);
  await expect(
    cache.load(
      otherThread,
      'workflows',
      signal,
      async () => {
        throw notFound;
      },
      detail,
    ),
  ).rejects.toBe(notFound);
  held.resolve('withdrawn private body');
  await discarded;
  const read = vi.fn(async () => 'current body');
  await expect(
    cache.load(scope, 'workflows', signal, read, detail),
  ).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(read).not.toHaveBeenCalled();
  await expect(
    cache.load(scope, 'workflows', signal, read, { detail: 'unrelated pin' }),
  ).resolves.toBe('current body');
});

it('classifies only transient transport failures as retryable', () => {
  expect(panelReadRetryable(new TypeError('network disconnected'))).toBe(true);
  expect(panelReadRetryable(new DOMException('deadline', 'TimeoutError'))).toBe(
    true,
  );
  for (const status of [408, 500, 503])
    expect(panelReadRetryable(new VocationalSkillRequestError(status))).toBe(
      true,
    );
  for (const status of [401, 403, 404, 409, 422])
    expect(panelReadRetryable(new VocationalSkillRequestError(status))).toBe(
      false,
    );
});
