import {
  Button as WorkbenchButton,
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
import { IconCloseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { useLayoutEffect, useRef } from 'react';
import {
  useEmployeeDialogKeyboard,
  useEmployeeDialogLayer,
} from '../../../apps/web/app/chatflow/employee-dialog-keyboard';
import styles from './employee-team-task-guide.module.css';

// The parent keeps ownership of its existing directory or shortcut surface.
export function renderEmployeeTeamTaskGuide(props: TeamTaskGuideProps) {
  return <TeamTaskGuide {...props} />;
}

interface TeamTaskGuideProps {
  container?: HTMLElement;
  state: { enabled: boolean | undefined; granted: boolean; busy: boolean };
  enabled: boolean;
  working: boolean;
  example: string;
  error: string;
  close: () => void;
  change: (enabled: boolean) => void;
  retry: () => void;
  insert: () => void;
}

function TeamTaskGuide({
  container,
  state,
  enabled,
  working,
  example,
  error,
  close,
  change,
  retry,
  insert,
}: TeamTaskGuideProps) {
  const setPopup = useEmployeeDialogLayer(close);
  const { ignoreEscape } = useEmployeeDialogKeyboard();
  const dismiss = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    // Keep keyboard dismissal on the guide when an action disables its control.
    if (working || state.busy) dismiss.current?.focus({ preventScroll: true });
  }, [working, state.busy]);
  return (
    <Dialog
      open
      disablePointerDismissal={!!container}
      onOpenChange={(open, event) => {
        if (open) return;
        if (ignoreEscape(event.reason, event.event)) event.cancel();
        else close();
      }}
    >
      <DialogContent ref={setPopup} aria-modal="true" container={container}>
        <DialogHeader className={styles.teamHeader}>
          <div>
            <DialogTitle>团队任务</DialogTitle>
            <DialogDescription>
              让当前员工请同事帮忙，并在对话里汇总结果。
            </DialogDescription>
          </div>
          <DialogClose
            render={
              <IconButton ref={dismiss} aria-label="关闭">
                <IconCloseOutlineRegular />
              </IconButton>
            }
          />
        </DialogHeader>
        <DialogBody className={styles.teamContent}>
          {state.busy && !state.granted && (
            <p role="status">正在核对团队任务权限…</p>
          )}
          <div className={styles.teamSwitch}>
            <span>团队任务</span>
            <Switch
              checked={enabled}
              disabled={state.enabled === undefined || state.busy || working}
              label="团队任务"
              onCheckedChange={change}
            />
          </div>
          <p>对当前员工的所有会话生效，随时可以在这里或输入框下方关闭。</p>
          <blockquote>{example}</blockquote>
          {error && <p role="alert">{error}</p>}
        </DialogBody>
        <DialogFooter>
          {state.enabled === undefined && !state.busy ? (
            <WorkbenchButton variant="outline" onClick={retry}>
              重新读取团队任务
            </WorkbenchButton>
          ) : (
            <WorkbenchButton loading={state.busy || working} onClick={insert}>
              {enabled ? '填入示例到对话' : '开启并填入示例'}
            </WorkbenchButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
