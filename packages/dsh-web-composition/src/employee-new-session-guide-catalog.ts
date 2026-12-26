import {
  brandMediaRelease,
  type IndustryPackId,
  type MeIndustryPackView,
} from '@allrice/contracts';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import {
  scienceGuideEntries,
  type ScienceGuideEntry,
} from './employee-vocational-industry';
import type { EmployeeApplicationPluginView } from '@allrice/contracts/employee-application-plugin';
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client';
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots';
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
  readIndustryPackCatalog,
  readScopedIndustryPacks,
  type ConfirmedIndustryPackChange,
  type SciencePackWorkspaceScope,
} from './employee-science-pack-http';
import {
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import type { subagentPluginClient } from './employee-subagent-plugin-http';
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

export type GuideReadStatus = 'ready' | 'denied' | 'unavailable';

export interface NewSessionGuideSources {
  readonly brandEmployees?: {
    getIds(scope: VocationalSkillScope): readonly string[];
    subscribe(listener: () => void): () => void;
  };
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
  employees: NonNullable<NewSessionGuideSources['brandEmployees']>,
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
  client: typeof subagentPluginClient,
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
        publish(false, false, 'denied');
      } else {
        stale = true;
        publish(false, false, 'unavailable');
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

export interface GuideIndustryWorkspace {
  readonly scope: SciencePackWorkspaceScope;
  readonly query: WorkbenchQueryScope;
  readonly versions: ReadonlyMap<string, string>;
  readonly rosterKey: string;
}

type WorkspacePacks = {
  readonly versions: ReadonlyMap<string, string>;
  readonly packs: readonly MeIndustryPackView[];
};

/** One read of the employee enablement matrix for the admitted workspace. */
export function createGuideIndustryCatalog() {
  const resource = 'catalog';
  let workspace: GuideIndustryWorkspace | undefined;
  let unsubscribe: (() => void) | undefined;
  let readRevision = 0;
  let refreshNeeded = false;
  let refreshing: Promise<WorkspacePacks | undefined> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());

  function fetchCatalog() {
    if (!workspace || workspace.query.signal.aborted) return;
    const { query, scope, versions } = workspace;
    return query.fetch<WorkspacePacks>({
      resource,
      staleTime: Infinity,
      gcTime: Infinity,
      async read(signal) {
        try {
          const { packs } = await readIndustryPackCatalog(
            scope,
            signal,
            undefined,
            false,
          );
          return { versions, packs };
        } catch (error) {
          if (panelReadDenied(error) && !signal.aborted)
            return { versions, packs: [] };
          throw error;
        }
      },
    });
  }

  function ensure() {
    const query = workspace?.query;
    if (!query || query.signal.aborted) return;
    if (!refreshNeeded) return fetchCatalog();
    if (refreshing) return refreshing;
    const revision = readRevision;
    const read = (async () => {
      await query.revalidateResource(resource, { refetchType: 'none' });
      if (revision !== readRevision || query.signal.aborted) return;
      const data = await fetchCatalog();
      if (revision === readRevision && data) refreshNeeded = false;
      return data;
    })().finally(() => {
      if (refreshing === read) refreshing = undefined;
    });
    refreshing = read;
    return read;
  }

  function invalidate(change?: ConfirmedIndustryPackChange) {
    if (!workspace || workspace.query.signal.aborted) return;
    const { query, scope } = workspace;
    if (
      change &&
      (change.scope.loginSessionId !== scope.loginSessionId ||
        change.scope.workspaceId !== scope.workspaceId ||
        change.scope.organizationId !== scope.organizationId ||
        change.scope.personId !== scope.personId)
    )
      return;
    readRevision++;
    refreshNeeded = true;
    refreshing = undefined;
    void query.cancel(resource).catch(() => {});
    const current = query.getData<WorkspacePacks>(resource);
    if (!change || !current) {
      query.clearData(resource);
      return;
    }
    const { receipt } = change;
    // The confirmed write carries the complete matrix for this pack. Keep
    // unrelated packs visible while the workspace directory is revalidated.
    const packs = current.packs.flatMap((pack) => {
      if (pack.packId !== receipt.packId) return [pack];
      if (pack.revision !== receipt.revision) return [];
      const previous = new Map(
        pack.employees.map((employee) => [employee.instanceId, employee]),
      );
      return [
        {
          ...pack,
          employees: receipt.employees.map((employee) => {
            const before = previous.get(employee.instanceId);
            return before &&
              (before.bindingRevision ?? 0) > (employee.bindingRevision ?? 0)
              ? before
              : employee;
          }),
        },
      ];
    });
    void query.setData(resource, { ...current, packs }).catch(() => {});
  }

  function refresh(clear = false) {
    if (clear) invalidate();
    else refreshNeeded = true;
    return ensure();
  }

  return {
    setWorkspace(next: GuideIndustryWorkspace | undefined) {
      if (
        next?.query === workspace?.query &&
        next?.rosterKey === workspace?.rosterKey
      )
        return;
      const sameWorkspace = next?.query === workspace?.query;
      readRevision++;
      refreshing = undefined;
      refreshNeeded = sameWorkspace;
      unsubscribe?.();
      workspace = next;
      unsubscribe = next?.query.subscribe(notify);
      notify();
      void ensure()?.catch(() => {});
    },
    ensure,
    refresh,
    invalidate,
    markStale() {
      refreshNeeded = true;
    },
    refreshPending() {
      if (refreshNeeded) return ensure();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get(
      target: Pick<VocationalSkillScope, 'workspaceId' | 'employeeInstanceId'>,
      version: string,
    ) {
      if (
        workspace?.scope.workspaceId !== target.workspaceId ||
        workspace.versions.get(target.employeeInstanceId) !== version
      )
        return;
      const data = workspace.query.getData<WorkspacePacks>(resource);
      if (data?.versions.get(target.employeeInstanceId) === version)
        return data.packs;
    },
  };
}

export function employeeGuideIndustry(
  scope: VocationalSkillScope,
  packs: readonly MeIndustryPackView[],
  signal: AbortSignal,
  refresh: () => void,
): readonly IndustryPackGuide[] {
  const enabled = (value: readonly MeIndustryPackView[]) =>
    value.filter(({ employees }) =>
      employees.some(
        (employee) =>
          employee.instanceId.toLowerCase() ===
            scope.employeeInstanceId.toLowerCase() && employee.enabled,
      ),
    );
  return enabled(packs).map((pack) => ({
    id: pack.packId,
    releaseRevision: pack.releaseDigest,
    title: pack.displayName,
    description: pack.description,
    entries: () => scienceGuideEntries(pack, scope.employeeInstanceId),
    async confirmEntry(id, caller) {
      const active = AbortSignal.any([signal, caller]);
      try {
        const { packs: latest } = await readScopedIndustryPacks(scope, active, {
          bypassCache: true,
        });
        if (active.aborted) return;
        const admitted = enabled(latest).find(
          (item) =>
            item.packId === pack.packId &&
            item.releaseDigest === pack.releaseDigest,
        );
        if (admitted)
          return scienceGuideEntries(admitted, scope.employeeInstanceId).find(
            (entry) => entry.id === id,
          )?.prompt;
        refresh();
      } catch (error) {
        if (!active.aborted && panelReadDenied(error)) refresh();
      }
    },
  }));
}

export type GuideCatalog = Readonly<{
  industry: readonly IndustryPackGuide[];
  industryStatus?: GuideReadStatus;
  brandInstalled?: boolean;
  brandStatus?: GuideReadStatus;
  brandMedia: boolean;
  subagentInstalled?: boolean;
  subagentStatus?: GuideReadStatus;
  subagentAllowed: boolean;
}>;

export const emptyGuideCatalog: GuideCatalog = {
  industry: [],
  brandMedia: false,
  subagentAllowed: false,
};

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
  industry?: ReturnType<typeof createGuideIndustryCatalog>,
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
  const unsubscribeIndustry = industry?.subscribe(notify);
  const projected = new WeakMap<
    AbortSignal,
    {
      readonly key: string;
      readonly packs: readonly MeIndustryPackView[];
      readonly plugins: GuideCatalog;
      readonly catalog: GuideCatalog;
    }
  >();
  function enter(entry: Entry) {
    if (++entry.views === 1)
      entry.visibilityListeners.forEach((listener) => listener());
  }
  return {
    get(
      key: string | undefined,
      authority: AbortSignal | undefined,
      target?: VocationalSkillScope & { employeeVersionId: string },
    ) {
      if (!key || !authority || authority.aborted) return emptyGuideCatalog;
      const entry = entries.get(key);
      const plugins =
        entry?.authority === authority ? entry.catalog : emptyGuideCatalog;
      const packs = target && industry?.get(target, target.employeeVersionId);
      if (!target || !packs) return plugins;
      const previous = projected.get(authority);
      if (
        previous?.key === key &&
        previous.packs === packs &&
        previous.plugins === plugins
      )
        return previous.catalog;
      const catalog: GuideCatalog = {
        ...plugins,
        industry: employeeGuideIndustry(target, packs, authority, () => {
          void industry?.refresh(true)?.catch(() => {});
        }),
        industryStatus: 'ready',
      };
      projected.set(authority, { key, packs, plugins, catalog });
      return catalog;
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
      unsubscribeIndustry?.();
      for (const entry of entries.values()) entry.stop.abort();
      listeners.clear();
    },
  };
}
