import {
  StatusNotice,
  Button as WorkbenchButton,
  DialogFooter,
} from '@allrice/ui/workbench';
import styles from './employee-team-task-guide.module.css';

export function EmployeeTeamTaskGuide({
  working,
  example,
  error,
  insert,
}: {
  working: boolean;
  example: string;
  error: string;
  insert(): void;
}) {
  return (
    <>
      <div className={styles.teamContent}>
        <p>让当前员工请同事帮忙，并在对话里汇总结果。</p>
        <blockquote>{example}</blockquote>
        {error && <StatusNotice tone="danger">{error}</StatusNotice>}
      </div>
      <DialogFooter style={{ paddingInline: 0, paddingBlockEnd: 0 }}>
        <WorkbenchButton
          disabled={working}
          aria-busy={working}
          onClick={insert}
        >
          填入示例到对话
        </WorkbenchButton>
      </DialogFooter>
    </>
  );
}
