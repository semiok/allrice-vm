import {
  brandMediaModule,
  brandMediaRelease,
  MATERIALS_SCIENCE_PACK_ID,
} from '@allrice/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { observeBrandMediaGrant } from './employee-brand-media';
import { readBrandMediaBindingShelf } from './employee-brand-media-shelf';
import {
  canShowNewSessionGuide,
  createGuideCatalogCache,
  draftGuideCatalogState,
  emptyGuideCatalog,
  newSessionGuidePages,
  watchGuideBrandMedia,
} from './employee-new-session-guide-catalog';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import type * as pluginDirectory from './employee-plugin-carrier-http';

vi.mock('./employee-brand-media', () => ({ observeBrandMediaGrant: vi.fn() }));
vi.mock('./employee-brand-media-shelf', () => ({
  readBrandMediaBindingShelf: vi.fn(),
}));
vi.mock('./employee-plugin-carrier-http', async (load) => ({
  ...(await load<typeof pluginDirectory>()),
  readEmployeePluginGrant: vi.fn(),
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

const blank = {
  openState: 'open',
  blank: true,
  running: false,
  promptAttempted: false,
} as const;

it('shows the guide only before the first turn of the open native session', () => {
  expect(canShowNewSessionGuide(blank, { phase: 'plain' }, false)).toBe(true);
  expect(canShowNewSessionGuide(blank, { phase: 'claimed' }, false)).toBe(true);
  expect(canShowNewSessionGuide(blank, { phase: 'submitting' }, false)).toBe(
    false,
  );
  expect(canShowNewSessionGuide(blank, { phase: 'adjudicating' }, false)).toBe(
    false,
  );
  expect(canShowNewSessionGuide(blank, { phase: 'plain' }, true)).toBe(false);
  for (const state of [
    { blank: false },
    { running: true },
    { promptAttempted: true },
  ]) {
    expect(
      canShowNewSessionGuide({ ...blank, ...state }, { phase: 'plain' }, false),
    ).toBe(false);
  }
});

const packs = [
  {
    id: MATERIALS_SCIENCE_PACK_ID,
    releaseRevision: '1',
    title: '材料包',
    description: '',
    entries: () => [],
    confirmEntry: vi.fn(),
  },
];

it.each([
  { industry: [], installed: false, pages: ['guide'] },
  { industry: packs, installed: false, pages: ['industry', 'guide'] },
  { industry: [], installed: true, pages: ['apps', 'guide'] },
  { industry: packs, installed: true, pages: ['industry', 'apps', 'guide'] },
])(
  'projects the four independent card combinations: $pages',
  ({ industry, installed, pages }) => {
    expect(newSessionGuidePages(industry, installed)).toEqual(pages);
  },
);

it('uses installation for the card and the live scoped BrandMedia grant for actions', async () => {
  const scope = {
    organizationId: 'org',
    workspaceId: 'space',
    personId: 'viewer',
    employeeInstanceId: 'employee',
    threadId: 'thread',
  };
  const grant = {
    release: brandMediaRelease,
    revision: 1,
    employee: { revision: 1, versionId: 'version' },
  };
  const requestAnimationFrame = vi
    .fn<(callback: FrameRequestCallback) => number>()
    .mockReturnValue(1);
  const window = Object.assign(new EventTarget(), {
    requestAnimationFrame,
    cancelAnimationFrame: vi.fn(),
  });
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', new EventTarget());
  function bindings(employeeId?: string) {
    return new Map(
      ['employee', 'other'].map((instanceId) => [
        instanceId,
        {
          descriptor: brandMediaModule,
          binding:
            instanceId === employeeId
              ? {
                  organizationId: scope.organizationId,
                  workspaceId: scope.workspaceId,
                  ownerId: scope.personId,
                  instanceId,
                  release: brandMediaRelease,
                  revision: 1,
                  enabledAt: '2026-12-13T12:00:00.000Z',
                  revokedAt: null,
                }
              : null,
          available: instanceId !== employeeId,
          enabled: instanceId === employeeId,
        },
      ]),
    );
  }
  const first = Promise.withResolvers<ReturnType<typeof bindings>>();
  const observer = Promise.withResolvers<void>();
  const nextObserver = Promise.withResolvers<void>();
  let revoke: (() => void) | undefined;
  vi.mocked(readBrandMediaBindingShelf)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(bindings('employee'))
    .mockResolvedValueOnce(bindings('employee'))
    .mockResolvedValueOnce(bindings('other'))
    .mockResolvedValueOnce(bindings());
  vi.mocked(readEmployeePluginGrant)
    .mockResolvedValueOnce(grant)
    .mockResolvedValueOnce(grant);
  vi.mocked(observeBrandMediaGrant)
    .mockImplementationOnce((_scope, _signal, invalidate) => {
      revoke = invalidate;
      return observer.promise;
    })
    .mockImplementationOnce((_scope, _signal, invalidate) => {
      revoke = invalidate;
      return nextObserver.promise;
    });
  const controller = new AbortController();
  const installed: boolean[] = [];
  const allowed: boolean[] = [];
  watchGuideBrandMedia(
    scope,
    'login',
    { getIds: () => ['other'], subscribe: () => () => {} },
    controller.signal,
    (value) => installed.push(value),
    (value) => allowed.push(value),
  );
  window.dispatchEvent(
    new Event(
      employeePluginGrantChanged({ ...scope, employeeInstanceId: 'other' }),
    ),
  );
  expect(readBrandMediaBindingShelf).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event(employeePluginGrantChanged(scope)));
  first.resolve(bindings());
  await vi.waitFor(() =>
    expect(observeBrandMediaGrant).toHaveBeenCalledTimes(1),
  );
  expect(observeBrandMediaGrant).toHaveBeenCalledWith(
    expect.objectContaining({ loginSessionId: 'login' }),
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(installed).toEqual([true]);
  expect(allowed).toEqual([false, false]);
  observer.resolve();
  await Promise.resolve();
  revoke!();
  requestAnimationFrame.mock.lastCall?.[0](0);
  expect(allowed).not.toContain(true);
  window.dispatchEvent(new Event(employeePluginGrantChanged(scope)));
  await vi.waitFor(() =>
    expect(observeBrandMediaGrant).toHaveBeenCalledTimes(2),
  );
  nextObserver.resolve();
  await Promise.resolve();
  requestAnimationFrame.mock.lastCall?.[0](0);
  expect(allowed.at(-1)).toBe(true);
  revoke!();
  expect(allowed.at(-1)).toBe(false);
  window.dispatchEvent(new Event(employeePluginDirectoryChanged));
  await vi.waitFor(() => expect(installed).toEqual([true, true, true]));
  expect(readBrandMediaBindingShelf).toHaveBeenCalledTimes(4);
  expect(readEmployeePluginGrant).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event(employeePluginGrantChanged(scope)));
  await vi.waitFor(() => expect(installed.at(-1)).toBe(false));
  expect(observeBrandMediaGrant).toHaveBeenCalledTimes(2);
  controller.abort();
  window.dispatchEvent(new Event(employeePluginGrantChanged(scope)));
  expect(readBrandMediaBindingShelf).toHaveBeenCalledTimes(5);
});

it('keeps a warm guide catalog across views and rejects an old employee grant', () => {
  const authority = new AbortController();
  const otherAuthority = new AbortController();
  const scope = {
    organizationId: 'org',
    personId: 'viewer',
    workspaceId: 'workspace',
    employeeInstanceId: 'employee',
    threadId: 'thread',
  };
  const watch = vi.fn<Parameters<typeof createGuideCatalogCache>[0]>();
  const cache = createGuideCatalogCache(watch);
  cache.watch('login/employee/v1', authority.signal, scope);
  const update = watch.mock.calls[0]![2];
  update({ brandInstalled: true, brandMedia: true });
  cache.watch('login/employee/v1', authority.signal, scope);
  expect(watch).toHaveBeenCalledOnce();
  expect(cache.get('login/employee/v1', authority.signal)).toMatchObject({
    brandMedia: true,
  });
  expect(cache.get('login/employee/v1', otherAuthority.signal)).toMatchObject({
    brandMedia: false,
  });
  authority.abort();
  cache.watch('login/employee/v2', otherAuthority.signal, scope);
  update({ brandMedia: true });
  expect(cache.get('login/employee/v2', otherAuthority.signal)).toMatchObject({
    brandMedia: false,
  });
  expect(watch).toHaveBeenCalledTimes(2);
  cache.dispose();
});

it('keeps a cold draft on its skeleton until all card sources settle', () => {
  const appsReady = {
    ...emptyGuideCatalog,
    brandStatus: 'ready',
    teamStatus: 'ready',
    subagentStatus: 'ready',
  } as const;
  expect(draftGuideCatalogState(appsReady)).toBe('loading');
  expect(
    draftGuideCatalogState({ ...appsReady, industryStatus: 'ready' }),
  ).toBe('empty');
  expect(
    draftGuideCatalogState({ ...appsReady, industryStatus: 'denied' }),
  ).toBe('denied');
  expect(
    draftGuideCatalogState({ ...appsReady, industryStatus: 'unavailable' }),
  ).toBe('unavailable');
  expect(
    draftGuideCatalogState({
      ...appsReady,
      teamInstalled: true,
      industry: packs,
      industryStatus: 'ready',
    }),
  ).toBe('ready');
});
