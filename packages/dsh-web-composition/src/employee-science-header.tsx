import {
  Button,
  IconChecklistOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import css from './employee-science-header.module.css';

export function ScienceHeaderButton({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className={css.headerTrigger}
      aria-label="打开科研评审板"
      title="科研评审板"
      icon={<IconChecklistOutlineRegular size={16} />}
      onClick={onClick}
    />
  );
}
