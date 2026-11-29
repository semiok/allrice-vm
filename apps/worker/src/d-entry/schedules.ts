import {
  sameDEntryIdentity,
  type RequestContext,
  type DEntryIdentity,
} from '@allrice/contracts';
import {
  DataAccessError,
  EmployeeInstanceError,
  getDEntryPageNativeRoot,
  readDEntryEmployeeDirectory,
} from '@allrice/database';
import { PersonVmError } from '@allrice/person-vm';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-schedule/remote';
import type { ScheduleCatalogEntry } from '@deepseek-ai/dsh-schedule';
import { z } from 'zod';
import {
  DEntryNativeUnavailable,
  currentDEntryNativeOwner,
  sameDEntryVmBinding,
} from './native-owner.js';
import type { DEntryHttpDependencies } from './http.js';

export const scheduleEndpoints = [
  'schedule/catalog',
  'schedule/history',
  'schedule/update',
  'schedule/delete',
] as const;
export type NativeScheduleAction = (typeof scheduleEndpoints)[number];

type Binding = Awaited<
  ReturnType<typeof currentDEntryNativeOwner>
>['view']['receipt']['binding'];

const selectionFor = (identity: DEntryIdentity) => ({
  workspaceId: identity.workspaceId,
  employeeInstanceId: identity.employeeInstanceId,
  ...(identity.threadId && { threadId: identity.threadId }),
});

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

const aliasPrefix = 'allrice-schedule:';
function alias(employee: string, value: string) {
  return aliasPrefix + employee + ':' + value;
}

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

export function createDEntryScheduleReader(
  deps: Pick<DEntryHttpDependencies, 'identity' | 'owners'>,
  source: {
    context: RequestContext;
    identity: DEntryIdentity;
    binding: Binding;
    assertCurrent(signal: AbortSignal): Promise<void>;
  },
  directory = readDEntryEmployeeDirectory,
  findRoot = getDEntryPageNativeRoot,
) {
  const local = source.identity.employeeInstanceId;
  const selection = selectionFor(source.identity);
  async function getTarget(employeeInstanceId: string, signal: AbortSignal) {
    const identity = await deps.identity(source.context, {
      workspaceId: source.identity.workspaceId,
      employeeInstanceId,
    });
    if (
      identity.personId !== source.identity.personId ||
      identity.organizationId !== source.identity.organizationId ||
      identity.workspaceId !== source.identity.workspaceId ||
      identity.employeeInstanceId !== employeeInstanceId ||
      identity.threadId !== null
    )
      throw new DataAccessError('authorization_denied');
    const target = await currentDEntryNativeOwner(
      deps.owners,
      source.context,
      identity,
      signal,
    );
    if (!sameDEntryVmBinding(source.binding, target.view.receipt.binding))
      throw new DEntryNativeUnavailable();
    return { ...target, identity };
  }

  async function getRoster(signal: AbortSignal) {
    const roster = await directory(source.context, selection, signal);
    return roster.employees.map(({ instanceId, currentVersion }) => ({
      id: instanceId,
      name: currentVersion.manifest.name,
    }));
  }

  async function assertTarget(
    target: Awaited<ReturnType<typeof getTarget>>,
    signal: AbortSignal,
  ) {
    await source.assertCurrent(signal);
    await target.owner.assertCurrent(source.context, signal);
    signal.throwIfAborted();
  }

  async function findThread(
    identity: DEntryIdentity,
    nativeSessionId: string,
    signal: AbortSignal,
  ) {
    const root = await findRoot(
      source.context,
      identity,
      source.binding.vmId,
      nativeSessionId,
    );
    signal.throwIfAborted();
    if (
      !root ||
      root.rootNativeSessionId !== nativeSessionId ||
      root.vmId !== source.binding.vmId ||
      !sameDEntryIdentity(root.identity, {
        ...identity,
        threadId: root.identity.threadId,
      })
    )
      return undefined;
    return root.identity.threadId ?? undefined;
  }

  return async (
    endpoint: NativeScheduleAction,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => {
    await source.assertCurrent(signal);
    if (endpoint === 'schedule/catalog') {
      TYPERT_REMOTE.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(args);
      const roster = await getRoster(signal);
      const catalogs = await Promise.all(
        roster.map(async (employee) => {
          try {
            const target = await getTarget(employee.id, signal);
            if (!target.owner.runSchedule) throw new DEntryNativeUnavailable();
            const result = await target.owner.runSchedule(
              endpoint,
              {},
              target.signal,
            );
            if (!result.ok) throw new DEntryNativeUnavailable();
            const records = TYPERT_REMOTE.methods[endpoint].result
              .create()
              .parse(result.value);
            const foreign = employee.id !== local;
            const ids = [...new Set(records.map((record) => record.sessionId))];
            const links = new Map(
              await Promise.all(
                ids.map(
                  async (id) =>
                    [
                      id,
                      await findThread(
                        target.identity,
                        id,
                        target.signal,
                      ).catch((error: unknown) => {
                        target.signal.throwIfAborted();
                        if (!unavailable(error)) throw error;
                        return undefined;
                      }),
                    ] as const,
                ),
              ),
            );
            await assertTarget(target, target.signal);
            return {
              ...employee,
              target,
              records: records.map((record) => {
                if (
                  record.id.startsWith(aliasPrefix) ||
                  record.sessionId.startsWith(aliasPrefix)
                )
                  throw new DEntryNativeUnavailable();
                return {
                  record: foreign
                    ? {
                        ...record,
                        id: alias(employee.id, record.id),
                        sessionId: alias(employee.id, record.sessionId),
                      }
                    : record,
                  threadId: links.get(record.sessionId),
                };
              }),
            };
          } catch (error) {
            signal.throwIfAborted();
            if (!unavailable(error)) throw error;
            return { ...employee, target: undefined, records: [] };
          }
        }),
      );
      const currentIds = new Set((await getRoster(signal)).map(({ id }) => id));
      const records = [];
      const employees = [];
      for (const employee of catalogs) {
        if (!currentIds.has(employee.id)) continue;
        if (employee.target)
          await assertTarget(employee.target, employee.target.signal);
        employees.push({
          id: employee.id,
          name: employee.name,
          available: !!employee.target,
        });
        for (const { record, threadId } of employee.records) {
          records.push({
            record,
            fact: {
              id: record.id,
              sessionId: record.sessionId,
              employeeId: employee.id,
              threadId,
            },
          });
        }
      }
      return {
        result: {
          ok: true as const,
          value: records.map(({ record }) => record),
        },
        directory: { employees, tasks: records.map(({ fact }) => fact) },
      };
    }
    const method = TYPERT_REMOTE.methods[endpoint];
    const { request } = method.input({ strict: true }).create().parse(args);
    const id = unalias(request.id, local);
    const session = unalias(request.sessionId, local);
    if (id.employee !== session.employee)
      throw new DataAccessError('authorization_denied');
    const target = await getTarget(id.employee, signal);
    if (!target.owner.runSchedule) throw new DEntryNativeUnavailable();
    await assertTarget(target, target.signal);
    const nativeRequest: Record<string, unknown> = {
      ...request,
      id: id.value,
      sessionId: session.value,
    };
    if (endpoint === 'schedule/update') {
      const {
        request: { expected },
      } = TYPERT_REMOTE.methods[endpoint]
        .input({ strict: true })
        .create()
        .parse(args);
      if (expected.id !== request.id)
        throw new DataAccessError('authorization_denied');
      nativeRequest.expected = {
        ...expected,
        id: id.value as ScheduleCatalogEntry['id'],
      };
    }
    const result = await target.owner.runSchedule(
      endpoint,
      { request: nativeRequest },
      target.signal,
    );
    await assertTarget(target, target.signal);
    if (!result.ok || id.employee === local) return { result };
    const native = method.result.create().parse(result.value);
    const value =
      'id' in native
        ? {
            ...native,
            id: request.id,
            ...('record' in native && {
              record: { ...native.record, id: request.id },
            }),
          }
        : native;
    return { result: { ok: true as const, value } };
  };
}
