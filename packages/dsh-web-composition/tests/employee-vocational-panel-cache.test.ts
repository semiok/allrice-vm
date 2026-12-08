import { expect, it } from 'vitest';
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
  const load = cache.load(scope, 'skills', signal, () => prior.promise);
  cache.invalidate('skills');
  expect(cache.get(scope, 'skills')).toBeUndefined();
  prior.resolve(['stale']);
  await expect(load).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'skills')).toBeUndefined();
  await cache.load(scope, 'skills', signal, async () => ['after write']);
  expect(cache.get(scope, 'skills')).toEqual(['after write']);
});

it('purges a denied workflow without carrying its private list on a late GET', async () => {
  const cache = new VocationalPanelCache();
  await cache.load(scope, 'skills', signal, async () => ['allowed skills']);
  await cache.load(scope, 'workflows', signal, async () => [
    'private workflow',
  ]);
  const prior = Promise.withResolvers<string[]>();
  const load = cache.load(scope, 'workflows', signal, () => prior.promise);
  const forbidden = new VocationalSkillRequestError(403);
  cache.readFailed(scope, 'workflows', forbidden);
  prior.resolve(['stale workflow']);
  await expect(load).rejects.toMatchObject({ name: 'AbortError' });
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  expect(cache.get(scope, 'skills')).toEqual(['allowed skills']);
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
  const revalidate = cache.load(scope, 'workflows', signal, () => held.promise);
  cache.forgetEmployeeResource(otherThread, 'workflows');
  expect(cache.get(scope, 'workflows')).toBeUndefined();
  expect(cache.get(otherThread, 'workflows')).toBeUndefined();
  expect(cache.get(colleague, 'workflows')).toEqual(['current']);
  const denied = new VocationalSkillRequestError(403, 'workspace');
  held.reject(denied);
  await expect(revalidate).rejects.toBe(denied);
  expect(cache.get(colleague, 'workflows')).toBeUndefined();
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
