import { Button } from '@allrice/ui/workbench';
import { IconPlusOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives';
import { AllriceBrand } from '../../components/allrice-brand';
import styles from './sidebar-workspace-brand.module.css';

export function SidebarWorkspaceBrand({
  mobile,
  onCreateEmployee,
}: {
  mobile: boolean;
  onCreateEmployee?: () => void;
}) {
  return (
    <>
      <AllriceBrand stacked />
      {onCreateEmployee && (
        <Button
          variant="ghost"
          size={mobile ? 'sm' : 'xs'}
          className={styles.createEmployeeShortcut}
          startIcon={<IconPlusOutlineRegular size={mobile ? 16 : 14} />}
          aria-haspopup="dialog"
          onClick={onCreateEmployee}
        >
          新员工
        </Button>
      )}
    </>
  );
}
