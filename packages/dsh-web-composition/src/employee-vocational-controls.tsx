import { Switch } from '@allrice/ui/workbench';
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives';
import { useLayoutEffect, useRef, type ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalChoice = Readonly<{
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  media?: ReactNode;
}>;

export function useCurrentEmployeeIds(employees: readonly { id: string }[]) {
  const current = useRef(new Set(employees.map(({ id }) => id)));
  useLayoutEffect(() => {
    current.current = new Set(employees.map(({ id }) => id));
  }, [employees]);
  return current;
}

export function VocationalSelectAll({
  choices,
  disabled,
  onChange,
}: {
  choices: readonly VocationalChoice[];
  disabled?: boolean;
  onChange(ids: readonly string[], enabled: boolean): void;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const selected = choices.filter(({ checked }) => checked).length;
  const checked = choices.length > 0 && selected === choices.length;
  const mixed = selected > 0 && !checked;
  useLayoutEffect(() => {
    // rc.2 renders a native checkbox but only exposes a boolean prop.
    const input = host.current?.querySelector<HTMLInputElement>('input');
    if (input) input.indeterminate = mixed;
  });
  return (
    <span ref={host} className={css.selectAll}>
      <Checkbox
        label="全选"
        checked={checked}
        disabled={disabled || !choices.length}
        onChange={() =>
          onChange(
            choices
              .filter((choice) => choice.checked === checked)
              .map(({ id }) => id),
            !checked,
          )
        }
      />
    </span>
  );
}

export function VocationalEmployeePicker({
  choices,
  disabled,
  bulkDisabled,
  onChange,
}: {
  choices: readonly VocationalChoice[];
  disabled?: boolean;
  bulkDisabled?: boolean;
  onChange(ids: readonly string[], enabled: boolean): void;
}) {
  return (
    <section className={css.employeePicker} aria-label="按员工启用">
      <div className={css.pickerHeader}>
        <h3>按员工启用</h3>
        <VocationalSelectAll
          choices={choices.filter((choice) => !choice.disabled)}
          disabled={disabled || bulkDisabled}
          onChange={onChange}
        />
      </div>
      <ul className={css.pickerGrid}>
        {choices.map(({ id, label, media, checked, disabled: locked }) => (
          <li key={id}>
            {media}
            <span className={css.pickerName}>{label}</span>
            <Switch
              className={css.pickerSwitch}
              label={label}
              checked={checked}
              disabled={disabled || locked}
              onCheckedChange={(enabled) => onChange([id], enabled)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}
