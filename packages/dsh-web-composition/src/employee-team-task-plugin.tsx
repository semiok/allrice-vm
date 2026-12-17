import {
  subagentPlugin,
  type EmployeeApplicationPluginChange,
  type EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import teamPackage from '@deepseek-ai/dsh-experimental-agent-team/package.json';
import subagentPackage from '@deepseek-ai/dsh-subagent/package.json';
import { Button, StatusNotice } from '@allrice/ui/workbench';
import {
  IconAgentPresetOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import {
  subagentPluginClient,
  teamTaskPluginClient,
} from './employee-team-task-plugin-http';
import type { VocationalPlugin } from './employee-vocational-plugin-card';
import {
  panelReadDenied,
  panelReadRetryable,
  type VocationalPanelCache,
} from './employee-vocational-panel-cache';
import { TeamTaskGuide } from './employee-team-task-plugin-guide';
import {
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';

const responseTimeoutMs = 8_000;
const uncertainWriteMessage = '暂时无法确认操作结果，请重新读取。';
type PluginDefinition = typeof teamTaskPlugin | typeof subagentPlugin;
const managedClients = {
  'team-task': teamTaskPluginClient,
  subagent: subagentPluginClient,
};
type ManagedPluginRead = keyof typeof managedClients;

export function loadManagedVocationalPlugin(
  cache: VocationalPanelCache,
  scope: VocationalSkillScope,
  resource: ManagedPluginRead,
  roster: readonly string[],
  variant: string,
  signal: AbortSignal,
  revalidate?: true,
) {
  return cache.load(
    scope,
    resource,
    signal,
    async (active) => {
      const view = await managedClients[resource].request(scope, active);
      const allowed = new Set(roster);
      return {
        ...view,
        enabledEmployeeIds: view.enabledEmployeeIds.filter((id) =>
          allowed.has(id),
        ),
      };
    },
    { variant, revalidate, roster },
  );
}

type PluginProps = {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  cache: VocationalPanelCache;
  roster: readonly string[];
  variant: string | undefined;
  employees: readonly { id: string; name: string }[];
  pendingChanges: Map<string, EmployeeApplicationPluginChange>;
  inFlightChanges: Map<string, Promise<void>>;
  canManage: boolean;
  active: boolean;
  refresh: number;
  back(): void;
};

function reflectsChange(
  view: EmployeeApplicationPluginView,
  change: EmployeeApplicationPluginChange,
) {
  if (change.operation === 'uninstall') return !view.installed;
  if (!view.installed) return false;
  if (change.operation === 'install')
    return change.employeeIds.every((id) =>
      view.enabledEmployeeIds.includes(id),
    );
  return change.employeeChanges.every(
    ({ employeeId, enabled }) =>
      view.enabledEmployeeIds.includes(employeeId) === enabled,
  );
}

function canReadChange(
  change: EmployeeApplicationPluginChange,
  canReadEmployee: (id: string) => boolean,
) {
  if (change.operation === 'uninstall') return true;
  if (change.operation === 'install')
    return change.employeeIds.every(canReadEmployee);
  return change.employeeChanges.every(({ employeeId }) =>
    canReadEmployee(employeeId),
  );
}

export function useManagedVocationalPlugins(props: PluginProps) {
  const team = useManagedPlugin(props, teamTaskPlugin, 'team-task');
  const subagent = useManagedPlugin(props, subagentPlugin, 'subagent');
  return [team, subagent];
}

function useManagedPlugin(
  {
    scope,
    scopeSignal,
    cache,
    roster,
    variant,
    employees,
    pendingChanges,
    inFlightChanges,
    canManage,
    active,
    refresh,
    back,
  }: PluginProps,
  plugin: PluginDefinition,
  resource: ManagedPluginRead,
): VocationalPlugin {
  const loadError = `暂时无法读取${plugin.name}状态。`;
  const isTeam = resource === 'team-task';
  const client = managedClients[resource];
  const [loaded, setView] = useState<EmployeeApplicationPluginView>();
  const view =
    !active || variant === undefined
      ? undefined
      : (loaded ??
        cache.get<EmployeeApplicationPluginView>(scope, resource, variant));
  const [denied, setDenied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reading, setReading] = useState(false);
  const [entryOpening, setEntryOpening] = useState(false);
  const [error, setError] = useState('');
  const [retryable, setRetryable] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const opening = useRef<AbortController>(undefined);
  const writing = useRef(false);
  const latest = useRef(view);
  const authority = useRef(0);
  const canWrite = useRef(false);
  useLayoutEffect(() => {
    canWrite.current = canManage && !reading && !error;
  }, [canManage, reading, error]);
  const { organizationId, personId, workspaceId, employeeInstanceId } = scope;
  const pendingKey = plugin.id + ':' + workspaceId;
  const canReadEmployee = useCallback(
    (id: string) =>
      roster.includes(id) && cache.canReadPluginEmployee(scope, id),
    [cache, roster, scope],
  );

  useLayoutEffect(() => {
    if (variant !== undefined) return;
    authority.current++;
    opening.current?.abort();
    latest.current = undefined;
    setView(undefined);
    setReading(false);
    setError('');
  }, [variant]);

  const clearDenied = useCallback((cause: unknown) => {
    if (!panelReadDenied(cause)) return;
    authority.current++;
    opening.current?.abort();
    latest.current = undefined;
    setView(undefined);
    setReading(false);
    setDenied(true);
  }, []);

  const observe = useCallback(
    (next: EmployeeApplicationPluginView) => {
      if (latest.current && latest.current.revision > next.revision)
        return latest.current;
      latest.current = next;
      setView(next);
      setDenied(false);
      const change = pendingChanges.get(pendingKey);
      if (change && canReadChange(change, canReadEmployee)) {
        if (next.revision >= change.revision) setError('');
        if (next.revision > change.revision) {
          pendingChanges.delete(pendingKey);
          if (reflectsChange(next, change))
            client.notify(
              { organizationId, personId, workspaceId, employeeInstanceId },
              change,
            );
        }
      }
      return next;
    },
    [
      client,
      pendingChanges,
      pendingKey,
      organizationId,
      personId,
      workspaceId,
      employeeInstanceId,
      canReadEmployee,
    ],
  );

  useLayoutEffect(() => {
    if (!active || variant === undefined) return;
    const stop = client.watch(
      { organizationId, personId, workspaceId, employeeInstanceId },
      (affectsEmployee) => {
        if (affectsEmployee) opening.current?.abort();
        cache.invalidate(resource);
        setLoadAttempt((attempt) => attempt + 1);
      },
      true,
    );
    return () => {
      stop();
      opening.current?.abort();
    };
  }, [
    active,
    cache,
    client,
    organizationId,
    personId,
    workspaceId,
    employeeInstanceId,
    resource,
    variant,
  ]);

  useLayoutEffect(() => {
    if (!active || variant === undefined) return;
    setReading(true);
    const controller = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, scopeSignal]);
    const read = () => {
      if (lifetime.aborted) return;
      const revision = authority.current;
      void loadManagedVocationalPlugin(
        cache,
        scope,
        resource,
        roster,
        variant,
        lifetime,
      ).then(
        (next) => {
          if (lifetime.aborted || revision !== authority.current) return;
          observe(next);
          setReading(false);
          setError('');
        },
        (cause: unknown) => {
          if (lifetime.aborted || revision !== authority.current) return;
          setReading(false);
          clearDenied(cause);
          setError((previous) => previous || loadError);
          setRetryable(panelReadRetryable(cause));
        },
      );
    };
    const priorWrite = writing.current
      ? undefined
      : inFlightChanges.get(pendingKey);
    if (priorWrite) void priorWrite.then(read);
    else read();
    return () => controller.abort();
  }, [
    active,
    cache,
    scope,
    scopeSignal,
    refresh,
    loadAttempt,
    loadError,
    observe,
    clearDenied,
    inFlightChanges,
    pendingKey,
    resource,
    roster,
    variant,
  ]);

  async function applyChange(change: EmployeeApplicationPluginChange) {
    if (
      !canWrite.current ||
      writing.current ||
      inFlightChanges.has(pendingKey) ||
      opening.current ||
      scopeSignal.aborted ||
      !canReadChange(change, canReadEmployee)
    )
      return false;
    let complete!: () => void;
    const finished = new Promise<void>((resolve) => {
      complete = resolve;
    });
    inFlightChanges.set(pendingKey, finished);
    writing.current = true;
    const epoch = authority.current;
    setSaving(true);
    try {
      cache.invalidate(resource);
      const next = await client.request(
        scope,
        AbortSignal.any([scopeSignal, AbortSignal.timeout(responseTimeoutMs)]),
        change,
      );
      cache.invalidate(resource);
      if (scopeSignal.aborted) return false;
      if (
        epoch !== authority.current ||
        !canReadChange(change, canReadEmployee)
      ) {
        // A late receipt invalidates peers without restoring this denied view.
        client.notify(scope, change);
        return false;
      }
      const current = observe(next);
      if (!reflectsChange(current, change)) {
        setError(uncertainWriteMessage);
        setLoadAttempt((attempt) => attempt + 1);
        return false;
      }
      if (current === next) client.notify(scope, change);
      return true;
    } catch (cause) {
      if (scopeSignal.aborted) return false;
      cache.readFailed(scope, resource, cause);
      if (
        !(cause instanceof VocationalSkillRequestError) ||
        cause.status === 408 ||
        cause.status >= 500
      )
        pendingChanges.set(pendingKey, change);
      if (epoch !== authority.current) return false;
      clearDenied(cause);
      setError(uncertainWriteMessage);
      setRetryable(panelReadRetryable(cause));
      if (!panelReadDenied(cause)) setLoadAttempt((attempt) => attempt + 1);
      return false;
    } finally {
      writing.current = false;
      if (inFlightChanges.get(pendingKey) === finished)
        inFlightChanges.delete(pendingKey);
      complete();
      if (!scopeSignal.aborted) setSaving(false);
    }
  }

  async function open() {
    if (
      variant === undefined ||
      writing.current ||
      opening.current ||
      error ||
      scopeSignal.aborted
    )
      return;
    const controller = new AbortController();
    opening.current = controller;
    const lifetime = AbortSignal.any([scopeSignal, controller.signal]);
    setEntryOpening(true);
    try {
      const next = await loadManagedVocationalPlugin(
        cache,
        scope,
        resource,
        roster,
        variant,
        lifetime,
        true,
      );
      if (lifetime.aborted) return;
      const current = observe(next);
      if (
        current.installed &&
        current.enabledEmployeeIds.includes(employeeInstanceId) &&
        scope.threadId
      )
        back();
    } catch (cause) {
      if (!lifetime.aborted) {
        clearDenied(cause);
        setError(loadError);
        setRetryable(panelReadRetryable(cause));
      }
    } finally {
      if (opening.current === controller) {
        opening.current = undefined;
        if (!scopeSignal.aborted) setEntryOpening(false);
      }
    }
  }

  const Icon = isTeam ? IconUsersOutlineRegular : IconAgentPresetOutlineRegular;
  const currentEnabled = view?.enabledEmployeeIds.includes(employeeInstanceId);
  const unconfirmedChange = pendingChanges.get(pendingKey);
  return {
    id: plugin.id,
    title: plugin.name,
    description: plugin.description,
    icon: <Icon size={16} />,
    kind: 'conversation',
    source: 'DSH 原生',
    version: isTeam ? teamPackage.version : subagentPackage.version,
    installed: view?.installed,
    revision: String(view?.revision ?? ''),
    choices: employees.map(({ id, name }) => ({
      id,
      label: name,
      checked: view?.enabledEmployeeIds.includes(id) === true,
      reading,
      unconfirmed:
        unconfirmedChange?.operation === 'configure' &&
        unconfirmedChange.employeeChanges.some(
          ({ employeeId }) => employeeId === id,
        ),
      revision: view && !error && !reading ? String(view.revision) : undefined,
    })),
    saving: saving || entryOpening || inFlightChanges.has(pendingKey),
    reading,
    initialReading: active && variant !== undefined && !view && !error,
    opening: entryOpening,
    canManage: canManage && !!view && !error && !reading,
    denied,
    guide: isTeam ? (
      <TeamTaskGuide />
    ) : (
      <p>
        启用后，可在对话中请员工派出子智能体，并在对话顶部查看子任务的进度和过程。
      </p>
    ),
    feedback: error ? (
      <>
        <StatusNotice tone="danger">{denied ? loadError : error}</StatusNotice>
        {!denied && retryable && (
          <Button
            variant="outline"
            disabled={reading}
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            重试
          </Button>
        )}
      </>
    ) : undefined,
    setEmployees(ids, enabled, expectedRevision) {
      const current = latest.current;
      if (
        !canWrite.current ||
        !current?.installed ||
        scopeSignal.aborted ||
        ids.some((id) => !canReadEmployee(id))
      )
        return Promise.resolve(false);
      const employeeChanges = ids
        .filter((id) => current.enabledEmployeeIds.includes(id) !== enabled)
        .map((employeeId) => ({ employeeId, enabled }));
      if (!employeeChanges.length) return Promise.resolve(true);
      if (
        expectedRevision !== undefined &&
        String(current.revision) !== expectedRevision
      )
        return Promise.resolve(false);
      return applyChange({
        operation: 'configure',
        revision: current.revision,
        employeeChanges,
      });
    },
    saveSelection(ids, expectedRevision) {
      const current = latest.current;
      if (
        !current ||
        String(current.revision) !== expectedRevision ||
        roster.some((id) => !canReadEmployee(id)) ||
        ids.some((id) => !canReadEmployee(id))
      )
        return Promise.resolve(false);
      if (!current.installed)
        return applyChange({
          operation: 'install',
          revision: current.revision,
          employeeIds: [...ids],
        });
      const employeeChanges = employees.flatMap(({ id: employeeId }) => {
        const enabled = ids.includes(employeeId);
        return current.enabledEmployeeIds.includes(employeeId) === enabled
          ? []
          : [{ employeeId, enabled }];
      });
      return employeeChanges.length
        ? applyChange({
            operation: 'configure',
            revision: current.revision,
            employeeChanges,
          })
        : Promise.resolve(true);
    },
    remove(expectedRevision) {
      const current = latest.current;
      return current?.installed && String(current.revision) === expectedRevision
        ? applyChange({
            operation: 'uninstall',
            revision: current.revision,
          })
        : Promise.resolve(false);
    },
    cancelEntry: () => opening.current?.abort(),
    entry:
      currentEnabled && scope.threadId && !error && !reading
        ? {
            label: '去对话使用',
            open,
          }
        : undefined,
  };
}
