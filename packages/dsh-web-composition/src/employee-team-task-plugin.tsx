import {
  teamTaskPlugin,
  type TeamTaskPluginChange,
  type TeamTaskPluginView,
} from '@allrice/contracts/team-task-plugin';
import { Button, Modal, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  notifyTeamTaskPluginChange,
  requestTeamTaskPlugin,
  watchTeamTaskPluginChanges,
} from './employee-team-task-plugin-http';
import { EmployeeVocationalPluginCard } from './employee-vocational-plugin-card';
import {
  VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import css from './employee-vocational-skills.module.css';
import styles from './employee-team-task-plugin.module.css';

type Dialog = 'details' | TeamTaskPluginChange['operation'];
const responseTimeoutMs = 8_000;
const loadError = '暂时无法读取团队任务状态。';

type TeamTaskBindings = {
  view: TeamTaskPluginView | undefined;
  saving: boolean;
  feedback: ReactNode;
  setEnabled(employeeId: string, enabled: boolean): void;
};

export function EmployeeTeamTaskPlugin({
  scope,
  scopeSignal,
  employees,
  pendingChanges,
  back,
  renderEmployees,
}: {
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  employees: readonly { id: string; name: string }[];
  pendingChanges: Map<string, TeamTaskPluginChange>;
  back(): void;
  renderEmployees?(bindings: TeamTaskBindings): ReactNode;
}) {
  const [view, setView] = useState<TeamTaskPluginView>();
  const [dialog, setDialog] = useState<Dialog>();
  const [selected, setSelected] = useState<readonly string[]>([]);
  const [initial, setInitial] = useState<TeamTaskPluginView>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [loadAttempt, setLoadAttempt] = useState(0);
  const opening = useRef<AbortController | undefined>(undefined);
  const latest = useRef<TeamTaskPluginView | undefined>(undefined);
  const { organizationId, personId, workspaceId, employeeInstanceId } = scope;

  const observe = useCallback(
    (next: TeamTaskPluginView) => {
      if (latest.current && latest.current.revision > next.revision)
        return latest.current;
      latest.current = next;
      setView(next);
      const change = pendingChanges.get(workspaceId);
      if (change && next.revision > change.revision) {
        pendingChanges.delete(workspaceId);
        const applied =
          change.operation === 'configure'
            ? next.installed &&
              change.employeeChanges.every(
                ({ employeeId, enabled }) =>
                  next.enabledEmployeeIds.includes(employeeId) === enabled,
              )
            : next.installed === (change.operation === 'install');
        if (applied)
          notifyTeamTaskPluginChange(
            { organizationId, personId, workspaceId, employeeInstanceId },
            change,
          );
      }
      return next;
    },
    [pendingChanges, organizationId, personId, workspaceId, employeeInstanceId],
  );

  useLayoutEffect(() => {
    const stop = watchTeamTaskPluginChanges(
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
  }, [organizationId, personId, workspaceId, employeeInstanceId]);

  useEffect(() => {
    const controller = new AbortController();
    const active = AbortSignal.any([controller.signal, scopeSignal]);
    const request = AbortSignal.any([
      active,
      AbortSignal.timeout(responseTimeoutMs),
    ]);
    void requestTeamTaskPlugin(scope, request).then(
      (next) => {
        if (!active.aborted) {
          observe(next);
          setError((previous) => {
            // r1-exempt(display): clear this component's own load error after a successful GET
            return previous === loadError ? '' : previous;
          });
        }
      },
      () => {
        if (!active.aborted) setError((previous) => previous || loadError);
      },
    );
    return () => controller.abort();
  }, [scope, scopeSignal, loadAttempt, observe]);

  function submit(operation: TeamTaskPluginChange['operation']) {
    if (!initial || saving) return;
    const { revision, enabledEmployeeIds } = initial;
    let change: TeamTaskPluginChange;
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

  async function applyChange(change: TeamTaskPluginChange) {
    if (saving) return;
    setSaving(true);
    setError('');
    try {
      const request = AbortSignal.any([
        scopeSignal,
        AbortSignal.timeout(responseTimeoutMs),
      ]);
      const next = await requestTeamTaskPlugin(scope, request, change);
      if (scopeSignal.aborted) return;
      if (observe(next) === next) notifyTeamTaskPluginChange(scope, change);
      if (!renderEmployees) setDialog('details');
    } catch (error) {
      if (scopeSignal.aborted) return;
      if (!renderEmployees) setDialog('details');
      setError('暂时无法确认操作结果，请重新读取。');
      if (
        !(error instanceof VocationalSkillRequestError) ||
        error.status >= 500
      )
        pendingChanges.set(workspaceId, change);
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
      const next = await requestTeamTaskPlugin(scope, request);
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
    } catch {
      if (!active.aborted) setError(loadError);
    } finally {
      if (opening.current === controller) {
        opening.current = undefined;
        if (!scopeSignal.aborted) setSaving(false);
      }
    }
  }

  const currentEnabled = view?.enabledEmployeeIds.includes(employeeInstanceId);
  const title =
    dialog === 'install'
      ? '安装团队任务'
      : dialog === 'configure'
        ? '启用到员工'
        : dialog === 'uninstall'
          ? '卸载团队任务？'
          : teamTaskPlugin.name;
  const notice = error ? (
    <>
      <p role="alert" className={css.muted}>
        {error}
      </p>
      <Button
        type="button"
        size="sm"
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
    label: '启用到员工…',
    disabled: saving,
    onClick: () => configure('configure'),
  };
  const openAction = {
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
  return (
    <>
      <EmployeeVocationalPluginCard
        title={teamTaskPlugin.name}
        description={teamTaskPlugin.description}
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
        <Modal
          open
          closeLabel="关闭"
          title={title}
          description={
            dialog === 'details' ? '应用插件 · AllRice 官方' : undefined
          }
          className={`${styles.modal} ${css.pluginTheme}`}
          contentClassName={styles.content}
          onClose={() => {
            if (!saving) setDialog(undefined);
          }}
          footer={
            view &&
            (dialog === 'details' ? (
              <>
                {view.installed && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={saving}
                      onClick={() => {
                        setInitial(view);
                        setDialog('uninstall');
                      }}
                    >
                      卸载
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={saving}
                      onClick={() => configure('configure')}
                    >
                      启用到员工…
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="primary"
                  disabled={saving || (currentEnabled && !scope.threadId)}
                  onClick={() => void open()}
                >
                  {view.installed ? '打开' : '安装…'}
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  disabled={saving}
                  onClick={() => setDialog('details')}
                >
                  返回
                </Button>
                <Button
                  type="button"
                  variant="primary"
                  disabled={saving}
                  onClick={() => void submit(dialog)}
                >
                  {saving
                    ? '正在保存…'
                    : dialog === 'install'
                      ? selected.length
                        ? '安装并启用'
                        : '仅安装'
                      : dialog === 'uninstall'
                        ? '确认卸载'
                        : '保存'}
                </Button>
              </>
            ))
          }
        >
          {dialog === 'details' ? (
            <>
              <p>
                为员工启用后，在左侧打开「团队任务」并开启当前会话的开关。员工可以把工作交给账号内的同事。
              </p>
              {currentEnabled && !scope.threadId && (
                <p>请先从左侧打开该员工的主会话。</p>
              )}
              <dl className={styles.features}>
                <dt>委派进度</dt>
                <dd>在原对话里查看受理、排队、执行和结果。</dd>
                <dt>同事各自工作</dt>
                <dd>
                  同事使用自己的人设、工作区、记忆和权限，按账号权限共享文件。
                </dd>
                <dt>打开同事会话</dt>
                <dd>从进展卡打开同事的独立会话，查看具体过程。</dd>
              </dl>
            </>
          ) : dialog === 'uninstall' ? (
            <p>卸载后，账号下所有员工将停用团队任务。</p>
          ) : (
            <>
              <p>
                {dialog === 'install'
                  ? '安装到当前账号。你可以现在选择员工，也可以稍后启用。'
                  : '选择当前工作区中可以使用团队任务的员工。'}
              </p>
              {view?.installed && !currentEnabled && (
                <p className={css.muted}>当前员工尚未启用。</p>
              )}
              <ul className={css.bindings}>
                {employees.map(({ id, name }) => (
                  <li key={id}>
                    <span>{name}</span>
                    <Switch
                      label={name}
                      checked={selected.includes(id)}
                      disabled={saving}
                      onChange={(checked) =>
                        setSelected((previous) =>
                          checked
                            ? [...previous, id]
                            : previous.filter((employee) => employee !== id),
                        )
                      }
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          {notice}
        </Modal>
      )}
    </>
  );
}
