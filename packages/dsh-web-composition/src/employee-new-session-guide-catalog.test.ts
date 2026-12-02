import { brandMediaRelease } from '@allrice/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { observeBrandMediaGrant } from './employee-brand-media';
import {
  canShowNewSessionGuide,
  newSessionGuidePages,
  watchGuideBrandMedia,
} from './employee-new-session-guide-catalog';
import {
  employeePluginDirectoryChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import type * as pluginDirectory from './employee-plugin-carrier-http';

vi.mock('./employee-brand-media', () => ({ observeBrandMediaGrant: vi.fn() }));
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

it('keeps the guide and derives panels from allowed capabilities in product order', () => {
  expect(newSessionGuidePages([], false, false)).toEqual(['guide']);
  expect(newSessionGuidePages([], true, false)).toEqual(['apps', 'guide']);
  expect(newSessionGuidePages([], false, true)).toEqual(['apps', 'guide']);
  expect(newSessionGuidePages([], true, true)).toEqual(['apps', 'guide']);
  const packs = [
    {
      id: 'test',
      releaseRevision: '1',
      title: '材料包',
      description: '',
      open: vi.fn(),
    },
  ];
  expect(newSessionGuidePages(packs, false, false)).toEqual([
    'industry',
    'guide',
  ]);
  expect(newSessionGuidePages(packs, true, true)).toEqual([
    'industry',
    'guide',
    'apps',
  ]);
});

it('requires a current installed grant and removes revoked or stale BrandMedia results', async () => {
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
  const window = new EventTarget();
  vi.stubGlobal('window', window);
  vi.stubGlobal('document', new EventTarget());
  const first = Promise.withResolvers<typeof grant>();
  const observer = Promise.withResolvers<void>();
  let revoke: (() => void) | undefined;
  vi.mocked(readEmployeePluginGrant)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(grant)
    .mockResolvedValueOnce({ ...grant, employee: undefined });
  vi.mocked(observeBrandMediaGrant).mockImplementation(
    (_scope, _signal, invalidate) => {
      revoke = invalidate;
      return observer.promise;
    },
  );
  const controller = new AbortController();
  const values: boolean[] = [];
  watchGuideBrandMedia(scope, controller.signal, (value) => values.push(value));
  window.dispatchEvent(
    new Event(
      employeePluginDirectoryChanged({ ...scope, employeeInstanceId: 'other' }),
    ),
  );
  expect(readEmployeePluginGrant).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event(employeePluginDirectoryChanged(scope)));
  first.resolve(grant);
  await vi.waitFor(() =>
    expect(observeBrandMediaGrant).toHaveBeenCalledTimes(1),
  );
  expect(values).toEqual([false, false]);
  observer.resolve();
  await vi.waitFor(() => expect(values.at(-1)).toBe(true));
  revoke!();
  expect(values.at(-1)).toBe(false);
  window.dispatchEvent(new Event(employeePluginDirectoryChanged(scope)));
  await vi.waitFor(() =>
    expect(readEmployeePluginGrant).toHaveBeenCalledTimes(3),
  );
  expect(observeBrandMediaGrant).toHaveBeenCalledTimes(1);
  controller.abort();
  window.dispatchEvent(new Event(employeePluginDirectoryChanged(scope)));
  expect(readEmployeePluginGrant).toHaveBeenCalledTimes(3);
});
