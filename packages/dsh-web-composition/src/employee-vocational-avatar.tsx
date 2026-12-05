import type { EmployeeVersion } from '../../../apps/web/app/chatflow/chatflow-types';
import { employeeAccentStyle } from '../../../apps/web/app/chatflow/employee-navigation';
import sidebarCss from '../../../apps/web/app/chatflow/employee-sidebar.module.css';

export function EmployeeVocationalAvatar({
  name,
  appearance,
}: {
  name: string;
  appearance: EmployeeVersion['manifest']['appearance'];
}) {
  return (
    <span
      className={sidebarCss.initial}
      aria-hidden="true"
      style={employeeAccentStyle(name, appearance?.accentColor)}
    >
      {Array.from(name)[0] || '员'}
    </span>
  );
}
