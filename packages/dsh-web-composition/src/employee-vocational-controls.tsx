import { Switch } from '@allrice/ui/workbench';
import { Checkbox } from '@deepseek-ai/dsh-client-ui-primitives';
import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import css from './employee-vocational-catalog.module.css';

export type VocationalChoice = Readonly<{
  id: string;
  label: string;
  checked: boolean;
  disabled?: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
  media?: ReactNode;
}>;

export type EmployeeBindingChange = {
  enabled: boolean;
  confirmed?: boolean;
};

function useEmployeeChange() {
  const pending = useRef(false);
  const [changes, setChanges] = useState<
    ReadonlyMap<string, EmployeeBindingChange>
  >(() => new Map());
  const publish = (ids: readonly string[], change: EmployeeBindingChange) =>
    setChanges((previous) => {
      const next = new Map(previous);
      for (const id of ids) next.set(id, change);
      return next;
    });
  async function save(
    ids: readonly string[],
    enabled: boolean,
    apply: () => Promise<boolean>,
  ) {
    if (pending.current || !ids.length) return;
    pending.current = true;
    publish(ids, { enabled });
    let confirmed = false;
    try {
      confirmed = await apply();
    } catch {
      // An uncertain write stays on the last confirmed value until re-read.
    } finally {
      publish(ids, { enabled, confirmed });
      pending.current = false;
    }
  }
  const saving = [...changes.values()].some(
    ({ confirmed }) => confirmed === undefined,
  );
  return { changes, save, saving };
}

function ChangeStatus({
  change,
  id,
  label,
  checked,
  reading,
  unconfirmed,
}: {
  change?: EmployeeBindingChange;
  id: string;
  label: string;
  checked: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
}) {
  let phase: 'pending' | 'done' | 'failed' | undefined;
  if (change) {
    if (
      change.confirmed === undefined ||
      (reading && (unconfirmed || change.enabled !== checked))
    )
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
      id={id}
      className={css.changeStatus}
      role="status"
      aria-label={message ? `${label} · ${message}` : undefined}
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
  batchChange,
  onDirectChange,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
  batchChange?: EmployeeBindingChange;
  onDirectChange?(): void;
  onChange(enabled: boolean): Promise<boolean>;
}) {
  const { changes, save, saving } = useEmployeeChange();
  const statusId = useId();
  const change = batchChange ?? changes.get(label);
  return (
    <span className={css.bindingControl}>
      <ChangeStatus
        change={change}
        id={statusId}
        label={label}
        checked={checked}
        reading={reading}
        unconfirmed={unconfirmed}
      />
      <Switch
        label={label}
        checked={checked}
        disabled={disabled || saving}
        aria-busy={saving || undefined}
        aria-describedby={statusId}
        onCheckedChange={(enabled) => {
          onDirectChange?.();
          void save([label], enabled, () => onChange(enabled));
        }}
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
  const { changes, save, saving } = useEmployeeChange();
  const statusIds = useId();
  if (!available && !changes.size) return null;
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
              ((choice.reading ?? reading) && changes.has(choice.id)) ||
              (changes.has(choice.id) &&
                changes.get(choice.id)?.confirmed === undefined),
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
            unconfirmed: rowUnconfirmed,
          }) => (
            <li key={id}>
              {media}
              <span className={css.pickerName}>{label}</span>
              {commit && (
                <ChangeStatus
                  change={changes.get(id)}
                  id={`${statusIds}-${id}`}
                  label={label}
                  checked={checked}
                  reading={rowReading ?? reading}
                  unconfirmed={rowUnconfirmed ?? (unconfirmed || locked)}
                />
              )}
              <Switch
                className={css.pickerSwitch}
                label={label}
                checked={checked}
                disabled={!available || disabled || locked}
                {...((busy || saving) && { 'aria-disabled': true })}
                aria-describedby={commit ? `${statusIds}-${id}` : undefined}
                aria-busy={
                  (changes.has(id) &&
                    changes.get(id)?.confirmed === undefined) ||
                  undefined
                }
                onCheckedChange={(enabled) => update([id], enabled)}
              />
            </li>
          ),
        )}
      </ul>
    </section>
  );
}
