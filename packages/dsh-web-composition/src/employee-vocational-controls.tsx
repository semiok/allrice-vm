import { Button, Switch } from '@allrice/ui/workbench';
import {
  Checkbox,
  IconChevronDownOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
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
  readFailed?: boolean;
  unconfirmed?: boolean;
  media?: ReactNode;
}>;

export type EmployeeBindingChange = {
  enabled: boolean;
  confirmed?: boolean;
};
export type EmployeeBindingReceipt = (id: string) => void;

function useEmployeeChange(
  onPublish?: (ids: readonly string[], change: EmployeeBindingChange) => void,
) {
  const pending = useRef(false);
  const [changes, setChanges] = useState<
    ReadonlyMap<string, EmployeeBindingChange>
  >(() => new Map());
  const [writingIds, setWritingIds] = useState<readonly string[]>([]);
  const publish = (ids: readonly string[], change: EmployeeBindingChange) => {
    onPublish?.(ids, change);
    setChanges((previous) => {
      const next = new Map(previous);
      for (const id of ids) next.set(id, change);
      return next;
    });
  };
  async function save(
    ids: readonly string[],
    enabled: boolean,
    apply: (receipt: EmployeeBindingReceipt) => Promise<boolean>,
  ) {
    if (pending.current || !ids.length) return;
    pending.current = true;
    setWritingIds(ids);
    publish(ids, { enabled });
    const unsettled = new Set(ids);
    let confirmed = false;
    try {
      confirmed = await apply((id) => {
        if (unsettled.delete(id)) publish([id], { enabled, confirmed: true });
      });
    } catch {
      // An uncertain write stays on the last confirmed value until re-read.
    } finally {
      if (unsettled.size) publish([...unsettled], { enabled, confirmed });
      pending.current = false;
      setWritingIds([]);
    }
  }
  const saving = writingIds.length > 0;
  return { changes, save, saving, writingIds };
}

function ChangeStatus({
  change,
  id,
  label,
  checked,
  reading,
  readFailed,
  batchPending,
  unconfirmed,
}: {
  change?: EmployeeBindingChange;
  id: string;
  label: string;
  checked: boolean;
  reading?: boolean;
  readFailed?: boolean;
  batchPending?: boolean;
  unconfirmed?: boolean;
}) {
  let phase:
    'pending' | 'saved' | 'done' | 'failed' | 'read-failed' | undefined;
  if (readFailed) phase = 'read-failed';
  else if (change) {
    const matches = change.enabled === checked;
    if (change.confirmed === undefined) phase = 'pending';
    else if (unconfirmed || (!change.confirmed && (reading || !matches)))
      phase = 'failed';
    else if (change.confirmed && !matches && (batchPending || reading))
      phase = 'saved';
    else if (matches) phase = 'done';
  } else if (unconfirmed) phase = 'failed';
  const message =
    phase &&
    {
      pending: '正在更新',
      saved: '已保存',
      done: '已更新',
      failed: '更新未确认',
      'read-failed': '读取失败',
    }[phase];
  return (
    <span
      id={id}
      className={css.changeStatus}
      role="status"
      aria-label={message ? `${label} · ${message}` : undefined}
      data-failed={phase === 'failed' || phase === 'read-failed' || undefined}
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
  readFailed,
  unconfirmed,
  batchChange,
  batchPending,
  disableOnly,
  onDirectChange,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  reading?: boolean;
  readFailed?: boolean;
  unconfirmed?: boolean;
  batchChange?: EmployeeBindingChange;
  batchPending?: boolean;
  disableOnly?: boolean;
  onDirectChange?(change: EmployeeBindingChange): void;
  onChange(enabled: boolean): Promise<boolean>;
}) {
  const { changes, save, saving } = useEmployeeChange((_ids, nextChange) =>
    onDirectChange?.(nextChange),
  );
  const statusId = useId();
  const change = batchChange ?? changes.get(label);
  const optimisticChecked =
    change !== undefined &&
    (change.confirmed === undefined ||
      (!unconfirmed && change.confirmed === true && (batchPending || reading)))
      ? change.enabled
      : checked;
  const update = (enabled: boolean) => {
    void save([label], enabled, () => onChange(enabled));
  };
  return (
    <span className={css.bindingControl}>
      <ChangeStatus
        change={change}
        id={statusId}
        label={label}
        checked={checked}
        reading={reading}
        readFailed={readFailed}
        batchPending={batchPending}
        unconfirmed={unconfirmed}
      />
      {disableOnly ? (
        checked ? (
          <Button
            type="button"
            variant="outline"
            className={css.disableBindingBtn}
            disabled={disabled || saving}
            aria-describedby={statusId}
            onClick={() => update(false)}
          >
            停用绑定
          </Button>
        ) : (
          <span className={css.bindingNoteText}>不可开启</span>
        )
      ) : (
        <Switch
          label={label}
          checked={optimisticChecked}
          disabled={disabled || saving}
          aria-busy={
            saving ||
            (change !== undefined && change.confirmed === undefined) ||
            undefined
          }
          aria-describedby={statusId}
          onCheckedChange={update}
        />
      )}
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
  collapsible = false,
  available = true,
  busy,
  reading,
  unconfirmed,
}: {
  choices: readonly VocationalChoice[];
  disabled?: boolean;
  bulkDisabled?: boolean;
  onChange?(ids: readonly string[], enabled: boolean): void;
  commit?(
    ids: readonly string[],
    enabled: boolean,
    receipt: EmployeeBindingReceipt,
  ): Promise<boolean>;
  flat?: boolean;
  collapsible?: boolean;
  available?: boolean;
  busy?: boolean;
  reading?: boolean;
  unconfirmed?: boolean;
}) {
  const { changes, save, saving, writingIds } = useEmployeeChange();
  const statusIds = useId();
  const [open, setOpen] = useState(false);
  if (!available && !changes.size) return null;
  function update(ids: readonly string[], enabled: boolean) {
    if (!available || disabled || busy || saving) return;
    if (commit)
      void save(ids, enabled, (receipt) => commit(ids, enabled, receipt));
    else onChange?.(ids, enabled);
  }
  return (
    <section className={css.employeePicker} aria-label="按员工启用">
      {collapsible && (
        <h3 className={css.employeeGroupHeading}>
          <Button
            variant="ghost"
            type="button"
            className={css.employeeGroupToggle}
            aria-expanded={open}
            aria-controls={statusIds}
            onClick={() => setOpen(!open)}
          >
            <span className={css.employeeGroupLabel}>
              <span className={css.employeeGroupTitle}>按员工启用</span>
              <span className={css.count}>
                {choices.filter(({ checked }) => checked).length} /{' '}
                {choices.length}
              </span>
            </span>
            <span className={css.employeeGroupChevron} aria-hidden="true">
              <IconChevronDownOutlineRegular size={16} />
            </span>
          </Button>
        </h3>
      )}
      {(!collapsible || open) && (
        <div className={css.pickerHeader}>
          {!collapsible && <h3>按员工启用</h3>}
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
      )}
      <ul
        id={statusIds}
        className={flat ? css.pickerRows : css.pickerGrid}
        hidden={collapsible && !open}
      >
        {choices.map(
          ({
            id,
            label,
            media,
            checked,
            disabled: locked,
            reading: rowReading,
            readFailed,
            unconfirmed: rowUnconfirmed,
          }) => {
            const rowChange = changes.get(id);
            const rowIsUnconfirmed =
              rowUnconfirmed ??
              (unconfirmed ||
                (changes.has(id) &&
                  locked &&
                  rowChange?.confirmed !== undefined));
            const optimisticRowChecked =
              rowChange !== undefined &&
              (rowChange.confirmed === undefined ||
                (!rowIsUnconfirmed &&
                  rowChange.confirmed === true &&
                  ((rowReading ?? reading) || writingIds.includes(id))))
                ? rowChange.enabled
                : checked;
            return (
              <li key={id}>
                {media}
                <span className={css.pickerName}>{label}</span>
                {commit && (
                  <ChangeStatus
                    change={rowChange}
                    id={`${statusIds}-${id}`}
                    label={label}
                    checked={checked}
                    reading={rowReading ?? reading}
                    readFailed={readFailed}
                    batchPending={writingIds.includes(id)}
                    unconfirmed={rowIsUnconfirmed}
                  />
                )}
                <Switch
                  className={css.pickerSwitch}
                  label={label}
                  checked={optimisticRowChecked}
                  disabled={!available || disabled || locked}
                  {...((busy || saving) && { 'aria-disabled': true })}
                  aria-describedby={commit ? `${statusIds}-${id}` : undefined}
                  aria-busy={
                    (rowChange !== undefined &&
                      rowChange.confirmed === undefined) ||
                    undefined
                  }
                  onCheckedChange={(enabled) => update([id], enabled)}
                />
              </li>
            );
          },
        )}
      </ul>
    </section>
  );
}
