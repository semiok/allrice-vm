'use client';

import { beginEmployeePageWrite } from '../../lib/d-entry/page-write-safety';
import { requestFailureMessage } from '../../lib/chatflow/request-failure';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArchivedEmployeeIdentitySchema,
  EmployeeInstanceLifecycleInputSchema,
  EmployeeDetailsSchema,
  EmployeeInstanceSchema,
  UuidSchema,
  type ArchivedEmployeeIdentity,
  type EmployeeDetailsProfile,
  type EmployeeInstance,
} from '@allrice/contracts';
import type { Workspace } from './chatflow-types';
import { readJson, requireChatflowSignIn } from './chatflow-utils';

type LifecycleInput = ReturnType<
  typeof EmployeeInstanceLifecycleInputSchema.parse
>;
type Operation = LifecycleInput['operation'];
type Mutation = {
  scope: string;
  instanceId: string;
  operation: Operation;
  busy: boolean;
  error?: string;
  uncertain?: boolean;
  denied?: boolean;
  status?: number;
  target?: EmployeeDetailsProfile;
};

class InstanceReadError extends Error {
  constructor(
    readonly status: number,
    cause: unknown,
  ) {
    super(
      cause instanceof Error ? cause.message : '归档列表读取失败，请重试。',
    );
  }
}

function accessDenied(cause: unknown): cause is InstanceReadError {
  return (
    cause instanceof InstanceReadError && [401, 403, 404].includes(cause.status)
  );
}

// Only the HTTP envelope is unpacked here. Domain fields always pass through
// the provider's shared strict schema, including the current archivedAt.
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || !(key in value))
    throw new Error('归档列表读取失败，请重试。');
  return Reflect.get(value, key);
}

export async function readEmployeeArchiveHistory(
  fetchPage: (beforeId: string | null) => Promise<Response>,
  validate: (value: unknown) => EmployeeInstance,
  signal: AbortSignal,
  onAuthenticationRequired?: () => void,
) {
  const instances = new Map<string, EmployeeInstance>();
  const identities = new Map<string, ArchivedEmployeeIdentity>();
  const cursors = new Set<string>();
  const restorableInstanceIds = new Set<string>();
  let cursor: string | null = null;
  do {
    signal.throwIfAborted();
    const response = await fetchPage(cursor);
    signal.throwIfAborted();
    let body: unknown;
    try {
      body = await readJson<unknown>(response, { onAuthenticationRequired });
    } catch (cause) {
      throw new InstanceReadError(response.status, cause);
    }
    signal.throwIfAborted();
    for (const raw of EmployeeInstanceSchema.array().parse(
      field(body, 'instances'),
    )) {
      const instance = validate(raw);
      instances.set(instance.id, instance);
    }
    cursor = UuidSchema.nullable().parse(field(body, 'nextBeforeId'));
    if (cursor && cursors.has(cursor))
      throw new Error('归档列表读取失败，请重试。');
    if (cursor) cursors.add(cursor);
    // The final page carries fresh rows for the whole restore list, including
    // employees archived after an earlier history page was read.
    if (!cursor) {
      const restorable = EmployeeInstanceSchema.array()
        .optional()
        .parse(
          body && typeof body === 'object' && 'restorableInstances' in body
            ? body.restorableInstances
            : undefined,
        );
      for (const raw of restorable ?? []) {
        const instance = validate(raw);
        if (!instance.archivedAt) continue;
        instances.set(instance.id, instance);
        restorableInstanceIds.add(instance.id);
      }
    }
    const display = ArchivedEmployeeIdentitySchema.array()
      .optional()
      .parse(
        body && typeof body === 'object' && 'identities' in body
          ? body.identities
          : undefined,
      );
    for (const identity of display ?? []) {
      if (instances.has(identity.id)) identities.set(identity.id, identity);
    }
  } while (cursor);
  return {
    instances,
    identities,
    restorableInstanceIds,
  };
}

export function employeeArchiveScope(
  workspace: Workspace | null,
  headers: Record<string, string>,
) {
  const loginSessionId =
    workspace?.loginSessionId ?? headers['x-allrice-expected-session-id'];
  return `${workspace?.organizationId}/${workspace?.workspaceId}/${workspace?.viewerId}/${loginSessionId}/${headers['x-allrice-account-id'] ?? ''}`;
}

export function useEmployeeArchive({
  workspace,
  headers,
  selectedInstanceId,
  historyEnabled = true,
  onChanged,
  onAuthenticationRequired,
  lifetime,
  isCurrentAccount,
  acceptSessionChangeReply,
}: {
  onAuthenticationRequired?: () => void;
  lifetime?: AbortSignal;
  isCurrentAccount?: () => boolean;
  acceptSessionChangeReply?: (reply: Response) => Response;
  workspace: Workspace | null;
  headers: Record<string, string>;
  selectedInstanceId?: string;
  historyEnabled?: boolean;
  onChanged: (instance: EmployeeInstance) => void | Promise<void>;
}) {
  const organizationId = workspace?.organizationId;
  const workspaceId = workspace?.workspaceId;
  const ownerId = workspace?.viewerId;
  const loginSessionId =
    workspace?.loginSessionId ?? headers['x-allrice-expected-session-id'];
  const scope = employeeArchiveScope(workspace, headers);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  const isCurrentScope = useCallback(
    () => currentScope.current === scope && (isCurrentAccount?.() ?? true),
    [scope, isCurrentAccount],
  );
  const requestHeaders = loginSessionId
    ? { ...headers, 'x-allrice-expected-session-id': loginSessionId }
    : headers;
  const readPorts = useRef({
    headers: requestHeaders,
    onAuthenticationRequired,
    acceptSessionChangeReply,
  });
  readPorts.current = {
    headers: requestHeaders,
    onAuthenticationRequired,
    acceptSessionChangeReply,
  };
  const changed = useRef(onChanged);
  changed.current = onChanged;
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState<{
    scope: string;
    instances: EmployeeInstance[];
    identities?: ReadonlyMap<string, ArchivedEmployeeIdentity>;
    restorableInstanceIds?: ReadonlySet<string>;
    loading: boolean;
    error?: string;
    denied?: boolean;
  }>();
  const [selected, setSelected] = useState<{
    key: string;
    instance?: EmployeeInstance;
    error?: string;
  }>();
  // Revalidation must not turn a known employee back into an initial read.
  // Scope and employee changes still require their own authoritative result.
  const selectedKey = `${scope}/${selectedInstanceId}`;
  const [mutation, setMutation] = useState<Mutation>();
  const write = useRef<AbortController | null>(null);
  const historyRead = useRef<AbortController | null>(null);
  const previewRead = useRef<AbortController | null>(null);
  const requests = useRef(new Map<string, LifecycleInput>());

  const revokeReads = useCallback(
    (error: string) => {
      historyRead.current?.abort();
      historyRead.current = null;
      previewRead.current?.abort();
      previewRead.current = null;
      setPage({ scope, instances: [], loading: false, denied: true, error });
      setSelected(undefined);
    },
    [scope],
  );

  const withLifetime = useCallback(
    (signal: AbortSignal) =>
      lifetime ? AbortSignal.any([signal, lifetime]) : signal,
    [lifetime],
  );
  const rejectAccess = useCallback(
    (response: Response) => {
      if (![401, 403, 404].includes(response.status)) return;
      const message = requestFailureMessage({ status: response.status });
      revokeReads(message);
      if (response.status === 401) {
        const ports = readPorts.current;
        ports.acceptSessionChangeReply?.(response);
        if (!lifetime?.aborted)
          (ports.onAuthenticationRequired ?? requireChatflowSignIn)();
      }
      return message;
    },
    [lifetime, revokeReads],
  );
  const requireReadAccess = useCallback(
    (response: Response) => {
      const message = rejectAccess(response);
      if (message)
        throw new InstanceReadError(response.status, new Error(message));
    },
    [rejectAccess],
  );

  const validate = useCallback(
    (value: unknown, id?: string) => {
      const instance = EmployeeInstanceSchema.parse(value);
      if (
        instance.organizationId !== organizationId ||
        instance.workspaceId !== workspaceId ||
        instance.ownerId !== ownerId ||
        (id && instance.id !== id)
      )
        throw new Error('归档列表读取失败，请重试。');
      return instance;
    },
    [organizationId, workspaceId, ownerId],
  );
  const readInstance = useCallback(
    async (id: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!isCurrentScope())
        throw new DOMException('Employee scope changed', 'AbortError');
      const ports = readPorts.current;
      const response = await fetch(
        `/api/v1/employee-instances/${encodeURIComponent(id)}?workspaceId=${encodeURIComponent(workspaceId ?? '')}`,
        { headers: ports.headers, cache: 'no-store', signal },
      );
      signal.throwIfAborted();
      if (!isCurrentScope())
        throw new DOMException('Employee scope changed', 'AbortError');
      requireReadAccess(response);
      try {
        return validate(
          field(
            await readJson<unknown>(response, {
              onAuthenticationRequired: ports.onAuthenticationRequired,
            }),
            'instance',
          ),
          id,
        );
      } catch (cause) {
        throw new InstanceReadError(response.status, cause);
      }
    },
    [workspaceId, validate, isCurrentScope, requireReadAccess],
  );
  const remember = useCallback(
    (instance: EmployeeInstance) => {
      if (!isCurrentScope()) return;
      setSelected((old) =>
        old?.key === `${scope}/${instance.id}` &&
        old.instance &&
        old.instance.revision <= instance.revision
          ? { key: old.key, instance }
          : old,
      );
      setPage((previous) => {
        if (previous?.scope === scope && previous.denied) return previous;
        const instances = previous?.scope === scope ? previous.instances : [];
        const old = instances.find((row) => row.id === instance.id);
        return {
          scope,
          loading: previous?.scope === scope && previous.loading,
          identities:
            previous?.scope === scope ? previous.identities : undefined,
          restorableInstanceIds:
            previous?.scope === scope
              ? previous.restorableInstanceIds
              : undefined,
          ...(previous?.scope === scope && previous.error
            ? { error: previous.error }
            : {}),
          instances:
            old && old.revision > instance.revision
              ? instances
              : [
                  ...instances.filter((row) => row.id !== instance.id),
                  instance,
                ],
        };
      });
    },
    [scope, isCurrentScope],
  );
  const reload = useCallback(() => {
    if (
      !historyEnabled ||
      lifetime?.aborted ||
      !isCurrentScope() ||
      historyRead.current
    )
      return;
    setPage((old) =>
      old ? { ...old, loading: true, restorableInstanceIds: undefined } : old,
    );
    setRevision((value) => value + 1);
  }, [historyEnabled, lifetime, isCurrentScope]);

  function reloadAfterWrite() {
    if (!isCurrentScope() || lifetime?.aborted) return;
    historyRead.current?.abort();
    historyRead.current = null;
    reload();
  }

  useEffect(() => {
    requests.current.clear();
    write.current?.abort();
    write.current = null;
    setMutation(undefined);
    return () => write.current?.abort();
  }, [scope, lifetime]);

  useEffect(() => {
    if (!historyEnabled) {
      setPage(undefined);
      return;
    }
    if (
      !organizationId ||
      !workspaceId ||
      !ownerId ||
      lifetime?.aborted ||
      !isCurrentScope()
    )
      return;
    const controller = new AbortController();
    const signal = withLifetime(controller.signal);
    const ports = readPorts.current;
    historyRead.current = controller;
    setPage((old) => ({
      scope,
      instances: old?.scope === scope ? old.instances : [],
      identities: old?.scope === scope ? old.identities : undefined,
      loading: true,
      ...(old?.scope === scope && old.denied
        ? { denied: true, error: old.error }
        : {}),
    }));
    void (async () => {
      const { instances, identities, restorableInstanceIds } =
        await readEmployeeArchiveHistory(
          async (cursor) => {
            if (!isCurrentScope()) controller.abort();
            signal.throwIfAborted();
            const query = new URLSearchParams({ workspaceId, view: 'history' });
            if (cursor) query.set('beforeId', cursor);
            const response = await fetch(
              `/api/v1/employee-instances?${query}`,
              {
                headers: ports.headers,
                cache: 'no-store',
                signal,
              },
            );
            if (!isCurrentScope()) controller.abort();
            signal.throwIfAborted();
            requireReadAccess(response);
            return response;
          },
          validate,
          signal,
          ports.onAuthenticationRequired,
        );
      if (signal.aborted || !isCurrentScope()) return;
      setPage((old) => {
        // A selected-instance read or lifecycle receipt may be newer than a
        // page that started before it. Never restore an older lifecycle value.
        for (const instance of old?.scope === scope ? old.instances : []) {
          const incoming = instances.get(instance.id);
          if (incoming && instance.revision > incoming.revision)
            instances.set(instance.id, instance);
        }
        return {
          scope,
          loading: false,
          instances: [...instances.values()],
          identities,
          restorableInstanceIds,
        };
      });
      setMutation((old) =>
        old?.scope === scope &&
        old.operation === 'restore' &&
        old.denied &&
        old.status !== 401 &&
        old.status !== 403 &&
        !old.busy &&
        restorableInstanceIds.has(old.instanceId)
          ? undefined
          : old,
      );
    })()
      .catch(() => {
        if (signal.aborted || !isCurrentScope()) return;
        setPage((old) => ({
          scope,
          instances: old?.scope === scope ? old.instances : [],
          loading: false,
          error: '归档列表读取失败，请重试。',
          denied: old?.scope === scope && old.denied,
        }));
      })
      .finally(() => {
        if (historyRead.current === controller) historyRead.current = null;
      });
    return () => {
      controller.abort();
      if (historyRead.current === controller) historyRead.current = null;
    };
  }, [
    organizationId,
    workspaceId,
    ownerId,
    historyEnabled,
    scope,
    revision,
    validate,
    requireReadAccess,
    lifetime,
    withLifetime,
    isCurrentScope,
  ]);

  useEffect(() => {
    if (!selectedInstanceId || !ownerId || lifetime?.aborted) return;
    const controller = new AbortController();
    const signal = withLifetime(controller.signal);
    previewRead.current = controller;
    void readInstance(selectedInstanceId, signal)
      .then((instance) => {
        if (!signal.aborted && isCurrentScope()) {
          setSelected((old) =>
            old?.key === selectedKey &&
            old.instance &&
            old.instance.revision > instance.revision
              ? old
              : { key: selectedKey, instance },
          );
          remember(instance);
        }
      })
      .catch((cause: unknown) => {
        if (signal.aborted || !isCurrentScope()) return;
        const error =
          cause instanceof Error ? cause.message : '归档列表读取失败，请重试。';
        setSelected((old) =>
          old?.key === selectedKey &&
          old.instance &&
          (!(cause instanceof InstanceReadError) || cause.status >= 500)
            ? old
            : { key: selectedKey, error },
        );
      })
      .finally(() => {
        if (previewRead.current === controller) previewRead.current = null;
      });
    return () => {
      controller.abort();
      if (previewRead.current === controller) previewRead.current = null;
    };
  }, [
    selectedInstanceId,
    ownerId,
    scope,
    selectedKey,
    revision,
    readInstance,
    remember,
    lifetime,
    withLifetime,
    isCurrentScope,
  ]);

  useEffect(() => {
    if (!historyEnabled) return;
    window.addEventListener('focus', reload);
    return () => window.removeEventListener('focus', reload);
  }, [historyEnabled, reload]);

  async function mutate(
    operation: Operation,
    target: EmployeeDetailsProfile | EmployeeInstance,
  ) {
    if (
      !workspaceId ||
      !ownerId ||
      !isCurrentScope() ||
      write.current ||
      lifetime?.aborted
    )
      return false;
    const instanceId = 'instanceId' in target ? target.instanceId : target.id;
    if (
      operation === 'archive' &&
      (!('canArchive' in target) || target.canArchive !== true)
    )
      return false;
    const controller = new AbortController();
    const signal = withLifetime(controller.signal);
    write.current = controller;
    const key = `${scope}/${instanceId}/${operation}`;
    let input = requests.current.get(key);
    let knownFailure = false;
    let restoreBlocked = false;
    let attempted = false;
    let settle: ReturnType<typeof beginEmployeePageWrite>;
    let confirmed = false;
    setMutation({
      scope,
      instanceId,
      operation,
      busy: true,
      ...('instanceId' in target ? { target } : {}),
    });
    try {
      if (!input) {
        // Restore the latest archived snapshot, never a chosen old persona.
        const current =
          operation === 'restore'
            ? await readInstance(instanceId, signal)
            : undefined;
        if (signal.aborted || !isCurrentScope()) return false;
        if (current && !current.archivedAt) {
          remember(current);
          await changed.current(current);
          reloadAfterWrite();
          return true;
        }
        input = EmployeeInstanceLifecycleInputSchema.parse({
          workspaceId,
          requestId: crypto.randomUUID(),
          expectedRevision: current?.revision ?? target.revision,
          operation,
          ...(current ? { sourceRevision: current.revision } : {}),
          ...(operation === 'archive' ? { expectedSource: target.source } : {}),
        });
        requests.current.set(key, input);
      }
      settle = beginEmployeePageWrite(
        document,
        'employee-lifecycle:' + input.requestId,
      );
      attempted = true;
      const response = await fetch(
        `/api/v1/employee-instances/${encodeURIComponent(instanceId)}/lifecycle`,
        {
          method: 'POST',
          headers: { ...requestHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(input),
          signal,
        },
      );
      knownFailure = response.status >= 400 && response.status < 500;
      // A definitive POST rejection settles the write even if the account
      // changes or the current instance cannot be read.
      confirmed = knownFailure;
      if (signal.aborted || !isCurrentScope()) return false;
      if ([401, 403, 404].includes(response.status)) {
        // A denial is a definitive rejection. Do not infer success from
        // whatever the current instance happens to look like afterward.
        requests.current.delete(key);
        const error = rejectAccess(response);
        if (signal.aborted || !isCurrentScope()) return false;
        setMutation({
          scope,
          instanceId,
          operation,
          busy: false,
          denied: true,
          status: response.status,
          error,
        });
        if (operation === 'restore' && response.status !== 401)
          reloadAfterWrite();
        return false;
      }
      if (operation === 'restore' && response.status === 409) {
        const conflict = (await response
          .clone()
          .json()
          .catch(() => null)) as { error?: { code?: string } } | null;
        restoreBlocked = conflict?.error?.code === 'QUOTA_EXCEEDED';
      }
      const receipt = validate(
        field(
          await readJson<unknown>(response, { onAuthenticationRequired }),
          'instance',
        ),
        instanceId,
      );
      if (
        receipt.revision !== input.expectedRevision + 1 ||
        Boolean(receipt.archivedAt) !== (operation === 'archive') ||
        (input.operation === 'archive' &&
          input.expectedSource &&
          JSON.stringify(receipt.source) !==
            JSON.stringify(input.expectedSource))
      )
        throw new Error('归档列表读取失败，请重试。');
      if (signal.aborted || !isCurrentScope()) return false;
      settle?.('recorded');
      settle = undefined;
      const current = await readInstance(instanceId, signal);
      if (Boolean(current.archivedAt) !== (operation === 'archive'))
        throw new Error('归档列表读取失败，请重试。');
      if (signal.aborted || !isCurrentScope()) return false;
      remember(current);
      requests.current.delete(key);
      await changed.current(current);
      reloadAfterWrite();
      return true;
    } catch (cause) {
      if (signal.aborted || !isCurrentScope()) return false;
      let current: EmployeeInstance | undefined;
      let readDenial = accessDenied(cause) ? cause : undefined;
      if (!readDenial) {
        try {
          current = await readInstance(instanceId, signal);
        } catch (readError) {
          if (accessDenied(readError)) readDenial = readError;
        }
      }
      if (signal.aborted || !isCurrentScope()) return false;
      if (current) remember(current);
      if (
        current &&
        Boolean(current.archivedAt) === (operation === 'archive') &&
        (input?.operation !== 'archive' ||
          !input.expectedSource ||
          JSON.stringify(current.source) ===
            JSON.stringify(input.expectedSource))
      ) {
        confirmed = true;
        requests.current.delete(key);
        await changed.current(current);
        reloadAfterWrite();
        return true;
      }
      if (knownFailure) requests.current.delete(key);
      if (restoreBlocked && !readDenial) reloadAfterWrite();
      const confirmedFailure = knownFailure && current !== undefined;
      let refreshedTarget: EmployeeDetailsProfile | undefined;
      if (confirmedFailure && operation === 'archive' && !current?.archivedAt) {
        try {
          const body = await fetch(
            `/api/v1/employee-instances/${encodeURIComponent(instanceId)}/content?workspaceId=${encodeURIComponent(workspaceId)}`,
            {
              headers: requestHeaders,
              cache: 'no-store',
              signal,
            },
          ).then((response) => {
            signal.throwIfAborted();
            if (!isCurrentScope())
              throw new DOMException('Employee scope changed', 'AbortError');
            requireReadAccess(response);
            return readJson<unknown>(response, { onAuthenticationRequired });
          });
          const detail = EmployeeDetailsSchema.parse(body);
          if (detail.profile.instanceId === instanceId)
            refreshedTarget = detail.profile;
        } catch {
          /* Do not silently advance the confirmation to an unread target. */
        }
      }
      if (signal.aborted || !isCurrentScope()) return false;
      setMutation({
        scope,
        instanceId,
        operation,
        busy: false,
        denied: Boolean(readDenial) || restoreBlocked,
        target: refreshedTarget,
        uncertain: attempted && !confirmedFailure && !readDenial,
        ...(confirmedFailure && !restoreBlocked
          ? {
              error:
                operation === 'archive'
                  ? current?.archivedAt
                    ? '员工当前已归档，请重新读取详情。'
                    : '归档失败，员工尚未归档。请重试。'
                  : '恢复失败，员工仍处于归档状态。请重试。',
            }
          : readDenial || restoreBlocked || !attempted
            ? {
                error:
                  readDenial?.message ??
                  (cause instanceof Error
                    ? cause.message
                    : '归档列表读取失败，请重试。'),
              }
            : {}),
      });
      return false;
    } finally {
      settle?.(confirmed);
      if (write.current === controller) {
        write.current = null;
        setMutation((old) =>
          old?.scope === scope ? { ...old, busy: false } : old,
        );
      }
    }
  }

  const instances = useMemo(
    () => (page?.scope === scope ? page.instances : []),
    [page, scope],
  );
  const archivedIds = useMemo(
    () =>
      new Set(
        instances
          .filter((instance) => instance.archivedAt)
          .map((instance) => instance.id),
      ),
    [instances],
  );
  const restorableInstances = useMemo(
    () =>
      instances.filter(
        (instance) =>
          instance.archivedAt && page?.restorableInstanceIds?.has(instance.id),
      ),
    [instances, page?.restorableInstanceIds],
  );
  const selectedRead = selected?.key === selectedKey ? selected : undefined;
  // A history-list rejection revokes the shared scope authority, even if a
  // concurrent detail read fails or returns an older successful snapshot.
  const scopeDenied = page?.scope === scope && page.denied;
  return {
    scope,
    restorableInstances,
    identities:
      page?.scope === scope && !page.denied ? page.identities : undefined,
    archivedIds,
    loading: historyEnabled && (!page || page.scope !== scope || page.loading),
    error: page?.scope === scope ? page.error : undefined,
    selectedInstance: scopeDenied ? undefined : selectedRead?.instance,
    selectedError: scopeDenied ? page?.error : selectedRead?.error,
    selectedPending: Boolean(
      selectedInstanceId && !selectedRead && !scopeDenied,
    ),
    mutation: mutation?.scope === scope ? mutation : undefined,
    reload,
    archive: (target: EmployeeDetailsProfile) => mutate('archive', target),
    restore: (target: EmployeeInstance) => mutate('restore', target),
  };
}
