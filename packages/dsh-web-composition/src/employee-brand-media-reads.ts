import {
  BrandMediaWorkspaceContextSchema,
  BrandMediaWorkspaceReadResultSchema,
  DEntryAccountWorkbenchRootSchema,
  DEntryIdentitySchema,
  sameDEntryIdentity,
  type DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import type { WorkbenchQueryScope } from '@allrice/ui/workbench';
import { z } from 'zod';
import type { createEmployeeBrandMediaClient } from './employee-brand-media-client';
import type { EmployeePluginPanel } from './employee-plugin-carrier';
import {
  EmployeePluginUnavailableError,
  sameEmployeePluginScope,
} from './employee-plugin-carrier-authority';

type Client = ReturnType<typeof createEmployeeBrandMediaClient>;
type View = Parameters<Client['read']>[0];
type Calendar = Extract<View, { view: 'calendar' }>;
export type BrandMediaReadGroup = 'context' | View['view'];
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

const bootstrap = z.strictObject({
  identity: DEntryIdentitySchema,
  bindingRevision: z.number().int().positive(),
  root: DEntryAccountWorkbenchRootSchema,
  context: BrandMediaWorkspaceContextSchema,
  calendar: BrandMediaWorkspaceReadResultSchema.options[3].extend({
    complete: z.boolean(),
  }),
});

/** F0 owns this port. It can consume H3 on the already admitted account mux.
 * No account handle or provisional results are published to the workspace. */
export type BrandMediaPanel = EmployeePluginPanel & {
  readonly queries?: WorkbenchQueryScope;
  readonly brandMediaBootstrap?: {
    readonly root: DEntryAccountWorkbenchRoot;
    read(
      calendar: Pick<Calendar, 'month' | 'timezone'>,
      signal: AbortSignal,
    ): Promise<unknown>;
  };
};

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

export function createBrandMediaReads(
  client: Client,
  panel: BrandMediaPanel,
  calendar: Pick<Calendar, 'month' | 'timezone'>,
) {
  const { scope, grant, queries, brandMediaBootstrap } = panel;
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
  const authority = [
    grant.release.digest,
    grant.employee?.versionId ?? null,
    grant.employee?.revision ?? null,
  ];
  let first: Promise<z.infer<typeof bootstrap>> | undefined;
  let contextSeed = Boolean(brandMediaBootstrap);
  let calendarSeed = Boolean(brandMediaBootstrap);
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
    const source = brandMediaBootstrap!;
    const employee = grant.employee!;
    first ??= source.read(calendar, signal).then((value) => {
      signal.throwIfAborted();
      const parsed = bootstrap.safeParse(value);
      if (!parsed.success) throw new EmployeePluginUnavailableError();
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
    });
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
      // The module feed covers grants. Record reads also check live source ACLs.
      staleTime: group === 'context' ? Infinity : 0,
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
      return fetch(input.view, viewParams(input), reader, async (active) => {
        if (
          calendarSeed &&
          input.view === 'calendar' &&
          input.month === calendar.month &&
          input.timezone === calendar.timezone
        ) {
          calendarSeed = false;
          const {
            calendar: { complete, ...result },
          } = await initial();
          if (complete) return result;
        }
        return client.read(input, active);
      });
    },
    async invalidate(
      groups: readonly BrandMediaReadGroup[],
      articleIds?: ReadonlySet<string>,
    ) {
      if (groups.includes('context')) contextSeed = false;
      if (groups.includes('calendar')) calendarSeed = false;
      if (signal.aborted) return;
      const retire: Promise<void>[] = [];
      for (const [key, { group, name, params, articleId }] of resourceKeys) {
        if (
          !groups.includes(group) ||
          (articleId && articleIds && !articleIds.has(articleId))
        )
          continue;
        resourceKeys.delete(key);
        if (queries) retire.push(queries.invalidate(name, ...params));
        else {
          uncachedReads.get(key)?.abort();
          uncachedReads.delete(key);
        }
      }
      await Promise.all(retire);
    },
  };
}
