import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button, StatusNotice } from '@allrice/ui/workbench';
import { IconEditOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  brandMediaModule,
  brandMediaRelease,
  EmployeeModuleBindingSchema,
  UuidSchema,
  type EmployeeModuleBinding,
} from '@allrice/contracts';
import { z } from 'zod';
import {
  brandMediaModuleEntrySchema,
  createBrandMediaModuleClient,
} from '../../../apps/web/app/chatflow/brand-media/frontend-module-entry';
import {
  BrandMediaRequestError,
  readBrandMediaResponse,
} from '../../../apps/web/app/chatflow/brand-media/frontend-request';
import { sameEmployeePluginGrant } from './employee-plugin-carrier-authority';
import {
  employeePluginDirectoryChanged,
  employeePluginGrantChanged,
} from './employee-plugin-carrier-http';
import {
  useCurrentEmployeeIds,
  type EmployeeBindingReceipt,
} from './employee-vocational-controls';
import type { VocationalPlugin } from './employee-vocational-plugin-card';
import {
  panelReadAccessLoss,
  panelReadDenied,
  panelReadRetryable,
  type VocationalPanelCache,
} from './employee-vocational-panel-cache';
import {
  vocationalSkillHeaders,
  vocationalRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

type Entry = z.infer<typeof brandMediaModuleEntrySchema>;
const emptyEntries: ReadonlyMap<string, Entry | null> = new Map();
const shelfSchema = z.object({
  bindings: z.array(
    z.object({ instanceId: UuidSchema, entry: brandMediaModuleEntrySchema }),
  ),
});
type Change = Readonly<{
  employeeId: string;
  requestId: string;
  enabled: boolean;
  revision: number | undefined;
}>;
type PendingChange = Readonly<{
  change: Change;
  remaining: readonly Change[];
  attempted: boolean;
}>;
export type BrandMediaPendingChanges = Map<string, PendingChange>;

function deferRemaining(
  pending: BrandMediaPendingChanges,
  employees: ReadonlySet<string>,
  changes: readonly Change[],
) {
  const [change, ...remaining] = changes.filter(
    ({ employeeId }) => employees.has(employeeId) && !pending.has(employeeId),
  );
  if (change)
    pending.set(change.employeeId, { change, remaining, attempted: false });
}

const bindingReceiptSchema = z.object({
  binding: EmployeeModuleBindingSchema,
  replayed: z.boolean(),
});

function owns(
  binding: EmployeeModuleBinding,
  scope: VocationalSkillScope,
  employeeId: string,
) {
  return (
    binding.organizationId === scope.organizationId &&
    binding.workspaceId === scope.workspaceId &&
    binding.ownerId === scope.personId &&
    binding.instanceId === employeeId
  );
}

function isCurrentRelease({ release, revision }: EmployeeModuleBinding) {
  return sameEmployeePluginGrant(
    { release, revision },
    { release: brandMediaRelease, revision },
  );
}

function isEnabled(entry: Entry | null | undefined) {
  return !!entry?.enabled && !!entry.binding && isCurrentRelease(entry.binding);
}

function employeeRevision(entry: Entry | null | undefined) {
  return entry ? String(entry.binding?.revision ?? 'unbound') : undefined;
}

function isWritable(entry: Entry | null | undefined) {
  if (!entry) return false;
  return entry.binding
    ? isCurrentRelease(entry.binding) &&
        (entry.enabled || !!entry.binding.revokedAt)
    : entry.available;
}

function brandEmployeeScope(scope: VocationalSkillScope, id: string) {
  return id === scope.employeeInstanceId
    ? scope
    : { ...scope, employeeInstanceId: id, threadId: undefined };
}

async function requestBrandMedia(
  scope: VocationalSkillScope,
  url: string,
  options?: RequestInit,
) {
  const response = await fetch(url, {
    cache: 'no-store',
    ...options,
    headers: {
      ...vocationalSkillHeaders(scope),
      'Content-Type': 'application/json',
    },
  });
  if (!response.ok) {
    const failure = vocationalRequestError(response);
    if (panelReadDenied(failure)) {
      void response.body?.cancel().catch(() => {});
      throw Object.assign(
        new BrandMediaRequestError(
          'Brand Media request failed',
          failure.status,
        ),
        { panelAccessLoss: failure.panelAccessLoss },
      );
    }
  }
  try {
    return await readBrandMediaResponse(response);
  } catch (error) {
    const { panelAccessLoss } = vocationalRequestError(response);
    if (error instanceof BrandMediaRequestError && panelAccessLoss)
      throw Object.assign(error, { panelAccessLoss });
    if (!response.ok && error instanceof SyntaxError)
      throw new BrandMediaRequestError(
        'Brand Media request failed',
        response.status,
      );
    throw error;
  }
}

export async function readBrandMediaBindingShelf(
  scope: VocationalSkillScope,
  ids: readonly string[],
  signal: AbortSignal,
) {
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    view: 'vocational',
  });
  for (const id of ids) query.append('employeeId', id);
  const url =
    '/api/v1/employee-instances/' +
    encodeURIComponent(scope.employeeInstanceId) +
    '/modules?' +
    query;
  const { bindings } = shelfSchema.parse(
    await requestBrandMedia(scope, url, { signal }),
  );
  const snapshot = new Map(
    bindings.map(({ instanceId, entry }) => [instanceId, entry]),
  );
  if (
    snapshot.size !== ids.length ||
    bindings.length !== ids.length ||
    ids.some((id) => !snapshot.has(id)) ||
    bindings.some(
      ({ instanceId, entry }) =>
        entry.descriptor.id !== brandMediaRelease.moduleId ||
        (entry.binding && !owns(entry.binding, scope, instanceId)),
    )
  )
    throw new BrandMediaRequestError('Access denied', 403);
  return snapshot;
}

export function loadVocationalBrandMedia(
  cache: VocationalPanelCache,
  scope: VocationalSkillScope,
  roster: readonly string[],
  variant: string,
  signal: AbortSignal,
) {
  return cache.load(
    scope,
    'brand-media',
    signal,
    async (active) => {
      try {
        return await readBrandMediaBindingShelf(scope, roster, active);
      } catch (cause) {
        if (roster.length <= 1 || panelReadAccessLoss(cause) !== 'employee')
          throw cause;
        active.throwIfAborted();
        cache.restrictPluginRoster(scope);
        throw new DOMException('Employee roster superseded', 'AbortError');
      }
    },
    { variant, roster },
  );
}

export function useVocationalBrandMedia({
  scope,
  scopeSignal,
  cache,
  roster,
  variant,
  employees,
  pendingChanges,
  canManage,
  active,
  refresh,
  open,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  cache: VocationalPanelCache;
  roster: readonly string[];
  variant: string | undefined;
  employees: readonly { id: string; name: string }[];
  pendingChanges: BrandMediaPendingChanges;
  canManage: boolean;
  active: boolean;
  refresh: number;
  open(signal: AbortSignal, launcher: HTMLElement): Promise<void>;
}): VocationalPlugin {
  const clients = useMemo(
    () =>
      new Map(
        employees.map(({ id }) => [
          id,
          createBrandMediaModuleClient(
            {
              organizationId: scope.organizationId,
              ownerId: scope.personId,
              workspaceId: scope.workspaceId,
              instanceId: id,
              panelThreadId:
                id === scope.employeeInstanceId ? scope.threadId : undefined,
              headers: vocationalSkillHeaders(scope),
            },
            (url, options) => requestBrandMedia(scope, url, options),
          ),
        ]),
      ),
    [employees, scope],
  );
  const [loaded, setEntries] = useState<ReadonlyMap<string, Entry | null>>();
  const entries =
    loaded ??
    (active && variant !== undefined
      ? cache.get<ReadonlyMap<string, Entry>>(scope, 'brand-media', variant)
      : undefined) ??
    emptyEntries;
  const [readFailures, setReadFailures] = useState<
    ReadonlyMap<string, 'retry' | 'denied' | 'error'>
  >(new Map());
  const latest = useRef(entries);
  const confirmedToggles = useRef(new Map<string, boolean>());
  const reading = useRef<ReadonlySet<string>>(new Set());
  const [readPending, setReadPending] = useState(reading.current);
  const liveEmployees = useCurrentEmployeeIds(employees);
  const canWrite = useRef(canManage);
  useLayoutEffect(() => {
    canWrite.current = canManage;
  }, [canManage]);
  useLayoutEffect(() => {
    for (const id of confirmedToggles.current.keys())
      if (!liveEmployees.current.has(id)) confirmedToggles.current.delete(id);
    for (const [id, pending] of pendingChanges) {
      if (liveEmployees.current.has(id)) continue;
      pendingChanges.delete(id);
      deferRemaining(pendingChanges, liveEmployees.current, pending.remaining);
    }
  }, [employees, liveEmployees, pendingChanges]);
  const lifetime = useRef<AbortSignal>(undefined);
  const writing = useRef(false);
  const opening = useRef<AbortController>(undefined);
  const writeEpoch = useRef(0);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [entryOpening, setEntryOpening] = useState(false);
  const [error, setError] = useState('');
  const reload = () => setRevision((value) => value + 1);

  useLayoutEffect(() => {
    if (!active) return;
    const owner = new AbortController();
    lifetime.current = AbortSignal.any([owner.signal, scopeSignal]);
    const invalidate = () => {
      cache.invalidate('brand-media');
      reload();
    };
    window.addEventListener(employeePluginDirectoryChanged, invalidate, {
      signal: lifetime.current,
    });
    return () => owner.abort();
  }, [active, cache, scopeSignal]);

  useLayoutEffect(() => {
    if (!active || !lifetime.current || variant === undefined || !roster.length)
      return;
    reading.current = new Set(roster);
    setReadPending(reading.current);
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, lifetime.current]);
    const epoch = writeEpoch.current;
    const before =
      (latest.current === emptyEntries &&
        cache.get<ReadonlyMap<string, Entry>>(scope, 'brand-media', variant)) ||
      latest.current;
    latest.current = before;
    const receive = (
      snapshot: ReadonlyMap<string, Entry> | undefined,
      failure?: 'retry' | 'denied' | 'error',
    ) => {
      if (signal.aborted || epoch !== writeEpoch.current) return;
      const settled = new Map(latest.current);
      for (const id of roster) {
        const entry = snapshot?.get(id) ?? null;
        const current = settled.get(id);
        if (
          !entry ||
          current === before.get(id) ||
          (entry.binding?.revision ?? 0) >= (current?.binding?.revision ?? 0)
        ) {
          if (failure !== 'retry' || !settled.has(id)) settled.set(id, entry);
          if (failure !== 'retry') confirmedToggles.current.delete(id);
        }
      }
      setReadFailures(
        new Map(failure ? roster.map((id) => [id, failure]) : []),
      );
      reading.current = new Set();
      setReadPending(reading.current);
      latest.current = settled;
      setEntries(settled);
    };
    void loadVocationalBrandMedia(cache, scope, roster, variant, signal).then(
      (snapshot) => receive(snapshot),
      (cause: unknown) =>
        receive(
          undefined,
          panelReadDenied(cause)
            ? 'denied'
            : panelReadRetryable(cause)
              ? 'retry'
              : 'error',
        ),
    );
    return () => read.abort();
  }, [active, cache, roster, scope, revision, refresh, variant]);

  // Keep installed rows mounted during revalidation. Their revisions and
  // entry actions still require a current authorized read.
  const hasBinding = roster.some((id) => !!entries.get(id)?.binding);
  const allowed = new Set(roster);
  const waitingForFirstRead = roster.some((id) => !entries.has(id));
  const loading = readPending.size > 0 || waitingForFirstRead;
  const failed =
    roster.length < employees.length ||
    employees.some(({ id }) => !readPending.has(id) && readFailures.has(id));
  const retryable = employees.some(
    ({ id }) => !readPending.has(id) && readFailures.get(id) === 'retry',
  );
  const pending = roster.flatMap((id) => {
    const change = pendingChanges.get(id);
    return change ? [change] : [];
  });
  const installed = hasBinding
    ? true
    : loading ||
        failed ||
        pending.some(
          ({ change, attempted }) => attempted && change.revision === undefined,
        )
      ? undefined
      : false;
  const fingerprint = (snapshot: ReadonlyMap<string, Entry | null>) =>
    JSON.stringify(
      employees.map(({ id }) => {
        const entry =
          !allowed.has(id) || reading.current.has(id)
            ? undefined
            : snapshot.get(id);
        return [
          id,
          isWritable(entry) && !pendingChanges.has(id),
          employeeRevision(entry),
        ];
      }),
    );

  function readableEntry(employeeId: string) {
    return !allowed.has(employeeId) ||
      reading.current.has(employeeId) ||
      readFailures.has(employeeId)
      ? undefined
      : latest.current.get(employeeId);
  }

  async function commit(
    plans: readonly (readonly Change[])[],
    receipt?: EmployeeBindingReceipt,
  ) {
    const signal = lifetime.current;
    if (
      !canWrite.current ||
      writing.current ||
      opening.current ||
      !signal ||
      signal.aborted
    )
      return false;
    if (!plans.some((plan) => plan.length)) return true;

    function forget(change: Change) {
      if (
        pendingChanges.get(change.employeeId)?.change.requestId ===
        change.requestId
      )
        pendingChanges.delete(change.employeeId);
    }
    const write = async (change: Change, remaining: readonly Change[]) => {
      const { employeeId, revision, requestId, enabled } = change;
      const prior = pendingChanges.get(employeeId);
      const queued = prior?.remaining ?? remaining;
      const client = clients.get(employeeId);
      const entry = readableEntry(employeeId);
      if (!liveEmployees.current.has(employeeId) || !client) return false;
      if (!entry) {
        if (!prior)
          pendingChanges.set(employeeId, {
            change,
            remaining,
            attempted: false,
          });
        return false;
      }
      if (!isWritable(entry)) {
        if (!prior?.attempted) forget(change);
        return false;
      }
      if (
        !prior?.attempted &&
        employeeRevision(entry) !== String(revision ?? 'unbound')
      ) {
        forget(change);
        const reached = isEnabled(entry) === enabled;
        if (reached && !remaining.length)
          deferRemaining(pendingChanges, liveEmployees.current, queued);
        return reached;
      }

      pendingChanges.set(employeeId, {
        change,
        remaining: queued,
        attempted: true,
      });
      try {
        cache.invalidate('brand-media');
        const { binding } = bindingReceiptSchema.parse(
          revision === undefined
            ? await client.addFromPanel(requestId, signal)
            : await client.setEnabled(requestId, enabled, revision, signal),
        );
        signal.throwIfAborted();
        if (
          !owns(binding, scope, employeeId) ||
          !isCurrentRelease(binding) ||
          (binding.revokedAt === null) !== enabled ||
          (revision !== undefined && binding.revision !== revision + 1)
        )
          throw Error('Unexpected employee module receipt');
        forget(change);
        const observed = latest.current.get(employeeId);
        if (
          !liveEmployees.current.has(employeeId) ||
          !observed ||
          !isWritable(observed) ||
          (observed.binding &&
            (observed.binding.revision > binding.revision ||
              (observed.binding.revision === binding.revision &&
                observed.binding.revokedAt !== binding.revokedAt)))
        )
          return false;
        latest.current = new Map(latest.current).set(employeeId, {
          ...observed,
          binding,
          enabled,
        });
        setEntries(latest.current);
        confirmedToggles.current.set(employeeId, enabled);
        receipt?.(employeeId);
        if (employeeId === scope.employeeInstanceId && scope.threadId)
          window.dispatchEvent(
            new Event(
              employeePluginGrantChanged({
                ...scope,
                threadId: scope.threadId,
              }),
            ),
          );
        // Single-employee recovery settles only that employee's request.
        // Any other employees selected in the earlier action can resume separately.
        if (!remaining.length)
          deferRemaining(pendingChanges, liveEmployees.current, queued);
        return true;
      } catch (cause) {
        if (!signal.aborted && panelReadDenied(cause)) {
          cache.readFailed(
            brandEmployeeScope(scope, employeeId),
            'brand-media',
            cause,
          );
          confirmedToggles.current.delete(employeeId);
        }
        if (
          !signal.aborted &&
          cause instanceof BrandMediaRequestError &&
          cause.status < 500 &&
          cause.status !== 408
        ) {
          forget(change);
          latest.current = new Map(latest.current).set(employeeId, null);
          setEntries(latest.current);
        }
        return false;
      }
    };

    writing.current = true;
    writeEpoch.current++;
    setSaving(true);
    setError('');
    let complete = true;
    try {
      for (const plan of plans) {
        for (const [index, change] of plan.entries()) {
          if (signal.aborted || !canWrite.current) return false;
          const pending = pendingChanges.get(change.employeeId);
          if (pending && pending.change.requestId !== change.requestId)
            continue;
          if (liveEmployees.current.has(change.employeeId)) {
            if (await write(change, plan.slice(index + 1))) continue;
            if (liveEmployees.current.has(change.employeeId)) {
              complete = false;
              break;
            }
          }
          forget(change);
        }
      }
      if (!complete && !signal.aborted)
        setError('部分员工设置未能确认，请核对启用状态。');
      return complete;
    } finally {
      writing.current = false;
      writeEpoch.current++;
      cache.invalidate('brand-media');
      if (!signal.aborted) {
        setSaving(false);
        window.dispatchEvent(new Event(employeePluginDirectoryChanged));
      }
    }
  }

  function plan(ids: readonly string[], enabled: (id: string) => boolean) {
    return employees.flatMap(({ id: employeeId }) => {
      const entry = readableEntry(employeeId);
      const next = enabled(employeeId);
      if (
        !ids.includes(employeeId) ||
        pendingChanges.has(employeeId) ||
        !isWritable(entry) ||
        isEnabled(entry) === next
      )
        return [];
      return [
        {
          employeeId,
          requestId: crypto.randomUUID(),
          enabled: next,
          revision: entry?.binding?.revision,
        },
      ];
    });
  }

  async function openWorkspace(launcher: HTMLElement) {
    const signal = lifetime.current;
    if (
      !scope.threadId ||
      !isEnabled(readableEntry(scope.employeeInstanceId)) ||
      !signal ||
      signal.aborted ||
      writing.current ||
      opening.current ||
      pendingChanges.has(scope.employeeInstanceId)
    )
      return;
    const attempt = new AbortController();
    opening.current = attempt;
    setEntryOpening(true);
    setError('');
    try {
      await open(AbortSignal.any([signal, attempt.signal]), launcher);
    } catch {
      if (!signal.aborted && !attempt.signal.aborted) {
        reload();
        setError('暂时无法打开品牌自媒体，请核对当前员工的权限。');
      }
    } finally {
      if (opening.current === attempt) {
        opening.current = undefined;
        if (!signal.aborted) setEntryOpening(false);
      }
    }
  }

  const current = readPending.has(scope.employeeInstanceId)
    ? undefined
    : entries.get(scope.employeeInstanceId);
  const recoverable = !saving && pending.length > 0;
  const hasUnconfirmed = pending.some(({ attempted }) => attempted);
  const hasWaiting = pending.some(({ attempted }) => !attempted);
  const readablePending = pending.filter(
    ({ attempted, change: { employeeId } }) =>
      attempted === hasUnconfirmed &&
      !readPending.has(employeeId) &&
      entries.get(employeeId),
  );
  return {
    id: brandMediaRelease.moduleId,
    title: brandMediaModule.displayName,
    description: '集中管理品牌内容的选题、稿件和发布排期。',
    version: brandMediaRelease.contentVersion,
    icon: <IconEditOutlineRegular size={16} />,
    kind: 'panel',
    installed,
    revision: fingerprint(entries),
    choices: employees.map(({ id, name }) => ({
      id,
      label: name,
      checked:
        allowed.has(id) &&
        (entries.get(id) === null
          ? (confirmedToggles.current.get(id) ?? false)
          : isEnabled(entries.get(id))),
      reading: allowed.has(id) && (readPending.has(id) || !entries.has(id)),
      readFailed:
        !allowed.has(id) || (readFailures.has(id) && !readPending.has(id)),
      unconfirmed: pendingChanges.get(id)?.attempted === true,
      disabled:
        !allowed.has(id) ||
        readPending.has(id) ||
        readFailures.has(id) ||
        pendingChanges.has(id) ||
        !isWritable(entries.get(id)),
      revision:
        !allowed.has(id) ||
        readPending.has(id) ||
        readFailures.has(id) ||
        pendingChanges.has(id)
          ? undefined
          : employeeRevision(entries.get(id)),
    })),
    canManage:
      canManage &&
      roster.some(
        (id) =>
          !readPending.has(id) &&
          !readFailures.has(id) &&
          !pendingChanges.has(id) &&
          isWritable(entries.get(id)),
      ),
    saving: saving || entryOpening,
    reading: loading,
    initialReading: active && variant !== undefined && waitingForFirstRead,
    opening: entryOpening,
    denied: false,
    requiresEmployees: true,
    guide: (
      <p>
        启用后，可从该员工的会话进入品牌自媒体，按该员工的工作区权限管理内容。
      </p>
    ),
    feedback:
      error || recoverable || failed ? (
        <>
          {error && <StatusNotice tone="danger">{error}</StatusNotice>}
          {recoverable ? (
            <>
              <StatusNotice tone="danger">
                {hasUnconfirmed
                  ? '暂时无法确认保存结果，请核对上次操作。'
                  : '还有员工设置待继续。'}
              </StatusNotice>
              <Button
                variant="outline"
                disabled={saving || !canManage || !readablePending.length}
                onClick={() =>
                  void commit(
                    readablePending.map(({ change, remaining, attempted }) =>
                      attempted ? [change] : [change, ...remaining],
                    ),
                  )
                }
              >
                {hasUnconfirmed ? '核对上次操作' : '继续设置'}
              </Button>
              {hasWaiting && (
                <Button
                  variant="outline"
                  onClick={() => {
                    if (writing.current || scopeSignal.aborted) return;
                    for (const { change } of pending) {
                      const current = pendingChanges.get(change.employeeId);
                      if (
                        current &&
                        !current.attempted &&
                        current.change.requestId === change.requestId
                      )
                        pendingChanges.delete(change.employeeId);
                    }
                    reload();
                  }}
                >
                  取消未发送的设置
                </Button>
              )}
            </>
          ) : null}
          {failed && (
            <StatusNotice tone="danger">暂时无法读取启用状态。</StatusNotice>
          )}
          {retryable && (
            <Button variant="outline" onClick={reload}>
              重新读取启用状态
            </Button>
          )}
        </>
      ) : undefined,
    setEmployees(ids, enabled, expectedRevision, receipt) {
      if (!canManage || scopeSignal.aborted) return Promise.resolve(false);
      if (expectedRevision !== undefined) {
        const employeeId = ids[0];
        if (!employeeId || ids.length !== 1) return Promise.resolve(false);
        const pending = pendingChanges.get(employeeId);
        if (pending)
          return pending.change.enabled === enabled &&
            String(pending.change.revision ?? 'unbound') === expectedRevision
            ? commit([[pending.change]])
            : Promise.resolve(false);
        const entry = readableEntry(employeeId);
        if (!isWritable(entry)) return Promise.resolve(false);
        if (employeeRevision(entry) !== expectedRevision)
          return Promise.resolve(isEnabled(entry) === enabled);
      }
      return ids.some((id) => pendingChanges.has(id) || reading.current.has(id))
        ? Promise.resolve(false)
        : commit([plan(ids, () => enabled)], receipt);
    },
    saveSelection(ids, expectedRevision) {
      if (fingerprint(latest.current) !== expectedRevision)
        return Promise.resolve(false);
      return commit([
        plan(
          employees.map(({ id }) => id),
          (id) => ids.includes(id),
        ),
      ]);
    },
    cancelEntry: () => opening.current?.abort(),
    entry:
      scope.threadId &&
      isEnabled(current) &&
      !readFailures.has(scope.employeeInstanceId) &&
      !pendingChanges.has(scope.employeeInstanceId)
        ? {
            label: '打开面板',
            open: openWorkspace,
          }
        : undefined,
  };
}
