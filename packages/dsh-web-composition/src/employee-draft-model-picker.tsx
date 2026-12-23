import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconChevronRightOutlineRegular,
  IconDataOutlineRegular,
  Input,
  Menu,
} from '@deepseek-ai/dsh-client-ui-primitives';
import { Button } from '@allrice/ui/workbench';
import css from './employee-new-session-guide.module.css';

export type DraftModel = {
  label: string;
  key?: string;
  provider: string;
  model: string;
  reasoningEffort?: string;
};

export type DraftModelPickerProps = {
  models: readonly DraftModel[];
  selected: DraftModel | undefined;
  disabled: boolean;
  loading: boolean;
  unavailable: boolean;
  openRequest: number;
  onSelect(model: DraftModel): void;
};

type Choice = Pick<DraftModel, 'provider' | 'model' | 'reasoningEffort'>;

export function sameDraftRoute(a: Choice, b: Choice) {
  return a.provider === b.provider && a.model === b.model;
}

export function sameDraftModel(a: Choice, b: Choice) {
  return sameDraftRoute(a, b) && a.reasoningEffort === b.reasoningEffort;
}

export function authorizedDraftModel(
  selected: DraftModel,
  options: readonly DraftModel[],
) {
  const exact = options.find((option) => sameDraftModel(option, selected));
  if (exact || selected.reasoningEffort !== undefined) return exact;
  // Older handoffs can omit effort. Resolve only an unambiguous authorized route.
  const choices = options.filter((option) => sameDraftRoute(option, selected));
  return choices.length === 1 ? choices[0] : undefined;
}

function effortName(effort: string) {
  return effort === 'xhigh'
    ? 'XHigh'
    : effort[0]?.toUpperCase() + effort.slice(1);
}

type Pane = 'root' | 'models' | 'efforts';

export function AccountDraftModelPicker({
  models,
  selected,
  disabled,
  loading,
  unavailable,
  openRequest,
  onSelect,
}: DraftModelPickerProps) {
  const [pane, setPane] = useState<Pane>();
  const [query, setQuery] = useState('');
  const button = useRef<HTMLButtonElement>(null);
  const rows = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const handledRequest = useRef(openRequest);
  const groups = new Map<string, DraftModel>();
  for (const model of models) {
    const key = JSON.stringify([model.provider, model.model]);
    if (!groups.has(key)) groups.set(key, model);
  }
  const current = selected && authorizedDraftModel(selected, models);
  const efforts = current
    ? models.filter(
        (model) => sameDraftRoute(current, model) && model.reasoningEffort,
      )
    : [];
  const active = pane !== undefined && !disabled;
  const canOpen =
    !disabled && (models.length > 0 || !!(selected && unavailable));
  const searchable = pane === 'models' && groups.size > 4;
  const label =
    selected?.label ??
    (loading ? '正在加载模型…' : models.length ? '选择模型' : '模型不可用');
  const effortId = current?.reasoningEffort ?? selected?.reasoningEffort;
  const effort = effortId && effortName(effortId);

  function open() {
    setQuery('');
    setPane(current ? 'root' : 'models');
  }

  function choose(model: DraftModel) {
    if (!current || !sameDraftModel(current, model)) onSelect(model);
    setPane(undefined);
    button.current?.focus({ preventScroll: true });
  }

  useLayoutEffect(() => {
    if (openRequest === handledRequest.current) return;
    handledRequest.current = openRequest;
    if (canOpen) open();
  }, [openRequest, canOpen, current]);

  useLayoutEffect(() => {
    if (disabled) setPane(undefined);
    else if (pane && pane !== 'models' && !current) {
      setQuery('');
      setPane('models');
    }
  }, [disabled, pane, current]);

  useLayoutEffect(() => {
    if (!active) return;
    const target = searchable
      ? search.current
      : (rows.current?.querySelector<HTMLButtonElement>('button') ??
        button.current);
    target?.focus({ preventScroll: true });
  }, [active, pane, searchable]);

  function navigate(event: KeyboardEvent) {
    if (
      event.target === search.current &&
      (event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End')
    ) {
      event.stopPropagation();
      return;
    }
    if (event.key === 'ArrowLeft' && pane !== 'root' && current) {
      event.preventDefault();
      event.stopPropagation();
      setPane('root');
    } else if (
      event.key === 'ArrowRight' &&
      pane === 'root' &&
      event.target instanceof HTMLButtonElement &&
      rows.current?.contains(event.target)
    ) {
      event.preventDefault();
      event.stopPropagation();
      event.target.click();
    } else if (event.key === 'Enter' && event.target === search.current) {
      event.preventDefault();
      event.stopPropagation();
      rows.current
        ?.querySelector<HTMLButtonElement>('button[role=menuitemradio]')
        ?.click();
    }
  }

  function option(model: DraftModel, label: string, checked: boolean) {
    return (
      <Button
        variant="ghost"
        size="menu-item"
        key={JSON.stringify([
          model.provider,
          model.model,
          model.reasoningEffort,
        ])}
        className={css.draftModelRow}
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        onClick={() => choose(model)}
      >
        <span>{label}</span>
        {checked && <IconCheckOutlineRegular size={14} aria-hidden />}
      </Button>
    );
  }

  const visible = [...groups.values()].filter(({ label, provider }) =>
    (label + ' ' + provider).toLowerCase().includes(query.trim().toLowerCase()),
  );
  return (
    <Menu
      className={css.draftModelAnchor}
      listClassName={css.draftModelMenu}
      portal
      side="top"
      align="end"
      open={active}
      onClose={() => setPane(undefined)}
      anchor={
        <Button
          ref={button}
          variant="ghost"
          size="menu-trigger"
          type="button"
          className={css.draftModelTrigger}
          aria-label="选择模型"
          aria-haspopup="menu"
          aria-expanded={active}
          aria-busy={loading}
          data-draft-model-trigger=""
          title={label}
          disabled={!active && !canOpen}
          onClick={() => (active ? setPane(undefined) : open())}
          onKeyDown={(event) => {
            if (
              !active &&
              (event.key === 'ArrowDown' || event.key === 'ArrowUp')
            ) {
              event.preventDefault();
              open();
            }
          }}
        >
          <IconDataOutlineRegular size={16} className={css.draftModelIcon} />
          <span className={css.draftModelName}>
            <span data-draft-model-name="">{label}</span>
          </span>
          {effort && (
            <span className={css.draftEffort} data-draft-model-effort="">
              {effort}
            </span>
          )}
          <IconChevronDownOutlineRegular
            size={12}
            className={css.draftModelChevron}
          />
        </Button>
      }
    >
      <div ref={rows} onKeyDown={navigate} data-draft-model-pane={pane}>
        {pane === 'root' && (
          <>
            <Button
              variant="ghost"
              size="menu-item"
              className={css.draftModelRow}
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              onClick={() => setPane('models')}
            >
              模型<span>{label}</span>
              <IconChevronRightOutlineRegular size={14} aria-hidden />
            </Button>
            {efforts.length > 0 && (
              <Button
                variant="ghost"
                size="menu-item"
                className={css.draftModelRow}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                onClick={() => setPane('efforts')}
              >
                推理等级<span>{effort}</span>
                <IconChevronRightOutlineRegular size={14} aria-hidden />
              </Button>
            )}
          </>
        )}
        {pane === 'models' && (
          <>
            {searchable && (
              <Input
                ref={search}
                type="search"
                aria-label="搜索模型"
                placeholder="搜索模型"
                value={query}
                onChange={(event) => setQuery(event.currentTarget.value)}
              />
            )}
            {visible.map((model) => {
              const checked = current && sameDraftRoute(current, model);
              return option(checked ? current : model, model.label, !!checked);
            })}
            {visible.length === 0 && (
              <span role="status">
                {loading
                  ? '正在加载模型…'
                  : unavailable
                    ? '暂时无法读取模型目录。'
                    : '没有匹配的模型'}
              </span>
            )}
          </>
        )}
        {pane === 'efforts' &&
          efforts.map((model) =>
            option(
              model,
              effortName(model.reasoningEffort!),
              !!current && sameDraftModel(current, model),
            ),
          )}
      </div>
    </Menu>
  );
}
