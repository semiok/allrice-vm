import {
  BrandMediaWorkspaceBootstrapResultSchema,
  sameDEntryIdentity,
  type BrandMediaWorkspaceBootstrapInput,
  type BrandMediaWorkspaceBootstrapResult,
  type DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import { localDate } from '../../../apps/web/app/chatflow/brand-media/calendar';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import type { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginScope,
  type EmployeePluginWriteTarget,
} from './employee-plugin-carrier-authority';

type Client = ReturnType<typeof createEmployeeBrandMediaClient>;
type View = Parameters<Client['read']>[0];
export type BrandMediaCalendar = BrandMediaWorkspaceBootstrapInput['calendar'];
export interface BrandMediaOpeningSeed {
  readonly root: DEntryAccountWorkbenchRoot;
  readonly calendar: BrandMediaCalendar;
  readonly signal: AbortSignal;
  read(
    calendar: BrandMediaCalendar,
    signal: AbortSignal,
  ): Promise<BrandMediaWorkspaceBootstrapResult>;
}
export type BrandMediaMonth = Omit<
  BrandMediaWorkspaceBootstrapResult['calendar'],
  'complete'
>;
export type BrandMediaReadGroup = 'context' | View['view'];
export const brandMediaListStaleTimeMs = 15_000;

export const deniedArticleGroups = ['article', 'articles', 'calendar'] as const;
export const brandMediaReadGroups = [
  'context',
  'calendar',
  'topics',
  'articles',
  'article',
] as const;
type ResourceParams = NonNullable<
  Parameters<WorkbenchQueryScope['fetch']>[0]['params']
>;

export type BrandMediaPanel = EmployeePluginPanel;

export function brandMediaInitialCalendar(): BrandMediaCalendar {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return { month: localDate(new Date(), timezone).slice(0, 7), timezone };
}

export async function readBrandMediaOpening(
  source: BrandMediaOpeningSeed,
  { scope, grant }: EmployeePluginWriteTarget,
  signal: AbortSignal,
) {
  source.signal.throwIfAborted();
  const value = await source.read(source.calendar, signal);
  signal.throwIfAborted();
  source.signal.throwIfAborted();
  const parsed = BrandMediaWorkspaceBootstrapResultSchema.safeParse(value);
  const employee = grant.employee;
  if (!parsed.success || !employee) throw new EmployeePluginUnavailableError();
  const result = parsed.data;
  const expected = source.root;
  if (
    !sameEmployeePluginScope(scope, expected) ||
    !sameDEntryIdentity(result.identity, {
      ...scope,
      employeeVersionId: employee.versionId,
      employeeRevision: employee.revision,
    }) ||
    result.bindingRevision !== grant.revision ||
    !sameEmployeePluginScope(scope, result.root) ||
    result.root.nativeSessionId !== expected.nativeSessionId ||
    result.root.nativeWorkspaceId !== expected.nativeWorkspaceId ||
    result.root.vmId !== expected.vmId ||
    result.calendar.items.some(
      (item) =>
        item.instanceId !== scope.employeeInstanceId ||
        item.workspaceId !== scope.workspaceId,
    )
  )
    throw new EmployeePluginUnavailableError();
  return result;
}

function viewParams(input: View): ResourceParams {
  const cursor = 'cursor' in input ? input.cursor : undefined;
  switch (input.view) {
    case 'calendar':
      return [input.month, input.timezone];
    case 'article':
      return [input.articleId];
    case 'articles':
      return [
        input.state ?? null,
        cursor?.createdAt ?? null,
        cursor?.id ?? null,
      ];
    case 'topics':
      return [cursor?.createdAt ?? null, cursor?.id ?? null];
  }
}

export function brandMediaAuthorityParams(
  grant: EmployeePluginWriteTarget['grant'],
): ResourceParams {
  return [
    grant.release.digest,
    grant.employee?.versionId ?? null,
    grant.employee?.revision ?? null,
  ];
}

export async function prefetchBrandMediaReads(
  client: Client,
  target: EmployeePluginWriteTarget,
  queries: WorkbenchQueryScope,
  signal: AbortSignal,
) {
  const active = AbortSignal.any([target.signal, queries.signal, signal]);
  if (active.aborted) return;
  const authority = brandMediaAuthorityParams(target.grant);
  const initialCalendar = brandMediaInitialCalendar();
  await Promise.all([
    queries
      .prefetch({
        resource: 'brand-media.context',
        params: [...authority],
        staleTime: Infinity,
        read: (readSignal) => client.context(readSignal),
      })
      .catch(() => {}),
    queries
      .prefetch({
        resource: 'brand-media.calendar',
        params: [...authority, initialCalendar.month, initialCalendar.timezone],
        staleTime: brandMediaListStaleTimeMs,
        read: (readSignal) =>
          client.read({ view: 'calendar', ...initialCalendar }, readSignal),
      })
      .catch(() => {}),
  ]);
}

// The same opening can mount multiple readers. A cache hit or a write also
// consumes its snapshot, even when TanStack never calls the query function.
const consumedCalendars = new WeakSet<BrandMediaOpeningSeed>();

export function createBrandMediaReads(client: Client, panel: BrandMediaPanel) {
  const { grant, queries, brandMediaBootstrap } = panel;
  const calendar = brandMediaBootstrap?.calendar;
  const signal = queries
    ? AbortSignal.any([panel.signal, queries.signal])
    : panel.signal;
  const resourceKeys = new Map<
    string,
    {
      group: BrandMediaReadGroup;
      name: string;
      params: ResourceParams;
      articleId?: string;
    }
  >();
  const uncachedReads = new Map<string, AbortController>();
  const authority = brandMediaAuthorityParams(grant);
  let first: Promise<BrandMediaWorkspaceBootstrapResult> | undefined;
  let contextSeed = Boolean(brandMediaBootstrap);
  signal.addEventListener(
    'abort',
    () => {
      resourceKeys.clear();
      uncachedReads.clear();
      first = undefined;
    },
    { once: true },
  );

  function initial() {
    first ??= readBrandMediaOpening(brandMediaBootstrap!, panel, signal);
    return first;
  }

  async function fetch<T>(
    group: BrandMediaReadGroup,
    args: ResourceParams,
    reader: AbortSignal,
    read: (signal: AbortSignal) => Promise<T>,
  ) {
    const active = AbortSignal.any([signal, reader]);
    active.throwIfAborted();
    const name = `brand-media.${group}`;
    const params = [...authority, ...args];
    const key = JSON.stringify([name, ...params]);
    resourceKeys.set(key, {
      group,
      name,
      params,
      articleId: group === 'article' ? String(args[0]) : undefined,
    });
    if (!queries) {
      let generation = uncachedReads.get(key);
      if (!generation) {
        generation = new AbortController();
        uncachedReads.set(key, generation);
      }
      const current = AbortSignal.any([active, generation.signal]);
      const value = await read(current);
      current.throwIfAborted();
      return value;
    }
    const value = await queries.fetch({
      resource: name,
      params,
      // List views (calendar/topics/articles) use 15s SWR strictly bound to
      // the live grant and brandMediaReadAuthority(); article detail rechecks
      // per-record ACLs live.
      staleTime:
        group === 'context'
          ? Infinity
          : group === 'article'
            ? 0
            : brandMediaListStaleTimeMs,
      read,
    });
    active.throwIfAborted();
    return value;
  }

  return {
    context(reader: AbortSignal) {
      return fetch('context', [], reader, (active) => {
        if (!contextSeed) return client.context(active);
        contextSeed = false;
        return initial().then(({ context }) => context);
      });
    },
    read(input: View, reader: AbortSignal) {
      const args = viewParams(input);
      const opening =
        brandMediaBootstrap &&
        calendar &&
        input.view === 'calendar' &&
        input.month === calendar.month &&
        input.timezone === calendar.timezone &&
        !signal.aborted &&
        !reader.aborted &&
        !consumedCalendars.has(brandMediaBootstrap);
      if (opening) {
        consumedCalendars.add(brandMediaBootstrap);
        // The full read after grant confirmation supersedes even an in-flight
        // hover. Rotate just this key before fetching, with no async setData.
        if (queries && panel.brandMediaOpeningMonth)
          void queries.evict('brand-media.calendar', ...authority, ...args);
      }
      return fetch(input.view, args, reader, async (active) => {
        if (opening) {
          if (panel.brandMediaOpeningMonth) return panel.brandMediaOpeningMonth;
          if (
            !queries?.getData('brand-media.calendar', ...authority, ...args)
          ) {
            const {
              calendar: { complete, ...result },
            } = await initial();
            if (complete && !result.items.length) return result;
          }
        }
        return client.read(input, active);
      });
    },
    async invalidate(
      groups: readonly BrandMediaReadGroup[],
      articleIds?: ReadonlySet<string>,
    ) {
      if (groups.includes('context')) contextSeed = false;
      if (signal.aborted) return;
      if (brandMediaBootstrap && groups.includes('calendar'))
        consumedCalendars.add(brandMediaBootstrap);
      // Prefetched months and lists from previous mounts need not be in
      // this reader's local index. Retire all derived keys for this grant.
      // AI completion may arrive on the calendar before this visit reads topics.
      const derived = new Set<BrandMediaReadGroup>(
        groups.filter(
          (group) =>
            group === 'calendar' || group === 'articles' || group === 'topics',
        ),
      );
      if (queries)
        for (const group of derived)
          queries.evictResource('brand-media.' + group, {
            predicate: (params) =>
              authority.every((value, index) => params[index] === value),
          });
      const retire: Promise<void>[] = [];
      for (const [key, { group, name, params, articleId }] of resourceKeys) {
        if (
          !groups.includes(group) ||
          (articleId && articleIds && !articleIds.has(articleId))
        )
          continue;
        resourceKeys.delete(key);
        if (queries) {
          if (!derived.has(group))
            retire.push(queries.invalidate(name, ...params));
        } else {
          uncachedReads.get(key)?.abort();
          uncachedReads.delete(key);
        }
      }
      await Promise.all(retire);
    },
  };
}
