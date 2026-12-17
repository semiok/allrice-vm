import { brandMediaRelease, type IndustryPackId } from '@allrice/contracts';
import {
  scienceGuideEntries,
  type ScienceGuideEntry,
} from './employee-vocational-industry';
import type { EmployeeApplicationPluginView } from '@allrice/contracts/employee-application-plugin';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
import type { EmployeeAccountActiveRoot } from './employee-account-workbench';
import { observeBrandMediaGrant } from './employee-brand-media';
import { readBrandMediaBindingShelf } from './employee-brand-media-shelf';
import { sameEmployeePluginGrant } from './employee-plugin-carrier-authority';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
  readEmployeePluginGrant,
} from './employee-plugin-carrier-http';
import type { EmployeePluginScope } from './employee-plugin-carrier-authority';
import {
  readScopedIndustryPacks,
  subscribeIndustryPackChanges,
} from './employee-science-pack-http';
import {
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import type { teamTaskPluginClient } from './employee-team-task-plugin-http';
import { panelReadDenied } from './employee-vocational-panel-cache';

type InputDock = PropsRuntime<'conversation.input.dock'>;

export function canShowNewSessionGuide(
  session: Pick<
    InputDock['session'],
    'openState' | 'blank' | 'running' | 'promptAttempted'
  >,
  input: Pick<InputDock['input'], 'phase'>,
  hasTargets: boolean,
) {
  return (
    session.openState === 'open' &&
    session.blank &&
    !session.running &&
    !session.promptAttempted &&
    !hasTargets &&
    input.phase !== 'adjudicating' &&
    input.phase !== 'submitting'
  );
}

export type NewSessionGuidePage = 'industry' | 'apps' | 'guide';

export interface IndustryPackGuide {
  readonly id: IndustryPackId;
  readonly releaseRevision: string;
  readonly title: string;
  readonly description: string;
  entries(): readonly ScienceGuideEntry[];
  /** Recheck the same catalog release and member before touching a draft. */
  confirmEntry(id: string, signal: AbortSignal): Promise<string | undefined>;
}

type WatchCapability<T> = (
  scope: VocationalSkillScope,
  signal: AbortSignal,
  publish: (value: T, status?: GuideReadStatus) => void,
) => void;
export type GuideReadStatus = 'ready' | 'denied' | 'unavailable';

/** Provider values represent only confirmed grants for this exact scope.
 * A provider clears a revoked or uncertain grant before rereading. */
export interface NewSessionGuideSources {
  readonly teamTasks?: {
    watch(
      root: EmployeeAccountActiveRoot,
      signal: AbortSignal,
      publish: (available: boolean) => void,
    ): void;
    verify(
      root: EmployeeAccountActiveRoot,
      signal: AbortSignal,
    ): Promise<boolean | undefined>;
  };
  readonly brandEmployees: {
    getIds(scope: VocationalSkillScope): readonly string[];
    subscribe(listener: () => void): () => void;
  };
  readonly watchIndustry: WatchCapability<readonly IndustryPackGuide[]>;
  readonly loginSessionId: string;
}

export function newSessionGuidePages(
  industry: readonly IndustryPackGuide[],
  appsInstalled: boolean,
): NewSessionGuidePage[] {
  const pages: NewSessionGuidePage[] = [];
  if (industry.length > 0) pages.push('industry');
  if (appsInstalled) pages.push('apps');
  return [...pages, 'guide'];
}

export function watchGuideBrandMedia(
  scope: VocationalSkillScope,
  loginSessionId: string,
  employees: NewSessionGuideSources['brandEmployees'],
  signal: AbortSignal,
  installed: (value: boolean, status?: GuideReadStatus) => void,
  allowed: (value: boolean) => void,
  selected?: {
    current(): EmployeePluginScope | undefined;
    subscribe(listener: () => void): () => void;
  },
) {
  if (signal.aborted) return;
  function readRoster() {
    return [
      ...new Set([scope.employeeInstanceId, ...employees.getIds(scope)]),
    ].sort();
  }
  let roster = readRoster();
  let reading: AbortController | undefined;
  let grantRead: AbortController | undefined;
  let enabled = false;
  let selectedThread = selected?.current()?.threadId;
  function clearGrant() {
    grantRead?.abort();
    allowed(false);
  }
  async function refresh() {
    if (signal.aborted) return;
    reading?.abort();
    reading = new AbortController();
    const attempt = AbortSignal.any([signal, reading.signal]);
    enabled = false;
    clearGrant();
    const bindings = await readBrandMediaBindingShelf(
      { ...scope, loginSessionId },
      roster,
      attempt,
    ).catch((error) => {
      if (!attempt.aborted)
        installed(false, panelReadDenied(error) ? 'denied' : 'unavailable');
      return undefined;
    });
    if (attempt.aborted) return;
    if (!bindings) return;
    installed(
      [...bindings.values()].some(({ binding }) => !!binding),
      'ready',
    );
    enabled = bindings.get(scope.employeeInstanceId)?.enabled === true;
    void refreshGrant();
  }
  async function refreshGrant() {
    const target = selected
      ? selected.current()
      : scope.threadId && { ...scope, threadId: scope.threadId };
    if (!enabled || !target || signal.aborted) return;
    grantRead = new AbortController();
    const attempt = AbortSignal.any([signal, grantRead.signal]);
    try {
      const grant = await readEmployeePluginGrant(
        target,
        brandMediaRelease.moduleId,
        attempt,
        loginSessionId,
      );
      if (
        attempt.aborted ||
        !grant?.employee ||
        !sameEmployeePluginGrant(grant, {
          ...grant,
          release: brandMediaRelease,
        })
      )
        return;
      let revoked = false;
      await observeBrandMediaGrant(
        { scope: target, grant, signal: attempt, loginSessionId },
        attempt,
        () => {
          revoked = true;
          if (!attempt.aborted) allowed(false);
        },
      );
      if (attempt.aborted || revoked) return;
      // A ready frame can be followed by EOF while the browser is preparing
      // the guide's next paint. Keep the action hidden until that frame.
      const frame = window.requestAnimationFrame(() => {
        attempt.removeEventListener('abort', cancelPaint);
        if (!attempt.aborted && !revoked) allowed(true);
      });
      function cancelPaint() {
        window.cancelAnimationFrame(frame);
      }
      attempt.addEventListener('abort', cancelPaint, { once: true });
    } catch {
      if (!attempt.aborted) allowed(false);
    }
  }
  const stop = employees.subscribe(() => {
    const next = readRoster();
    if (next.join() === roster.join()) return;
    roster = next;
    installed(false);
    void refresh();
  });
  signal.addEventListener('abort', stop, { once: true });
  const stopSelection = selected?.subscribe(() => {
    const next = selected.current()?.threadId;
    if (next === selectedThread) return;
    selectedThread = next;
    clearGrant();
    void refreshGrant();
  });
  if (stopSelection)
    signal.addEventListener('abort', stopSelection, { once: true });
  window.addEventListener(employeePluginGrantChanged(scope), refresh, {
    signal,
  });
  window.addEventListener(employeePluginDirectoryChanged, refresh, { signal });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (!document.hidden) void refresh();
    },
    { signal },
  );
  void refresh();
}

export function canUseGuidePlugin(
  plugin: EmployeeApplicationPluginView,
  employeeInstanceId: string,
) {
  return (
    plugin.installed &&
    plugin.enabledEmployeeIds.includes(employeeInstanceId.toLowerCase())
  );
}

export type GuideVisibility = {
  current(): boolean;
  subscribe(listener: () => void): () => void;
};

export function watchGuidePluginInstallation(
  client: typeof teamTaskPluginClient,
  scope: VocationalSkillScope,
  signal: AbortSignal,
  publish: (
    installed: boolean,
    allowed: boolean,
    status?: GuideReadStatus,
  ) => void,
  visibility: GuideVisibility,
  watchWorkspace = true,
) {
  if (signal.aborted) return;
  let reading: AbortController | undefined;
  let stale = true;
  let installed = false;
  let settled = false;
  async function refresh() {
    if (signal.aborted || !stale || !visibility.current()) return;
    stale = false;
    const controller = new AbortController();
    reading = controller;
    const attempt = AbortSignal.any([signal, controller.signal]);
    try {
      const plugin = await client.request(scope, attempt);
      if (!attempt.aborted) {
        installed = plugin.installed;
        settled = true;
        publish(
          installed,
          canUseGuidePlugin(plugin, scope.employeeInstanceId),
          'ready',
        );
      }
    } catch (error) {
      if (attempt.aborted) return;
      if (
        error instanceof VocationalSkillRequestError &&
        [401, 403, 404].includes(error.status)
      ) {
        installed = false;
        settled = true;
        publish(false, false, 'denied');
      } else {
        stale = true;
        if (!settled) publish(false, false, 'unavailable');
      }
    } finally {
      if (reading === controller) reading = undefined;
    }
  }
  function invalidate() {
    reading?.abort();
    stale = true;
    publish(installed, false);
    void refresh();
  }
  const stop = client.watch(scope, invalidate, watchWorkspace);
  const off = visibility.subscribe(() => {
    if (visibility.current()) void refresh();
  });
  signal.addEventListener('abort', stop, { once: true });
  signal.addEventListener('abort', off, { once: true });
  document.addEventListener(
    'visibilitychange',
    () => {
      if (!document.hidden) invalidate();
    },
    { signal },
  );
  void refresh();
}

export function watchGuideIndustry(
  scope: VocationalSkillScope,
  signal: AbortSignal,
  publish: (
    packs: readonly IndustryPackGuide[],
    status?: GuideReadStatus,
  ) => void,
  view: GuideVisibility,
) {
  let reading: AbortController | undefined;
  let stale = true;
  let settled = false;
  function readEnabled(
    packs: Awaited<ReturnType<typeof readScopedIndustryPacks>>['packs'],
  ) {
    return packs.filter(({ employees }) =>
      employees.some(
        (employee) =>
          employee.instanceId.toLowerCase() ===
            scope.employeeInstanceId.toLowerCase() && employee.enabled,
      ),
    );
  }
  async function refresh() {
    if (signal.aborted || !view.current()) return;
    stale = false;
    reading?.abort();
    const controller = new AbortController();
    reading = controller;
    const attempt = AbortSignal.any([signal, controller.signal]);
    try {
      const { packs } = await readScopedIndustryPacks(scope, attempt);
      if (attempt.aborted || !view.current()) return;
      settled = true;
      publish(
        readEnabled(packs).map((pack) => ({
          id: pack.packId,
          releaseRevision: pack.releaseDigest,
          title: pack.displayName,
          description: pack.description,
          entries: () => scienceGuideEntries(pack, scope.employeeInstanceId),
          async confirmEntry(id, caller) {
            const active = AbortSignal.any([signal, caller]);
            try {
              const { packs: latest } = await readScopedIndustryPacks(
                scope,
                active,
                { bypassCache: true },
              );
              const enabled = readEnabled(latest).find(
                (item) =>
                  item.packId === pack.packId &&
                  item.releaseDigest === pack.releaseDigest,
              );
              if (active.aborted) return;
              if (enabled)
                return scienceGuideEntries(
                  enabled,
                  scope.employeeInstanceId,
                ).find((entry) => entry.id === id)?.prompt;
              if (!active.aborted) {
                publish([]);
                void refresh();
              }
            } catch {
              if (!active.aborted) publish([]);
            }
            return undefined;
          },
        })),
        'ready',
      );
    } catch (error) {
      if (!attempt.aborted) {
        if (panelReadDenied(error)) {
          settled = true;
          publish([], 'denied');
        } else {
          stale = true;
          if (!settled) publish([], 'unavailable');
        }
      }
    } finally {
      if (reading === controller) reading = undefined;
    }
  }
  subscribeIndustryPackChanges(() => {
    reading?.abort();
    stale = true;
    publish([]);
    // The existing document listeners invalidate the shared cache in this event.
    queueMicrotask(refresh);
  }, signal);
  document.addEventListener(
    'visibilitychange',
    () => {
      if (!document.hidden) void refresh();
    },
    { signal },
  );
  const off = view.subscribe(() => {
    if (stale && view.current()) void refresh();
    else if (!view.current() && reading) {
      stale = true;
      reading.abort();
      reading = undefined;
    }
  });
  signal.addEventListener('abort', off, { once: true });
  void refresh();
}

export type GuideCatalog = Readonly<{
  industry: readonly IndustryPackGuide[];
  industryStatus?: GuideReadStatus;
  brandInstalled?: boolean;
  brandStatus?: GuideReadStatus;
  brandMedia: boolean;
  teamInstalled?: boolean;
  teamAllowed: boolean;
  teamStatus?: GuideReadStatus;
  subagentInstalled?: boolean;
  subagentStatus?: GuideReadStatus;
  subagentAllowed: boolean;
}>;

export const emptyGuideCatalog: GuideCatalog = {
  industry: [],
  brandMedia: false,
  teamAllowed: false,
  subagentAllowed: false,
};

export function draftGuideCatalogState(catalog: GuideCatalog) {
  const status = [
    catalog.industryStatus,
    catalog.brandStatus,
    catalog.teamStatus,
    catalog.subagentStatus,
  ];
  if (status.some((value) => value === undefined)) return 'loading';
  if (status.includes('unavailable')) return 'unavailable';
  if (status.includes('denied')) return 'denied';
  return catalog.industry.length ||
    catalog.brandInstalled ||
    catalog.teamInstalled ||
    catalog.subagentInstalled
    ? 'ready'
    : 'empty';
}

/** Owned by the signed-in document. Watch each occupied employee scope once,
 * publishing warm data across blank views and revalidating on existing grant,
 * roster, and visibility signals. */
export function createGuideCatalogCache(
  watch: (
    scope: VocationalSkillScope,
    signal: AbortSignal,
    update: (patch: Partial<GuideCatalog>) => void,
    visibility: GuideVisibility,
  ) => void,
) {
  type Entry = {
    authority: AbortSignal;
    stop: AbortController;
    catalog: GuideCatalog;
    views: number;
    visibilityListeners: Set<() => void>;
  };
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  function enter(entry: Entry) {
    if (++entry.views === 1)
      entry.visibilityListeners.forEach((listener) => listener());
  }
  return {
    get(key: string | undefined, authority: AbortSignal | undefined) {
      const entry = key && entries.get(key);
      return entry && entry.authority === authority && !entry.authority.aborted
        ? entry.catalog
        : emptyGuideCatalog;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    watch(key: string, authority: AbortSignal, scope: VocationalSkillScope) {
      if (authority.aborted) return;
      const existing = entries.get(key);
      if (existing?.authority === authority) {
        entries.delete(key);
        entries.set(key, existing);
        enter(existing);
        return () => {
          existing.views--;
        };
      }
      existing?.stop.abort();
      if (entries.size >= 8) entries.values().next().value?.stop.abort();
      const stop = new AbortController();
      const signal = AbortSignal.any([authority, stop.signal]);
      const current: Entry = {
        authority,
        stop,
        catalog: emptyGuideCatalog,
        views: 1,
        visibilityListeners: new Set(),
      };
      entries.set(key, current);
      signal.addEventListener(
        'abort',
        () => {
          if (entries.get(key) === current) entries.delete(key);
          notify();
        },
        { once: true },
      );
      watch(
        scope,
        signal,
        (patch) => {
          if (signal.aborted) return;
          current.catalog = { ...current.catalog, ...patch };
          notify();
        },
        {
          current: () => current.views > 0,
          subscribe(listener) {
            current.visibilityListeners.add(listener);
            return () => current.visibilityListeners.delete(listener);
          },
        },
      );
      return () => {
        current.views--;
      };
    },
    dispose() {
      for (const entry of entries.values()) entry.stop.abort();
      listeners.clear();
    },
  };
}
