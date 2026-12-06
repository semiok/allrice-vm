import { Switch } from '@allrice/ui/workbench';
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalChoice = Readonly<{
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  reading?: boolean;
  media?: ReactNode;
}>;

type EmployeeChange = {
  ids: readonly string[];
  enabled: boolean;
  confirmed?: boolean;
};

function useEmployeeChange() {
  const pending = useRef(false);
  const [change, setChange] = useState<EmployeeChange>();
  async function save(
    ids: readonly string[],
    enabled: boolean,
    apply: () => Promise<boolean>,
  ) {
    if (pending.current || !ids.length) return;
    pending.current = true;
    setChange({ ids, enabled });
    let confirmed = false;
    try {
      confirmed = await apply();
    } catch {
      // An uncertain write stays on the last confirmed value until re-read.
    } finally {
      setChange({ ids, enabled, confirmed });
      pending.current = false;
    }
  }
  return { change, save };
}

function ChangeStatus({
  change,
  id,
  checked,
  reading,
  unconfirmed,
}: {
  change?: EmployeeChange;
  id: string;
  checked: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
}) {
  let phase: 'pending' | 'done' | 'failed' | undefined;
  if (change?.ids.includes(id)) {
    if (change.confirmed === undefined || (change.confirmed && reading))
      phase = 'pending';
    else if (unconfirmed || (!change.confirmed && change.enabled !== checked))
      phase = 'failed';
    else if (change.enabled === checked) phase = 'done';
  }
  const message =
    phase &&
    { pending: '正在更新', done: '已更新', failed: '更新未确认' }[phase];
  return (
    <span
      className={css.changeStatus}
      role="status"
      data-failed={phase === 'failed' || undefined}
    >
      {message}
    </span>
  );
}

export function VocationalBindingSwitch({
  label,
  checked,
  disabled,
  reading,
  unconfirmed,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
  onChange(enabled: boolean): Promise<boolean>;
}) {
  const { change, save } = useEmployeeChange();
  const saving = !!change && change.confirmed === undefined;
  return (
    <span className={css.bindingControl}>
      <ChangeStatus
        change={change}
        id={label}
        checked={checked}
        reading={reading}
        unconfirmed={unconfirmed}
      />
      <Switch
        label={label}
        checked={checked}
        disabled={disabled || saving}
        aria-busy={saving || undefined}
        onCheckedChange={(enabled) =>
          void save([label], enabled, () => onChange(enabled))
        }
      />
    </span>
  );
}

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
  commit,
  flat,
  available = true,
  busy,
  reading,
  unconfirmed,
}: {
  choices: readonly VocationalChoice[];
  disabled?: boolean;
  bulkDisabled?: boolean;
  onChange?(ids: readonly string[], enabled: boolean): void;
  commit?(ids: readonly string[], enabled: boolean): Promise<boolean>;
  flat?: boolean;
  available?: boolean;
  busy?: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
}) {
  const { change, save } = useEmployeeChange();
  const saving = !!change && change.confirmed === undefined;
  if (!available && !change) return null;
  function update(ids: readonly string[], enabled: boolean) {
    if (!available || disabled || busy || saving) return;
    if (commit) void save(ids, enabled, () => commit(ids, enabled));
    else onChange?.(ids, enabled);
  }
  return (
    <section className={css.employeePicker} aria-label="按员工启用">
      <div className={css.pickerHeader}>
        <h3>按员工启用</h3>
        <VocationalSelectAll
          choices={choices.filter(
            (choice) =>
              !choice.disabled ||
              ((saving || (choice.reading ?? reading)) &&
                change?.ids.includes(choice.id)),
          )}
          disabled={!available || disabled || bulkDisabled || busy || saving}
          onChange={update}
        />
      </div>
      <ul className={flat ? css.pickerRows : css.pickerGrid}>
        {choices.map(
          ({
            id,
            label,
            media,
            checked,
            disabled: locked,
            reading: rowReading,
          }) => (
            <li key={id}>
              {media}
              <span className={css.pickerName}>{label}</span>
              {commit && (
                <ChangeStatus
                  change={change}
                  id={id}
                  checked={checked}
                  reading={rowReading ?? reading}
                  unconfirmed={unconfirmed || locked}
                />
              )}
              <Switch
                className={css.pickerSwitch}
                label={label}
                checked={checked}
                disabled={!available || disabled || locked}
                {...((busy || saving) && { 'aria-disabled': true })}
                aria-busy={(saving && change.ids.includes(id)) || undefined}
                onCheckedChange={(enabled) => update([id], enabled)}
              />
            </li>
          ),
        )}
      </ul>
    </section>
  );
}
