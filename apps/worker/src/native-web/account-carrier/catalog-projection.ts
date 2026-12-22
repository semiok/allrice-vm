import type {} from '@deepseek-ai/dsh-token-meter';
import {
  dEntryModelProjectionKeys,
  dEntryProjectionChanges,
  isDEntryHostReadingEndpoint,
  type DEntryAccountDirectory,
} from '@allrice/contracts';
import { type DEntryAccountPublicationSource } from '@allrice/database';
import { isRemoteEventClientId } from '@deepseek-ai/dsh-api-gateway/stream-protocol';
import { TYPERT_REMOTE as JOB_REMOTE } from '@deepseek-ai/dsh-api-job-controller/remote';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import type { JsonValue } from '@deepseek-ai/dsh-util-values';
import { z } from 'zod';
import { accountPresentationInvalidationArgs } from '../account-presentation-rpc.js';

import { denied, rootSource, type AccountRoot } from './types.js';

export const jsonObject = z.record(z.string(), z.json());
export const jsonRows = z.array(jsonObject);
export const ids = z.array(z.string());
export const scheduleChanged = {
  type: 'emit',
  event: 'schedule/changed',
  args: [],
};

const jobList = JOB_REMOTE.methods['job/list'];
export const jobListArgs = jobList.input({ strict: true }).create();
const jobListResult = jobList.result.create();

const sessionEvents = new Set([
  'api-session/removed',
  'api-session/status',
  'api-session/activity',
  'api-session/error',
]);
export const nativeStatusArgs = z.tuple([z.string().min(1), z.boolean()]);
export const nativeRemovalArgs = z.tuple([z.string().min(1)]);
const settledTiming = z.object({
  active: z.undefined().optional(),
  lastTurnCompleted: z.boolean(),
});
export const nativeSettledTimingFrame = z
  .object({
    type: z.literal('projection'),
    changes: dEntryProjectionChanges,
    seq: z.int().nonnegative(),
  })
  .refine(({ changes }) =>
    changes.some(
      ({ key, val }) =>
        key === 'subagentTiming' && settledTiming.safeParse(val).success,
    ),
  );

export const nativeSessionList =
  TYPERT_REMOTE.methods['session/list'].result.create();
export type NativeSessionRow = ReturnType<
  typeof nativeSessionList.parse
>['items'][number];

export function catalogEventSession(frame: Record<string, JsonValue>) {
  if (typeof frame.event !== 'string' || !Array.isArray(frame.args)) return;
  const id =
    frame.event === 'api-session/added'
      ? jsonObject.parse(frame.args[0]).sessionId
      : sessionEvents.has(frame.event)
        ? frame.args[0]
        : undefined;
  return typeof id === 'string' ? id : undefined;
}

export function workspaceTargets(value: unknown) {
  const frame = jsonObject.parse(value);
  const sessions = new Set<string>();
  const workspaces = new Set<string>();
  const collectSessions = (raw: unknown) => {
    for (const id of ids.parse(raw)) sessions.add(id);
  };
  const collectWorkspace = (row: Record<string, JsonValue>) => {
    workspaces.add(z.string().parse(row.workspaceId));
    collectSessions(row.sessionIds);
  };
  switch (frame.type) {
    case 'baseline':
    case 'replace': {
      const state = jsonObject.parse(frame.value);
      for (const row of jsonRows.parse(state.items)) collectWorkspace(row);
      collectSessions(state.archivedSessionIds);
      collectSessions(state.pinnedSessionIds);
      break;
    }
    case 'upsert':
      collectWorkspace(jsonObject.parse(frame.workspace));
      break;
    case 'remove':
      workspaces.add(z.string().parse(frame.workspaceId));
      break;
    case 'order':
      for (const id of ids.parse(frame.workspaceIds)) workspaces.add(id);
      break;
    case 'archived':
      collectSessions(frame.archivedSessionIds);
      break;
    case 'pinned':
      collectSessions(frame.pinnedSessionIds);
      break;
    default:
      throw denied();
  }
  return { sessions, workspaces };
}

export function workspacePublicationSources(
  value: JsonValue,
  roots: readonly AccountRoot[],
) {
  const { sessions, workspaces } = workspaceTargets(value);
  // DSH grants access to Workspaces separately from Sessions. The
  // directory binds each native Workspace to its enrolled employee on
  // this Host. Prove that employee for Workspace metadata and prove
  // every Session explicitly named in the frame.
  const sources: DEntryAccountPublicationSource[] = [];
  const employees = new Set<string>();
  for (const root of roots) {
    if (sessions.has(root.nativeSessionId)) {
      sources.push(rootSource(root));
      employees.add(root.employeeInstanceId);
    }
  }
  for (const root of roots) {
    if (
      workspaces.has(root.nativeWorkspaceId) &&
      !employees.has(root.employeeInstanceId)
    ) {
      sources.push({ employeeInstanceId: root.employeeInstanceId });
      employees.add(root.employeeInstanceId);
    }
  }
  return sources;
}

export function catalogSessions(endpoint: string, value: unknown) {
  const frame = jsonObject.parse(value);
  if (endpoint === '$events') {
    const id = catalogEventSession(frame);
    return id === undefined ? [] : [id];
  }
  if (endpoint === 'session/control') {
    return frame.type === 'baseline'
      ? Object.keys(jsonObject.parse(jsonObject.parse(frame.value).projections))
      : typeof frame.sessionId === 'string'
        ? [frame.sessionId]
        : [];
  }
  if (endpoint === 'remoteAccess/follow') {
    const resources =
      frame.type === 'baseline'
        ? jsonRows.parse(frame.grants).map((grant) => grant.resource)
        : [
            frame.type === 'upsert'
              ? jsonObject.parse(frame.grant).resource
              : frame.resource,
          ];
    return resources.flatMap((raw) => {
      const resource = jsonObject.parse(raw);
      return resource.kind === 'session' && typeof resource.id === 'string'
        ? [resource.id]
        : [];
    });
  }
  throw denied();
}

export function sameActivityParent(
  prior: AccountRoot | undefined,
  current: AccountRoot | undefined,
) {
  return (
    current &&
    prior?.nativeSessionId === current.nativeSessionId &&
    prior.threadId === current.threadId &&
    prior.employeeInstanceId === current.employeeInstanceId &&
    prior.nativeWorkspaceId === current.nativeWorkspaceId
  );
}

type SubagentActivityRow = Pick<
  NativeSessionRow,
  | 'sessionId'
  | 'running'
  | 'agentAvailable'
  | 'blank'
  | 'updatedAt'
  | 'formatStatus'
> & {
  origin: 'subagent';
  parentSessionId: NonNullable<NativeSessionRow['parentSessionId']>;
  projections?:
    | { kind: 'cached'; values: Readonly<Record<string, JsonValue>> }
    | {
        kind: 'sequenced';
        asOfSeq: number;
        values: Readonly<Record<string, JsonValue>>;
      };
};

export function subagentActivityRow(
  item: NativeSessionRow,
  parentSessionId: NonNullable<NativeSessionRow['parentSessionId']>,
): SubagentActivityRow {
  const hints = item.projections;
  const { tokenUsage, subagentTiming, subagentCatalog } = hints?.values ?? {};
  const values = {
    ...(tokenUsage !== undefined && { tokenUsage: z.json().parse(tokenUsage) }),
    ...(subagentTiming !== undefined && {
      subagentTiming: { ...subagentTiming },
    }),
    // An empty native catalog proves a leaf. Never expose another level of
    // descendants through an ordinary root's direct-child grant.
    ...(subagentCatalog?.length === 0 && { subagentCatalog: [] }),
  } satisfies Record<string, JsonValue>;
  return {
    sessionId: item.sessionId,
    parentSessionId,
    origin: 'subagent' as const,
    running: item.running,
    agentAvailable: item.agentAvailable,
    blank: item.blank,
    updatedAt: item.updatedAt,
    ...(item.formatStatus && { formatStatus: item.formatStatus }),
    ...(hints &&
      Object.keys(values).length && { projections: { ...hints, values } }),
  };
}

export function projectAccountJobRows(
  value: unknown,
  sessionId: string,
): JsonValue {
  const { jobs } = jobListResult.parse(value);
  return z.json().parse({
    type: 'rows',
    jobs: jobs.flatMap((job) =>
      job.owner === sessionId
        ? [
            {
              ...job,
              output: {
                total: job.output.total,
                earliest: job.output.earliest,
              },
            },
          ]
        : [],
    ),
  });
}

export function catalogSessionTitles({
  roots,
  workspace,
}: Pick<DEntryAccountDirectory, 'roots'> &
  Partial<Pick<DEntryAccountDirectory, 'workspace'>>) {
  const titles = new Map(
    workspace?.sessions.map(({ id, title }) => [id, title]),
  );
  return new Map(
    roots.flatMap(({ nativeSessionId, threadId }) => {
      const title = titles.get(threadId);
      return title ? [[nativeSessionId, title] as const] : [];
    }),
  );
}

export function catalogProjectionValues<T extends object>(
  values: T,
  title?: string,
) {
  // A catalog can span multiple roots. The exact session's follow and
  // projection entry points carry the source proof for model-derived values.
  if (!dEntryModelProjectionKeys.some((key) => Object.hasOwn(values, key)))
    return values;
  const catalog = { ...values };
  for (const key of dEntryModelProjectionKeys)
    if (
      key !== 'title' ||
      title === undefined ||
      Reflect.get(values, key) !== title
    )
      Reflect.deleteProperty(catalog, key);
  return catalog;
}

/** A native Workspace directory is Host-wide. Project it against active A1
 * origins and the current browser's AllRice workspace on every disclosure. */
export function projectAccountCatalog(
  endpoint: string,
  value: unknown,
  directory: Pick<DEntryAccountDirectory, 'roots'> &
    Partial<Pick<DEntryAccountDirectory, 'workspace'>> & {
      titles?: ReadonlyMap<string, string>;
    },
  usesManagedModel?: (sessionId: string) => boolean,
  delegationSessions?: ReadonlySet<string>,
  checkedModelBaseline = false,
): JsonValue | undefined {
  if (
    endpoint === '$events' &&
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'type' in value &&
    value.type === 'ready'
  ) {
    const clientId = 'clientId' in value ? value.clientId : undefined;
    const host = 'host' in value ? value.host : undefined;
    // Match the rc.2 browser's generation handshake before normalizing JSON.
    if (
      Reflect.ownKeys(value).length !== 3 ||
      !['type', 'clientId', 'host'].every((key) => Object.hasOwn(value, key)) ||
      !isRemoteEventClientId(clientId) ||
      !host ||
      typeof host !== 'object' ||
      Array.isArray(host) ||
      Reflect.ownKeys(host).length !== 1 ||
      !Object.hasOwn(host, 'home') ||
      !('home' in host) ||
      typeof host.home !== 'string'
    )
      throw denied();
    return { type: value.type, clientId, host: { home: host.home } };
  }
  const allowedSessions = new Set(
    directory.roots.map((root) => root.nativeSessionId),
  );
  const allowedWorkspaces = new Set(
    directory.roots.map((root) => root.nativeWorkspaceId),
  );
  const filterSessions = (value: unknown) =>
    ids.parse(value).filter((id) => allowedSessions.has(id));
  const workspace = (row: Record<string, JsonValue>) =>
    typeof row.workspaceId === 'string' &&
    allowedWorkspaces.has(row.workspaceId)
      ? { ...row, sessionIds: filterSessions(row.sessionIds) }
      : undefined;
  const hasSession = (id: unknown) =>
    typeof id === 'string' && allowedSessions.has(id);
  const frame = jsonObject.parse(value);
  let titles = directory.titles;
  function catalogProjections(projection: JsonValue, sessionId: unknown) {
    const block = jsonObject.parse(projection);
    const values = jsonObject.parse(block.values);
    if (!titles && typeof values.title === 'string' && directory.workspace)
      titles = catalogSessionTitles({
        roots: directory.roots,
        workspace: directory.workspace,
      });
    const catalog = catalogProjectionValues(
      values,
      typeof sessionId === 'string' ? titles?.get(sessionId) : undefined,
    );
    if (catalog === values) return projection;
    return {
      ...block,
      values: catalog,
    };
  }
  function catalogRow(row: Record<string, JsonValue>) {
    return row.projections
      ? {
          ...row,
          projections: catalogProjections(row.projections, row.sessionId),
        }
      : row;
  }
  if (
    endpoint === '$events' &&
    frame.type === 'emit' &&
    frame.event === 'settings/document-updated'
  ) {
    const args = accountPresentationInvalidationArgs.safeParse(frame.args);
    if (args.success)
      return { type: 'emit', event: frame.event, args: args.data };
  }
  if (endpoint === 'session/list') {
    return {
      items: jsonRows
        .parse(frame.items)
        .filter(
          (item) =>
            hasSession(item.sessionId) ||
            (typeof item.sessionId === 'string' &&
              delegationSessions?.has(item.sessionId)),
        )
        .map(catalogRow),
    };
  }
  if (endpoint === 'session/control') {
    const managedNext = (selection: unknown) => ({
      ...jsonObject.parse(selection),
      next: null,
    });
    if (frame.type === 'projection') {
      if (typeof frame.sessionId !== 'string' || !hasSession(frame.sessionId))
        return undefined;
      // For managed roots the Worker supplies the current choice. Keep
      // lastUsed and the native sequence for historical display.
      const changes = dEntryProjectionChanges.parse(frame.changes);
      return {
        ...frame,
        changes: changes.map(({ key, val }) => ({
          key,
          val:
            key === 'modelSelection' &&
            val !== null &&
            usesManagedModel?.(frame.sessionId as string)
              ? managedNext(val)
              : val,
        })),
      };
    }
    if (frame.type !== 'baseline') throw denied();
    const { projections } = jsonObject.parse(frame.value);
    return {
      type: 'baseline',
      value: {
        projections: Object.fromEntries(
          Object.entries(jsonObject.parse(projections))
            .filter(([id]) => hasSession(id))
            .map(([id, raw]) => {
              const projection = checkedModelBaseline
                ? raw
                : catalogProjections(raw, id);
              if (!usesManagedModel?.(id)) return [id, projection];
              const snapshot = jsonObject.parse(projection);
              const values = jsonObject.parse(snapshot.values);
              return values.modelSelection === undefined
                ? [id, projection]
                : [
                    id,
                    {
                      ...snapshot,
                      values: {
                        ...values,
                        modelSelection: managedNext(values.modelSelection),
                      },
                    },
                  ];
            }),
        ),
      },
    };
  }
  if (endpoint === 'workspace/follow') {
    switch (frame.type) {
      case 'baseline':
      case 'replace': {
        const state = jsonObject.parse(frame.value);
        return {
          type: frame.type,
          value: {
            items: jsonRows
              .parse(state.items)
              .flatMap((row) => workspace(row) ?? []),
            archivedSessionIds: filterSessions(state.archivedSessionIds),
            pinnedSessionIds: filterSessions(state.pinnedSessionIds),
          },
        };
      }
      case 'upsert': {
        const row = workspace(jsonObject.parse(frame.workspace));
        return row ? { type: 'upsert', workspace: row } : undefined;
      }
      case 'remove':
        return typeof frame.workspaceId === 'string' &&
          allowedWorkspaces.has(frame.workspaceId)
          ? frame
          : undefined;
      case 'order':
        return {
          type: 'order',
          workspaceIds: ids
            .parse(frame.workspaceIds)
            .filter((id) => allowedWorkspaces.has(id)),
        };
      case 'archived':
        return {
          type: 'archived',
          archivedSessionIds: filterSessions(frame.archivedSessionIds),
        };
      case 'pinned':
        return {
          type: 'pinned',
          pinnedSessionIds: filterSessions(frame.pinnedSessionIds),
        };
      default:
        throw denied();
    }
  }
  if (endpoint === 'remoteAccess/follow') {
    const allowed = (raw: unknown) => {
      const resource = jsonObject.parse(raw);
      return (
        resource.kind === 'global' ||
        (resource.kind === 'session' && hasSession(resource.id))
      );
    };
    const projectGrant = (raw: unknown) => {
      const grant = jsonObject.parse(raw);
      if (!allowed(grant.resource)) return undefined;
      if (!Array.isArray(grant.actions)) return grant;
      const resource = jsonObject.parse(grant.resource);
      const actions = new Set(
        grant.actions.filter(
          (action) =>
            action !== 'session/fork' &&
            action !== 'schedule/catalog' &&
            action !== 'schedule/list' &&
            !isDEntryHostReadingEndpoint(action),
        ),
      );
      // These slots use the account schedule adapter and its filtered
      // directory. An active Guest page advertises settings even without roots.
      if (resource.kind === 'global' && actions.has('settings/describe'))
        actions.add('schedule/catalog');
      if (resource.kind === 'session') actions.add('schedule/list');
      return {
        ...grant,
        actions: [...actions],
      };
    };
    if (frame.type === 'baseline' && frame.owner === false)
      return {
        type: 'baseline',
        owner: false,
        grants: jsonRows.parse(frame.grants).flatMap((grant) => {
          const projected = projectGrant(grant);
          return projected ? [projected] : [];
        }),
      };
    if (frame.type === 'upsert') {
      const grant = projectGrant(frame.grant);
      return grant ? { ...frame, grant } : undefined;
    }
    if (frame.type === 'remove')
      return allowed(frame.resource) ? frame : undefined;
    throw denied();
  }
  if (endpoint === '$events') {
    if (
      frame.type !== 'emit' ||
      typeof frame.event !== 'string' ||
      !Array.isArray(frame.args)
    )
      throw denied();
    if (frame.event === 'settings/document-updated') {
      const [namespace, revision] = frame.args;
      return frame.args.length === 2 &&
        namespace === 'locale' &&
        typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0
        ? { type: 'emit', event: frame.event, args: [namespace, revision] }
        : undefined;
    }
    if (frame.event === 'schedule/changed')
      return frame.args.length === 0 ? scheduleChanged : undefined;
    if (!hasSession(catalogEventSession(frame))) return;
    if (frame.event === 'api-session/added' && frame.args[0])
      return {
        ...frame,
        args: [
          catalogRow(jsonObject.parse(frame.args[0])),
          ...frame.args.slice(1),
        ],
      };
    return frame;
  }
  throw denied();
}
