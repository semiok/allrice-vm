import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule';
import { isDeepStrictEqual } from 'node:util';
import { isFixedSessionSchedule } from './schedule-snapshot.js';
import {
  sameDEntryIdentity,
  type RequestContext,
  type DEntryIdentity,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  getDEntryPageNativeRoot,
  readDEntryPageScheduleRoster,
  readPersonAutomationRoster,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection';
import { z } from 'zod';
import {
  DEntryNativeUnavailable,
  DEntryScheduleSnapshotTooLarge,
  type DEntryNativeOwnerPort,
  type ResolvedDEntryNativeOwner,
  currentDEntryNativeOwner,
  sameDEntryVmBinding,
} from './native-owner.js';
import type { DEntryHttpDependencies } from './http.js';
import type { DEntryNativeDataPort } from './native-data.js';

export const scheduleEndpoints = [
  'schedule/catalog',
  'schedule/history',
  'schedule/edit',
] as const;
export type NativeScheduleAction = (typeof scheduleEndpoints)[number];

type Binding = Awaited<
  ReturnType<typeof currentDEntryNativeOwner>
>['view']['receipt']['binding'];
type Employee = Awaited<ReturnType<typeof readPersonAutomationRoster>>[number];
type ScheduleReply = {
  result: ConnectionRpcResult<unknown>;
  directory?: {
    employees: (Employee & {
      available: boolean;
      snapshotTooLarge?: boolean;
    })[];
    tasks: {
      id: string;
      sessionId: string;
      employeeId: string;
      threadId?: string;
      sessionTitle?: string;
    }[];
  };
  authorize(active: AbortSignal): Promise<void>;
};

const unavailable = (error: unknown) =>
  error instanceof DEntryNativeUnavailable ||
  (error instanceof PersonVmError &&
    [
      'LEASE_CONFLICT',
      'RUNTIME_NOT_READY',
      'WEB_ENDPOINTS_PREPARING',
      'LEASE_LOST',
    ].includes(error.code)) ||
  (error instanceof EmployeeInstanceError &&
    error.code === 'instance_archived') ||
  (error instanceof DataAccessError &&
    ['not_found', 'authorization_denied'].includes(error.code));

const missingScheduleOwner = (error: unknown) =>
  error instanceof DEntryNativeUnavailable ||
  (error instanceof PersonVmError && error.code === 'RUNTIME_NOT_READY');

const transientNativeFailure = (error: unknown) =>
  (error instanceof PersonVmError && error.code === 'PROVIDER_FAILED') ||
  (error instanceof DOMException && error.name === 'TimeoutError');

const aliasPrefix = 'allrice-schedule:';
const alias = (employee: Employee, value: string) =>
  aliasPrefix + employee.id + ':' + value;

function unalias(value: string, local: string) {
  if (!value.startsWith(aliasPrefix)) return { employee: local, value };
  const separator = value.indexOf(':', aliasPrefix.length);
  if (separator < 0) throw new DataAccessError('authorization_denied');
  return {
    employee: z.uuid().parse(value.slice(aliasPrefix.length, separator)),
    value: z
      .string()
      .min(1)
      .parse(value.slice(separator + 1)),
  };
}

function isFixedScheduleReply(value: object): value is ScheduleCatalogEntry {
  return 'target' in value && 'involvedSessionIds' in value;
}

async function joinAll<T>(work: Promise<T>[]) {
  return (await Promise.allSettled(work)).map((item) => {
    if (item.status === 'rejected') throw item.reason;
    return item.value;
  });
}

export function createDEntryScheduleReader(
  deps: Pick<DEntryHttpDependencies, 'identity' | 'owners'>,
  source: {
    context: RequestContext;
    identity: DEntryIdentity;
    binding: Binding;
    assertCurrent(signal: AbortSignal): Promise<void>;
    prepareOwner?: DEntryNativeDataPort['prepareScheduleOwner'];
    readSnapshot?: ResolvedDEntryNativeOwner['readScheduleSnapshot'];
  },
  directory = readPersonAutomationRoster,
  findRoot = getDEntryPageNativeRoot,
) {
  const local = source.identity.employeeInstanceId;
  const readDirectory = (signal: AbortSignal) =>
    directory(source.context, signal);
  async function identifyTarget(employee: Employee, signal: AbortSignal) {
    const context = { ...source.context, workspaceId: employee.workspaceId };
    const identity = await deps.identity(context, {
      workspaceId: employee.workspaceId,
      employeeInstanceId: employee.id,
    });
    if (
      identity.personId !== source.identity.personId ||
      identity.organizationId !== source.identity.organizationId ||
      identity.workspaceId !== employee.workspaceId ||
      identity.employeeInstanceId !== employee.id ||
      identity.threadId !== null
    )
      throw new DataAccessError('authorization_denied');
    signal.throwIfAborted();
    return { context, identity };
  }

  async function getTarget(
    { context, identity }: Awaited<ReturnType<typeof identifyTarget>>,
    signal: AbortSignal,
    startUnopened: boolean,
  ) {
    const resolve = () =>
      currentDEntryNativeOwner(deps.owners, context, identity, signal);
    const target = await resolve().catch(async (error: unknown) => {
      signal.throwIfAborted();
      if (
        !startUnopened ||
        identity.employeeInstanceId === local ||
        !source.prepareOwner ||
        !missingScheduleOwner(error)
      )
        throw error;
      try {
        await source.prepareOwner(
          {
            context,
            identity,
            binding: source.binding,
            assertSource: source.assertCurrent,
          },
          signal,
        );
      } catch (cause) {
        signal.throwIfAborted();
        if (transientNativeFailure(cause)) throw new DEntryNativeUnavailable();
        throw cause;
      }
      return resolve();
    });
    if (!sameDEntryVmBinding(source.binding, target.view.receipt.binding))
      throw new PersonVmError('LEASE_LOST');
    if (!target.view.controlReady || !target.owner.runSchedule)
      throw new DEntryNativeUnavailable();
    const run = target.owner.runSchedule.bind(target.owner);
    return {
      identity,
      context,
      signal: target.signal,
      run,
      readTask: target.owner.readScheduleTask?.bind(target.owner),
      async authorize(caller: AbortSignal) {
        const active = AbortSignal.any([caller, target.signal]);
        await source.assertCurrent(active);
        await target.owner.assertCurrent(context, active);
        active.throwIfAborted();
      },
    };
  }

  type NativeCatalogs = Awaited<
    ReturnType<NonNullable<DEntryNativeOwnerPort['resolveScheduleCatalogs']>>
  >;
  async function readCatalog(
    employee: Employee,
    signal: AbortSignal,
    includeUnopened: boolean,
    batch?: { identity: DEntryIdentity; owner: NativeCatalogs },
  ) {
    try {
      if (batch) {
        return {
          employee: { ...employee, available: true },
          records: (await batch.owner.read(batch.identity)).filter(
            isFixedSessionSchedule,
          ),
          selection: undefined,
          authorize: undefined,
        };
      }
      const selection = await identifyTarget(employee, signal);
      const target = await getTarget(selection, signal, false).catch(
        (error: unknown) => {
          signal.throwIfAborted();
          if (
            includeUnopened &&
            source.readSnapshot &&
            employee.id !== local &&
            missingScheduleOwner(error)
          )
            return undefined;
          throw error;
        },
      );
      const authorize =
        target?.authorize ??
        (async (active: AbortSignal) => {
          await source.assertCurrent(active);
          const current = await identifyTarget(employee, active);
          if (!sameDEntryIdentity(current.identity, selection.identity))
            throw new DataAccessError('authorization_denied');
        });
      const reading = target?.signal ?? signal;
      const records = await (async () => {
        if (!target) {
          await authorize(reading);
          return source.readSnapshot!(employee.id, reading);
        }
        const result = await target.run('schedule/catalog', {}, reading);
        if (!result.ok) throw new DEntryNativeUnavailable();
        return TYPERT_REMOTE.methods['schedule/catalog'].result
          .create()
          .parse(result.value);
      })();
      await authorize(signal);
      return {
        employee: { ...employee, available: true },
        records: records.filter(isFixedSessionSchedule),
        selection,
        authorize,
      };
    } catch (error) {
      signal.throwIfAborted();
      const oversized = error instanceof DEntryScheduleSnapshotTooLarge;
      if (!oversized && !unavailable(error) && !transientNativeFailure(error))
        throw error;
      return {
        employee: {
          ...employee,
          available: false,
          ...(oversized && { snapshotTooLarge: true }),
        },
        records: [],
        selection: undefined,
        authorize: undefined,
      };
    }
  }

  function linkKey(employeeId: string, sessionId: string) {
    return JSON.stringify([employeeId, sessionId]);
  }

  type Link = { threadId?: string; sessionTitle?: string };
  async function readFixtureLinks(
    catalogs: readonly Awaited<ReturnType<typeof readCatalog>>[],
    signal: AbortSignal,
  ) {
    const links = await joinAll(
      catalogs.flatMap(({ employee, records, selection }) =>
        selection
          ? [...new Set(records.map(({ target }) => target.sessionId))].map(
              async (nativeId) => {
                try {
                  const root = await findRoot(
                    selection.context,
                    selection.identity,
                    source.binding.vmId,
                    nativeId,
                    {
                      includeTitle: true,
                    },
                  );
                  signal.throwIfAborted();
                  if (
                    root?.rootNativeSessionId === nativeId &&
                    root.vmId === source.binding.vmId &&
                    sameDEntryIdentity(root.identity, {
                      ...selection.identity,
                      threadId: root.identity.threadId,
                    })
                  )
                    return [
                      linkKey(employee.id, nativeId),
                      {
                        threadId: root.identity.threadId ?? undefined,
                        sessionTitle: root.sessionTitle,
                      },
                    ] as const;
                } catch (error) {
                  signal.throwIfAborted();
                  if (!unavailable(error)) throw error;
                }
              },
            )
          : [],
      ),
    );
    return new Map<string, Link>(links.filter((entry) => entry !== undefined));
  }

  function mapCatalogRows(
    catalogs: readonly Awaited<ReturnType<typeof readCatalog>>[],
    links: ReadonlyMap<string, Link>,
  ) {
    return catalogs.flatMap(({ employee, records }) =>
      records.flatMap((row) => {
        const { sessionId } = row.target;
        const link = links.get(linkKey(employee.id, sessionId));
        if (!link) return [];
        // The adapter namespace may never originate in a guest reply.
        if (row.id.startsWith(aliasPrefix) || sessionId.startsWith(aliasPrefix))
          throw new DEntryNativeUnavailable();
        const record =
          employee.id === local
            ? row
            : {
                ...row,
                id: alias(employee, row.id),
                target: {
                  kind: 'session' as const,
                  sessionId: alias(employee, sessionId),
                },
                involvedSessionIds: [alias(employee, sessionId)],
                ...(row.lastDelivery && {
                  lastDelivery: {
                    ...row.lastDelivery,
                    targetSessionId: alias(employee, sessionId),
                  },
                }),
              };
        return [
          {
            record,
            fact: {
              ...link,
              id: record.id,
              sessionId: record.target.sessionId,
              employeeId: employee.id,
            },
          },
        ];
      }),
    );
  }

  return async (
    endpoint: NativeScheduleAction,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ScheduleReply> => {
    await source.assertCurrent(signal);
    if (endpoint === 'schedule/catalog') {
      const { includeUnopened, ...native } = args;
      const includeSnapshots =
        z.literal(true).optional().parse(includeUnopened) === true;
      TYPERT_REMOTE.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(native);
      const canBatch =
        directory === readPersonAutomationRoster &&
        deps.owners.resolveScheduleCatalogs;
      const anchor =
        canBatch &&
        (await readDEntryPageScheduleRoster(source.context, signal));
      const keys = anchor ? anchor.roster.map(({ identity }) => identity) : [];
      const localIdentity = keys.find((identity) =>
        sameDEntryIdentity(identity, { ...source.identity, threadId: null }),
      );
      if (anchor && !localIdentity)
        throw new DataAccessError('authorization_denied');
      const nativeCatalogs =
        anchor &&
        (await canBatch!(
          source.context,
          source.binding,
          localIdentity!,
          keys,
          includeSnapshots,
          signal,
        ));
      const roster = anchor
        ? anchor.roster.map(({ employee }) => employee)
        : await readDirectory(signal);
      const catalogs = await joinAll(
        roster.map((employee, index) =>
          readCatalog(
            employee,
            signal,
            includeSnapshots,
            nativeCatalogs
              ? { owner: nativeCatalogs, identity: keys[index]! }
              : undefined,
          ),
        ),
      );
      const sessions = catalogs.flatMap(({ employee, records }) =>
        [...new Set(records.map(({ target }) => target.sessionId))].map(
          (nativeSessionId) => ({
            employeeId: employee.id,
            nativeSessionId,
          }),
        ),
      );
      const readAnchors = (active: AbortSignal) =>
        readDEntryPageScheduleRoster(source.context, active, {
          vmId: source.binding.vmId,
          sessions,
        });
      const proven = nativeCatalogs && (await readAnchors(signal));
      if (proven && !isDeepStrictEqual(proven.roster, anchor && anchor.roster))
        throw new DataAccessError('authorization_denied');
      const links = proven
        ? new Map(
            [...proven.roots].map(
              ([key, pin]) =>
                [
                  key,
                  {
                    threadId: pin.identity.threadId ?? undefined,
                    sessionTitle: pin.sessionTitle,
                  },
                ] as const,
            ),
          )
        : await readFixtureLinks(catalogs, signal);
      const rows = mapCatalogRows(catalogs, links);
      if (new Set(rows.map(({ fact }) => fact.id)).size !== rows.length)
        throw new DEntryNativeUnavailable();
      return {
        result: { ok: true, value: rows.map(({ record }) => record) },
        directory: {
          employees: catalogs.map(({ employee }) => employee),
          tasks: rows.map(({ fact }) => fact),
        },
        async authorize(active) {
          if (nativeCatalogs && proven) {
            await source.assertCurrent(active);
            await nativeCatalogs.assertCurrent(active);
            const current = await readAnchors(active);
            if (!isDeepStrictEqual(proven, current))
              throw new DataAccessError('authorization_denied');
            return;
          }
          await joinAll(
            catalogs.flatMap(({ authorize }) =>
              authorize ? [authorize(active)] : [],
            ),
          );
          const current = await readDirectory(active);
          if (
            roster.length !== current.length ||
            roster.some(
              (employee, index) =>
                employee.id !== current[index]?.id ||
                employee.workspaceId !== current[index]?.workspaceId ||
                employee.name !== current[index]?.name,
            )
          )
            throw new DataAccessError('authorization_denied');
        },
      };
    }

    const method = TYPERT_REMOTE.methods[endpoint];
    const { request } = method.input({ strict: true }).create().parse(args);
    const id = unalias(request.id, local);
    const employee = (await readDirectory(signal)).find(
      ({ id: employeeId }) => employeeId === id.employee,
    );
    if (!employee) throw new DataAccessError('authorization_denied');
    const native = { ...request, id: id.value };
    const selection = await identifyTarget(employee, signal);
    let target;
    try {
      target = await getTarget(
        selection,
        signal,
        endpoint !== 'schedule/history',
      );
      await target.authorize(signal);
    } catch (error) {
      signal.throwIfAborted();
      if (!unavailable(error)) throw error;
      // The native mutation has not been called. A joined unavailable owner
      // gets a definitive retryable reply; unknown cleanup or writes do not.
      return {
        result: {
          ok: false,
          error: {
            code: 'schedule/unavailable',
            message: 'ENTRY_ACTION_UNAVAILABLE',
            details: {},
          },
        },
        authorize: source.assertCurrent,
      };
    }
    if (!target.readTask) throw new DEntryNativeUnavailable();
    const task = await target.readTask(id.value, target.signal);
    if (!task || task.id !== id.value || !isFixedSessionSchedule(task))
      throw new DataAccessError('authorization_denied');
    const expectedRoot = task.target.sessionId;
    const root = await findRoot(
      selection.context,
      selection.identity,
      source.binding.vmId,
      expectedRoot,
    );
    if (
      !root ||
      root.rootNativeSessionId !== expectedRoot ||
      root.vmId !== source.binding.vmId ||
      !sameDEntryIdentity(root.identity, {
        ...selection.identity,
        threadId: root.identity.threadId,
      })
    )
      throw new DataAccessError('authorization_denied');
    await target.authorize(target.signal);
    const result = await target.run(
      endpoint,
      { request: native, boundSessionId: expectedRoot },
      target.signal,
    );
    if (!result.ok || id.employee === local)
      return { result, authorize: target.authorize };
    const value = method.result.create().parse(result.value);
    return {
      result: {
        ok: true,
        value:
          'id' in value
            ? {
                ...value,
                id: request.id,
                ...(isFixedScheduleReply(value) && {
                  target: {
                    kind: 'session',
                    sessionId: alias(employee, expectedRoot),
                  },
                  involvedSessionIds: [alias(employee, expectedRoot)],
                  ...(value.lastDelivery && {
                    lastDelivery: {
                      ...value.lastDelivery,
                      targetSessionId: alias(employee, expectedRoot),
                    },
                  }),
                }),
                ...('records' in value && {
                  records: value.records.map((row) => ({
                    ...row,
                    targetSessionId: alias(employee, row.targetSessionId),
                  })),
                }),
              }
            : value,
      },
      authorize: target.authorize,
    };
  };
}
