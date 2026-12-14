import type { EmployeeVersion } from '../../../apps/web/app/chatflow/chatflow-types';
import { EmployeeAvatar } from '../../../apps/web/app/chatflow/employee-avatar';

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
    <EmployeeAvatar
      name={name}
      accentColor={appearance?.accentColor}
      size={28}
      className={className}
    />
  );
}
