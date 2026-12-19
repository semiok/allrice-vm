import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule';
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
  readPersonAutomationRoster,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import type { ConnectionRpcResult } from '@deepseek-ai/dsh-client-connection';
import { z } from 'zod';
import {
  DEntryNativeUnavailable,
  DEntryScheduleSnapshotTooLarge,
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
      async authorize(caller: AbortSignal) {
        const active = AbortSignal.any([caller, target.signal]);
        await source.assertCurrent(active);
        await target.owner.assertCurrent(context, active);
        active.throwIfAborted();
      },
    };
  }

  async function readCatalog(
    employee: Employee,
    signal: AbortSignal,
    includeUnopened: boolean,
  ) {
    try {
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
      })().catch((error: unknown) => {
        reading.throwIfAborted();
        if (transientNativeFailure(error)) throw new DEntryNativeUnavailable();
        throw error;
      });
      const scoped = records.filter(isFixedSessionSchedule);
      const ids = [...new Set(scoped.map(({ target }) => target.sessionId))];
      const links = new Map(
        await joinAll(
          ids.map(async (nativeId) => {
            try {
              const root = await findRoot(
                selection.context,
                selection.identity,
                source.binding.vmId,
                nativeId,
                { includeTitle: true },
              );
              reading.throwIfAborted();
              return [
                nativeId,
                root &&
                root.rootNativeSessionId === nativeId &&
                root.vmId === source.binding.vmId &&
                sameDEntryIdentity(root.identity, {
                  ...selection.identity,
                  threadId: root.identity.threadId,
                })
                  ? {
                      threadId: root.identity.threadId ?? undefined,
                      sessionTitle: root.sessionTitle,
                    }
                  : undefined,
              ] as const;
            } catch (error) {
              reading.throwIfAborted();
              if (!unavailable(error)) throw error;
              return [nativeId, undefined] as const;
            }
          }),
        ),
      );
      await authorize(signal);
      return {
        employee: { ...employee, available: true },
        authorize,
        rows: scoped.flatMap((record) => {
          const { sessionId } = record.target;
          const link = links.get(sessionId);
          if (!link) return [];
          // Reserve the adapter namespace, even for local IDs that require
          // no translation. Never let a guest create a cross-owner alias.
          if (
            record.id.startsWith(aliasPrefix) ||
            sessionId.startsWith(aliasPrefix)
          )
            throw new DEntryNativeUnavailable();
          const translated =
            employee.id === local
              ? record
              : {
                  ...record,
                  id: alias(employee, record.id),
                  target: {
                    kind: 'session' as const,
                    sessionId: alias(employee, sessionId),
                  },
                  involvedSessionIds: [alias(employee, sessionId)],
                  ...(record.lastDelivery && {
                    lastDelivery: {
                      ...record.lastDelivery,
                      targetSessionId: alias(employee, sessionId),
                    },
                  }),
                };
          return [
            {
              record: translated,
              fact: {
                id: translated.id,
                sessionId: translated.target.sessionId,
                employeeId: employee.id,
                threadId: link?.threadId,
                sessionTitle: link.sessionTitle,
              },
            },
          ];
        }),
      };
    } catch (error) {
      signal.throwIfAborted();
      const oversized = error instanceof DEntryScheduleSnapshotTooLarge;
      if (!oversized && !unavailable(error)) throw error;
      return {
        employee: {
          ...employee,
          available: false,
          ...(oversized && { snapshotTooLarge: true }),
        },
        rows: [],
        authorize: undefined,
      };
    }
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
      const roster = await readDirectory(signal);
      const catalogs = await joinAll(
        roster.map((employee) =>
          readCatalog(employee, signal, includeSnapshots),
        ),
      );
      const rows = catalogs.flatMap(({ rows }) => rows);
      if (new Set(rows.map(({ fact }) => fact.id)).size !== rows.length)
        throw new DEntryNativeUnavailable();
      return {
        result: { ok: true, value: rows.map(({ record }) => record) },
        directory: {
          employees: catalogs.map(({ employee }) => employee),
          tasks: rows.map(({ fact }) => fact),
        },
        async authorize(active) {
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
    const catalog = await target.run('schedule/catalog', {}, target.signal);
    if (!catalog.ok) throw new DEntryNativeUnavailable();
    const task = TYPERT_REMOTE.methods['schedule/catalog'].result
      .create()
      .parse(catalog.value)
      .find((row) => row.id === id.value);
    if (!task || !isFixedSessionSchedule(task))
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
