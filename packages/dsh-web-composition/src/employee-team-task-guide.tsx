import {
  StatusNotice,
  Button as WorkbenchButton,
  DialogFooter,
  Switch,
} from '@allrice/ui/workbench';
import styles from './employee-team-task-guide.module.css';

interface TeamTaskGuideProps {
  state: { enabled: boolean | undefined; granted: boolean; busy: boolean };
  enabled: boolean;
  working: boolean;
  example: string;
  error: string;
  change: (enabled: boolean) => void;
  retry: () => void;
  insert: () => void;
}

export function EmployeeTeamTaskGuide({
  state,
  enabled,
  working,
  example,
  error,
  change,
  retry,
  insert,
}: TeamTaskGuideProps) {
  const busy = state.busy || working;
  return (
    <>
      <div className={styles.teamContent}>
        <p>让当前员工请同事帮忙，并在对话里汇总结果。</p>
        {state.busy && !state.granted && (
          <StatusNotice>正在核对团队任务权限…</StatusNotice>
        )}
        <div className={styles.teamSwitch}>
          <span>团队任务</span>
          <Switch
            checked={enabled}
            disabled={state.enabled === undefined || busy}
            label="团队任务"
            onCheckedChange={change}
          />
        </div>
        <p>对当前员工的所有会话生效，随时可以在这里或输入框下方关闭。</p>
        <blockquote>{example}</blockquote>
        {error && <StatusNotice tone="danger">{error}</StatusNotice>}
      </div>
      <DialogFooter style={{ paddingInline: 0, paddingBlockEnd: 0 }}>
        {state.enabled === undefined && !state.busy ? (
          <WorkbenchButton variant="outline" onClick={retry}>
            重新读取团队任务
          </WorkbenchButton>
        ) : (
          <WorkbenchButton disabled={busy} aria-busy={busy} onClick={insert}>
            {enabled ? '填入示例到对话' : '开启并填入示例'}
          </WorkbenchButton>
        )}
      </DialogFooter>
    </>
  );
}
