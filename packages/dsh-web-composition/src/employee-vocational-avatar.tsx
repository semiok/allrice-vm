import type { EmployeeVersion } from '../../../apps/web/app/chatflow/chatflow-types';
import { employeeAccentStyle } from '../../../apps/web/app/chatflow/employee-navigation';
import sidebarCss from '../../../apps/web/app/chatflow/employee-sidebar.module.css';

export function EmployeeVocationalAvatar({
  name,
  appearance,
  className,
}: {
  name: string;
  appearance: EmployeeVersion['manifest']['appearance'];
  className?: string;
}) {
  return (
    <span
      className={
        className ? `${sidebarCss.initial} ${className}` : sidebarCss.initial
      }
      aria-hidden="true"
      style={employeeAccentStyle(name, appearance?.accentColor)}
    >
      {Array.from(name)[0] || '员'}
    </span>
  );
}
