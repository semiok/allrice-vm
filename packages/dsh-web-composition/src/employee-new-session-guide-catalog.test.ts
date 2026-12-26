import {
  brandMediaModule,
  brandMediaRelease,
  MATERIALS_SCIENCE_PACK_ID,
  materialsSciencePackRelease,
  type MeIndustryPacksResponse,
} from '@allrice/contracts';
import { createWorkbenchQueryDocument } from '@allrice/ui/workbench';
import { afterEach, expect, it, vi } from 'vitest';
import { observeBrandMediaGrant } from './employee-brand-media';
import { readBrandMediaBindingShelf } from './employee-brand-media-shelf';
import {
  canShowNewSessionGuide,
  createGuideCatalogCache,
  newSessionGuidePages,
  watchGuideBrandMedia,
  createGuideIndustryCatalog,
} from './employee-new-session-guide-catalog';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import type * as pluginDirectory from './employee-plugin-carrier-http';
import { readIndustryPackCatalog } from './employee-science-pack-http';
import type * as industryCatalog from './employee-science-pack-http';

vi.mock('./employee-brand-media', () => ({ observeBrandMediaGrant: vi.fn() }));
vi.mock('./employee-brand-media-shelf', () => ({
  readBrandMediaBindingShelf: vi.fn(),
}));
vi.mock('./employee-plugin-carrier-http', async (load) => ({
  ...(await load<typeof pluginDirectory>()),
  readEmployeePluginGrant: vi.fn(),
}));

vi.mock('./employee-science-pack-http', async (load) => ({
  ...(await load<typeof industryCatalog>()),
  readIndustryPackCatalog: vi.fn(),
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

it('projects even an unwatched employee from one workspace prefetch and rejects stale versions', async () => {
  const scope = {
    organizationId: 'org',
    personId: 'viewer',
    workspaceId: 'space',
  };
  const owner = new AbortController();
  const queries = createWorkbenchQueryDocument(
    {
      documentGeneration: 'guide-test',
      organizationId: scope.organizationId,
      personId: scope.personId,
    },
    owner.signal,
  );
  const query = queries.openWorkspaceScope(
    { workspaceId: scope.workspaceId, moduleId: 'guide' },
    owner.signal,
  );
  const industry = createGuideIndustryCatalog();
  const watchPlugins = vi.fn();
  const cache = createGuideCatalogCache(watchPlugins, industry);
  const release = materialsSciencePackRelease;
  const response: MeIndustryPacksResponse = {
    organizationId: scope.organizationId,
    viewerId: scope.personId,
    workspaceId: scope.workspaceId,
    packs: [
      {
        packId: release.packId,
        displayName: release.displayName,
        shortName: release.shortName,
        description: release.description,
        contentVersion: release.contentVersion,
        contractVersion: release.contractVersion,
        releaseDigest: release.releaseDigest,
        memoryTierMiB: release.defaultMemoryTierMiB,
        revision: 1,
        volumeHealth: 'mounted',
        volumes: [...release.volumes],
        catalog: release.catalog,
        employees: [
          {
            instanceId: 'employee-49',
            enabled: true,
            optedOut: false,
            bindingRevision: 1,
            revokedAt: null,
          },
        ],
        canManage: false,
      },
    ],
  };
  const read = vi.mocked(readIndustryPackCatalog);
  const stale = Promise.withResolvers<MeIndustryPacksResponse>();
  const refreshed = Promise.withResolvers<MeIndustryPacksResponse>();
  read
    .mockResolvedValueOnce(response)
    .mockReturnValueOnce(stale.promise)
    .mockReturnValueOnce(refreshed.promise);
  const versions = new Map(
    Array.from({ length: 50 }, (_, index) => [`employee-${index}`, 'v1']),
  );
  const target = {
    ...scope,
    employeeInstanceId: 'employee-49',
    employeeVersionId: 'v1',
  };
  const allowed = () => cache.get('employee/v1', owner.signal, target).industry;
  try {
    industry.setWorkspace({ scope, query, versions, rosterKey: 'first' });
    await vi.waitFor(() =>
      expect(allowed().map(({ id }) => id)).toEqual([release.packId]),
    );
    expect(
      cache.get('another/v1', owner.signal, {
        ...target,
        employeeInstanceId: 'employee-0',
      }).industry,
    ).toEqual([]);
    expect(watchPlugins).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledOnce();
    const current = allowed();
    const background = industry.refresh()?.catch(() => {});
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(allowed()).toBe(current);
    const pack = response.packs[0]!;
    industry.invalidate({
      scope,
      receipt: {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        viewerId: scope.personId,
        packId: pack.packId,
        revision: pack.revision,
        employees: pack.employees.map((employee) => ({
          ...employee,
          enabled: false,
        })),
      },
    });
    expect(allowed()).toEqual([]);
    read.mockReset();
    read.mockRejectedValueOnce(new Error('Temporary catalog error'));
    await expect(industry.refreshPending()).rejects.toThrow(
      'Temporary catalog error',
    );
    expect(allowed()).toEqual([]);
    read.mockResolvedValueOnce({ ...response, packs: [] });
    await industry.refreshPending();
    expect(read).toHaveBeenCalledTimes(2);
    expect(allowed()).toEqual([]);
    read.mockReturnValueOnce(refreshed.promise);
    const changed = new Map(versions).set(target.employeeInstanceId, 'v2');
    industry.setWorkspace({
      scope,
      query,
      versions: changed,
      rosterKey: 'second',
    });
    const nextAuthority = new AbortController();
    const updated = () =>
      cache.get('employee/v2', nextAuthority.signal, {
        ...target,
        employeeVersionId: 'v2',
      }).industry;
    expect(updated()).toEqual([]);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    stale.resolve(response);
    await background;
    expect(updated()).toEqual([]);
    refreshed.resolve({ ...response, packs: [] });
    await vi.waitFor(() => expect(allowed()).toEqual([]));
    expect(updated()).toEqual([]);
    owner.abort();
    expect(allowed()).toEqual([]);
    expect(updated()).toEqual([]);
  } finally {
    owner.abort();
    industry.setWorkspace(undefined);
    cache.dispose();
  }
});
