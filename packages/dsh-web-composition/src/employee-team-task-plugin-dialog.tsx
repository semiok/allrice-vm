import {
  Button,
  Dialog,
  DialogBody,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  IconButton,
  Switch,
} from '@allrice/ui/workbench';
import type {
  EmployeeApplicationPluginChange,
  EmployeeApplicationPluginView,
} from '@allrice/contracts/employee-application-plugin';
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import styles from './employee-team-task-plugin.module.css';

export type PluginDialog =
  'details' | EmployeeApplicationPluginChange['operation'];

// The parent keeps ownership of its existing directory or shortcut surface.
export function EmployeeTeamTaskPluginDialog({
  dialog,
  name,
  subagent,
  view,
  currentEnabled,
  hasThread,
  employees,
  selected,
  saving,
  error,
  close,
  choose,
  openPlugin,
  configure,
  uninstall,
  back,
  submit,
  retry,
}: {
  dialog: PluginDialog;
  name: string;
  subagent: boolean;
  view: EmployeeApplicationPluginView | undefined;
  currentEnabled: boolean | undefined;
  hasThread: boolean;
  employees: readonly { id: string; name: string }[];
  selected: readonly string[];
  saving: boolean;
  error: string;
  close: () => void;
  choose: (id: string, checked: boolean) => void;
  openPlugin: () => void;
  configure: () => void;
  uninstall: () => void;
  back: () => void;
  submit: () => void;
  retry: () => void;
}) {
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const popup = useEmployeeDialogLayer(() => {
    if (!saving) close();
  });
  const title =
    dialog === 'install'
      ? `安装${name}`
      : dialog === 'configure'
        ? '启用到员工'
        : dialog === 'uninstall'
          ? `卸载${name}？`
          : name;
  return (
    <Dialog
      open
      onOpenChange={(open, event) => {
        if (open) return;
        if (saving || ignoreEscape(event.reason, event.event)) event.cancel();
        else close();
      }}
    >
      <DialogContent
        ref={popup}
        aria-modal="true"
        size={dialog === 'uninstall' ? 'confirm' : 'default'}
      >
        <DialogHeader className={styles.header}>
          <div>
            <DialogTitle>{title}</DialogTitle>
            {dialog === 'details' && (
              <DialogDescription>应用插件 · AllRice 官方</DialogDescription>
            )}
          </div>
          <DialogClose
            render={
              <IconButton aria-label="关闭" disabled={saving}>
                <IconCloseOutlineRegular />
              </IconButton>
            }
          />
        </DialogHeader>
        <DialogBody className={styles.content}>
          {dialog === 'details' ? (
            subagent ? (
              <p>
                启用后，可在对话中请员工派出子智能体并行处理子任务。在对话顶部打开子智能体列表，查看进度和过程。
              </p>
            ) : (
              <>
                <p>
                  为员工启用后，在对话输入框下方开启「团队任务」。员工可以把工作交给账号内的同事。
                </p>
                {currentEnabled && !hasThread && (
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
            )
          ) : dialog === 'uninstall' ? (
            <p>卸载后，账号下所有员工将停用{name}。</p>
          ) : (
            <>
              <p>
                {dialog === 'install'
                  ? '安装到当前账号。你可以现在选择员工，也可以稍后启用。'
                  : `选择当前工作区中可以使用${name}的员工。`}
              </p>
              {view?.installed && !currentEnabled && (
                <p className={styles.muted}>当前员工尚未启用。</p>
              )}
              <ul className={styles.bindings}>
                {employees.map(({ id, name }) => (
                  <li key={id}>
                    <span>{name}</span>
                    <Switch
                      label={name}
                      checked={selected.includes(id)}
                      disabled={saving}
                      onCheckedChange={(checked) => choose(id, checked)}
                    />
                  </li>
                ))}
              </ul>
            </>
          )}
          {error && (
            <>
              <p role="alert" className={styles.muted}>
                {error}
              </p>
              <Button variant="outline" onClick={retry}>
                重试
              </Button>
            </>
          )}
        </DialogBody>
        {view && (
          <DialogFooter>
            {dialog === 'details' ? (
              <>
                {view.installed && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      className={styles.uninstall}
                      disabled={saving}
                      onClick={uninstall}
                    >
                      卸载
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={saving}
                      onClick={configure}
                    >
                      启用到员工…
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  disabled={saving || (currentEnabled && !hasThread)}
                  onClick={openPlugin}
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
                  onClick={back}
                >
                  返回
                </Button>
                <Button
                  type="button"
                  tone={dialog === 'uninstall' ? 'danger' : 'neutral'}
                  loading={saving}
                  onClick={submit}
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
            )}
          </DialogFooter>
        )}
      </DialogContent>
    </Dialog>
  );
}
