import {
  subagentPlugin,
  type EmployeeApplicationPluginChange,
  type EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { teamTaskPlugin } from '@allrice/contracts/team-task-plugin';
import { Button } from '@allrice/ui/workbench';
import {
  IconAgentPresetOutlineRegular,
  IconUsersOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  subagentPluginClient,
  teamTaskPluginClient,
} from './employee-team-task-plugin-http';
import { EmployeeVocationalPluginCard } from './employee-vocational-plugin-card';
import {
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import css from './employee-vocational-skills.module.css';
import {
  EmployeeTeamTaskPluginDialog,
  type PluginDialog,
} from './employee-team-task-plugin-dialog';

const responseTimeoutMs = 8_000;

type PluginDefinition = typeof teamTaskPlugin | typeof subagentPlugin;
type PluginBindings = {
  plugin: PluginDefinition;
  view: EmployeeApplicationPluginView | undefined;
  saving: boolean;
  feedback: ReactNode;
  setEnabled(employeeId: string, enabled: boolean): void;
};

type PluginProps = {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  employees: readonly { id: string; name: string }[];
  pendingChanges: Map<string, EmployeeApplicationPluginChange>;
  back(): void;
};

export function EmployeeManagedApplicationPlugins({
  renderEmployees,
  ...props
}: PluginProps & {
  renderEmployees?(bindings: readonly PluginBindings[]): ReactNode;
}) {
  if (renderEmployees)
    return (
      <EmployeeApplicationPlugin
        {...props}
        plugin={teamTaskPlugin}
        client={teamTaskPluginClient}
        renderEmployees={(team) => (
          <EmployeeApplicationPlugin
            {...props}
            plugin={subagentPlugin}
            client={subagentPluginClient}
            renderEmployees={(subagent) => renderEmployees([team, subagent])}
          />
        )}
      />
    );
  return (
    <>
      <EmployeeApplicationPlugin
        {...props}
        plugin={teamTaskPlugin}
        client={teamTaskPluginClient}
      />
      <EmployeeApplicationPlugin
        {...props}
        plugin={subagentPlugin}
        client={subagentPluginClient}
      />
    </>
  );
}

function EmployeeApplicationPlugin({
  scope,
  scopeSignal,
  employees,
  pendingChanges,
  back,
  renderEmployees,
  plugin,
  client,
}: PluginProps & {
  plugin: PluginDefinition;
  client: typeof teamTaskPluginClient;
  renderEmployees?(bindings: PluginBindings): ReactNode;
}) {
  const loadError = `暂时无法读取${plugin.name}状态。`;
  const [view, setView] = useState<EmployeeApplicationPluginView>();
  const [dialog, setDialog] = useState<PluginDialog>();
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [initial, setInitial] = useState<EmployeeApplicationPluginView>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const opening = useRef<AbortController | undefined>(undefined);
  const latest = useRef<EmployeeApplicationPluginView | undefined>(undefined);
  const authority = useRef(0);
  const { organizationId, personId, workspaceId, employeeInstanceId } = scope;
  const pendingKey = plugin.id + ':' + workspaceId;
  const clearDenied = useCallback((cause: unknown) => {
    if (
      !(cause instanceof VocationalSkillRequestError) ||
      (cause.status !== 401 && cause.status !== 403)
    )
      return false;
    authority.current++;
    opening.current?.abort();
    latest.current = undefined;
    setView(undefined);
    setDialog(undefined);
    setSelected([]);
    setInitial(undefined);
    return true;
  }, []);

  const observe = useCallback(
    (next: EmployeeApplicationPluginView) => {
      if (latest.current && latest.current.revision > next.revision)
        return latest.current;
      latest.current = next;
      setView(next);
      const change = pendingChanges.get(pendingKey);
      if (change && next.revision > change.revision) {
        pendingChanges.delete(pendingKey);
        const applied =
          change.operation === 'configure'
            ? next.installed &&
              change.employeeChanges.every(
                ({ employeeId, enabled }) =>
                  next.enabledEmployeeIds.includes(employeeId) === enabled,
              )
            : next.installed === (change.operation === 'install');
        if (applied)
          client.notify(
            { organizationId, personId, workspaceId, employeeInstanceId },
            change,
          );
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
    ],
  );

  useLayoutEffect(() => {
    const stop = client.watch(
      { organizationId, personId, workspaceId, employeeInstanceId },
      (affectsEmployee) => {
        if (affectsEmployee) opening.current?.abort();
        setLoadAttempt((attempt) => attempt + 1);
      },
      true,
    );
    return () => {
      stop();
      const pending = opening.current;
      opening.current = undefined;
      pending?.abort();
    };
  }, [client, organizationId, personId, workspaceId, employeeInstanceId]);

  useEffect(() => {
    const controller = new AbortController();
    const revision = authority.current;
    const active = AbortSignal.any([controller.signal, scopeSignal]);
    const request = AbortSignal.any([
      active,
      AbortSignal.timeout(responseTimeoutMs),
    ]);
    void client.request(scope, request).then(
      (next) => {
        if (!active.aborted && revision === authority.current) {
          observe(next);
          setError((previous) => {
            // r1-exempt(display): clear this component's own load error after a successful GET
            return previous === loadError ? '' : previous;
          });
        }
      },
      (cause: unknown) => {
        if (active.aborted || revision !== authority.current) return;
        clearDenied(cause);
        setError((previous) => previous || loadError);
      },
    );
    return () => controller.abort();
  }, [
    client,
    scope,
    scopeSignal,
    loadAttempt,
    loadError,
    observe,
    clearDenied,
  ]);

  function submit(operation: EmployeeApplicationPluginChange['operation']) {
    if (!initial || saving) return;
    const { revision, enabledEmployeeIds } = initial;
    let change: EmployeeApplicationPluginChange;
    if (operation === 'install') {
      change = { operation, revision, employeeIds: [...selected] };
    } else if (operation === 'configure') {
      const changed = new Set([...enabledEmployeeIds, ...selected]);
      change = {
        operation,
        revision,
        employeeChanges: [...changed].flatMap((employeeId) => {
          const enabled = selected.includes(employeeId);
          return enabled !== enabledEmployeeIds.includes(employeeId)
            ? [{ employeeId, enabled }]
            : [];
        }),
      };
    } else {
      change = { operation, revision };
    }
    void applyChange(change);
  }

  async function applyChange(change: EmployeeApplicationPluginChange) {
    if (saving) return;
    const revision = authority.current;
    setSaving(true);
    setError('');
    try {
      const request = AbortSignal.any([
        scopeSignal,
        AbortSignal.timeout(responseTimeoutMs),
      ]);
      const next = await client.request(scope, request, change);
      if (scopeSignal.aborted) return;
      if (revision !== authority.current) {
        // Notify peers to reauthorize their reads without restoring this view.
        client.notify(scope, change);
        return;
      }
      if (observe(next) === next) client.notify(scope, change);
      if (!renderEmployees) setDialog('details');
    } catch (error) {
      if (scopeSignal.aborted) return;
      if (
        !(error instanceof VocationalSkillRequestError) ||
        error.status >= 500
      )
        pendingChanges.set(pendingKey, change);
      if (revision !== authority.current) return;
      if (clearDenied(error)) {
        setError(loadError);
        return;
      }
      if (!renderEmployees) setDialog('details');
      setError('暂时无法确认操作结果，请重新读取。');
      setLoadAttempt((attempt) => attempt + 1);
    } finally {
      if (!scopeSignal.aborted) setSaving(false);
    }
  }

  function configure(operation: 'install' | 'configure', current = view) {
    if (!current) return;
    setInitial(current);
    setSelected(current.enabledEmployeeIds);
    setDialog(operation);
  }

  async function open() {
    if (saving || opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    const active = AbortSignal.any([scopeSignal, controller.signal]);
    setSaving(true);
    setError('');
    try {
      const request = AbortSignal.any([
        active,
        AbortSignal.timeout(responseTimeoutMs),
      ]);
      const next = await client.request(scope, request);
      if (active.aborted) return;
      const current = observe(next);
      if (!current.installed) {
        configure('install', current);
      } else if (
        !current.enabledEmployeeIds.includes(scope.employeeInstanceId)
      ) {
        configure('configure', current);
      } else if (scope.threadId) {
        back();
      } else {
        setDialog('details');
      }
    } catch (cause) {
      if (!active.aborted) {
        clearDenied(cause);
        setError(loadError);
      }
    } finally {
      if (opening.current === controller) {
        opening.current = undefined;
        if (!scopeSignal.aborted) setSaving(false);
      }
    }
  }

  const currentEnabled = view?.enabledEmployeeIds.includes(employeeInstanceId);
  function retry() {
    setError('');
    setLoadAttempt((attempt) => attempt + 1);
  }

  const notice = error ? (
    <>
      <p role="alert" className={css.muted}>
        {error}
      </p>
      <Button
        type="button"
        variant="outline"
        onClick={() => {
          setError('');
          setLoadAttempt((attempt) => attempt + 1);
        }}
      >
        重试
      </Button>
    </>
  ) : undefined;

  if (renderEmployees)
    return renderEmployees({
      plugin,
      view,
      saving,
      feedback: notice,
      setEnabled(employeeId, enabled) {
        if (!view?.installed) return;
        void applyChange({
          operation: 'configure',
          revision: view.revision,
          employeeChanges: [{ employeeId, enabled }],
        });
      },
    });

  const employeeAction = {
    kind: 'configure' as const,
    label: '启用到员工…',
    disabled: saving,
    onClick: () => configure('configure'),
  };
  const openAction = {
    kind: view?.installed ? ('open' as const) : ('install' as const),
    label: view?.installed ? '打开' : '安装',
    disabled: saving,
    onClick: () => void open(),
  };
  const actions = !view
    ? []
    : !view.installed
      ? [openAction]
      : currentEnabled
        ? [employeeAction, openAction]
        : [employeeAction];
  const Icon =
    plugin.id === teamTaskPlugin.id
      ? IconUsersOutlineRegular
      : IconAgentPresetOutlineRegular;
  return (
    <>
      <EmployeeVocationalPluginCard
        title={plugin.name}
        description={plugin.description}
        icon={<Icon size={16} />}
        status={
          view &&
          (view.installed
            ? currentEnabled
              ? '当前员工已启用'
              : '未启用'
            : '未安装')
        }
        actions={actions}
        onDetails={() => setDialog('details')}
      >
        {!dialog && notice}
        {!view && !error && <p role="status">正在读取安装状态…</p>}
      </EmployeeVocationalPluginCard>
      {dialog && (
        <EmployeeTeamTaskPluginDialog
          dialog={dialog}
          name={plugin.name}
          subagent={plugin.id === 'subagent'}
          view={view}
          currentEnabled={currentEnabled}
          hasThread={Boolean(scope.threadId)}
          employees={employees}
          selected={selected}
          saving={saving}
          error={error}
          close={() => setDialog(undefined)}
          choose={(id, checked) =>
            setSelected((previous) =>
              checked
                ? [...previous, id]
                : previous.filter((employee) => employee !== id),
            )
          }
          openPlugin={() => void open()}
          configure={() => configure('configure')}
          uninstall={() => {
            setInitial(view);
            setDialog('uninstall');
          }}
          back={() => setDialog('details')}
          submit={() => {
            if (dialog !== 'details') void submit(dialog);
          }}
          retry={retry}
        />
      )}
    </>
  );
}
