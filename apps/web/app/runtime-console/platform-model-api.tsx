'use client';

import {
  platformModelApiProviders,
  type PlatformApiModel,
  type PlatformModelApiProbe,
  type PlatformModelApiProvider,
  type PlatformModelApiState,
  type PlatformModelApiWrite,
  type PlatformModelRoute,
} from '@allrice/contracts/platform-model-api';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentProps,
  type FormEvent,
} from 'react';
import {
  AdminButton,
  AdminDialog,
  AdminStatus,
} from '../../components/admin/admin-ui';
import { SelectField } from '../../components/select-field';
import { CodexSubscriptionsPanel } from './codex-subscriptions';
import css from './platform-model-api.module.css';

const url = '/api/v1/admin/platform-model-api';
const providerIds = Object.keys(
  platformModelApiProviders,
) as PlatformModelApiProvider[];
const providerName = (id: PlatformModelRoute['provider']) =>
  id === 'openai-codex' ? 'OpenAI Codex' : platformModelApiProviders[id];
const routeKey = (route: Pick<PlatformModelRoute, 'provider' | 'model'>) =>
  `${route.provider}/${route.model}`;
type Provider = PlatformModelApiState['providers'][number];
type Action = PlatformModelApiWrite extends infer Action
  ? Action extends { revision: number }
    ? Omit<Action, 'revision'>
    : never
  : never;
const sameDefault = (
  left: PlatformModelRoute | null,
  right: PlatformModelRoute | null,
) =>
  left === right ||
  (left !== null &&
    right !== null &&
    routeKey(left) === routeKey(right) &&
    left.reasoningEffort === right.reasoningEffort);

async function read<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null);
  if (!response.ok)
    throw new Error(body?.error?.message ?? '模型配置暂时不可用。');
  return body as T;
}
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : '模型配置暂时不可用。';
const effortLabels: Record<string, string> = {
  off: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

function ProviderEditor({
  record,
  existing,
  busy,
  save,
  close,
}: {
  record: Provider | null;
  existing: readonly Provider[];
  busy: boolean;
  save(action: Action): Promise<void>;
  close(): void;
}) {
  const [provider, setProvider] = useState<PlatformModelApiProvider | ''>(
    record?.id ?? '',
  );
  const [models, setModels] = useState<readonly PlatformApiModel[] | null>(
    null,
  );
  const [selected, setSelected] = useState<readonly string[] | null>(
    record?.modelIds ?? null,
  );
  const [status, setStatus] = useState<PlatformModelApiProbe['status']>();
  const [expanded, setExpanded] = useState(false);
  const [visible, setVisible] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState('');
  const key = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const probe = useRef<AbortController | null>(null);
  const disabled = busy || testing;
  useEffect(() => {
    (record ? key.current : select.current)?.focus();
    return () => probe.current?.abort();
  }, [record]);

  function input() {
    if (!provider) {
      setNotice('请先选择提供商。');
      select.current?.focus();
      return;
    }
    const apiKey = key.current?.value.trim();
    if (!apiKey && !record) {
      setNotice('请输入该提供商的 API 密钥。');
      key.current?.focus();
      return;
    }
    return { provider, ...(apiKey && { apiKey }) };
  }

  async function discover() {
    const draft = input();
    if (!draft || disabled) return;
    const controller = new AbortController();
    probe.current = controller;
    setTesting(true);
    setNotice('');
    try {
      const result = await read<PlatformModelApiProbe>(
        await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(draft),
          signal: controller.signal,
        }),
      );
      if (controller.signal.aborted) return;
      setModels(result.models);
      setStatus(result.status);
      if (result.status === 'rejected')
        setNotice('提供商拒绝了密钥，请核对后再试。');
    } catch (error) {
      if (!controller.signal.aborted) setNotice(errorText(error));
    } finally {
      if (!controller.signal.aborted) setTesting(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const draft = input();
    if (!draft) return;
    if (status === 'rejected') {
      setNotice('请更正被提供商拒绝的密钥。');
      return;
    }
    if (selected?.length === 0) {
      setNotice('至少勾选一个模型，也可以恢复全部内置模型。');
      return;
    }
    setNotice('');
    try {
      await save({
        action: 'save',
        ...draft,
        modelIds: selected ? [...selected] : null,
      });
      if (key.current) key.current.value = '';
    } catch (error) {
      setNotice(errorText(error));
    }
  }
  return (
    <form
      className={css.editor}
      aria-label={record ? '编辑提供商' : '添加提供商'}
      onSubmit={submit}
    >
      <h3>{record ? '编辑提供商' : '添加提供商'}</h3>
      <div className={css.fields}>
        <label>
          提供商
          <SelectField
            ref={select}
            className={css.select}
            value={provider}
            disabled={disabled || Boolean(record)}
            onChange={(event) => {
              setProvider(event.target.value as PlatformModelApiProvider);
              if (key.current) key.current.value = '';
              setModels(null);
              setSelected(null);
              setStatus(undefined);
              setNotice('');
              setVisible(false);
              setExpanded(false);
            }}
          >
            <option value="" disabled>
              请选择提供商
            </option>
            {providerIds
              .filter((id) =>
                record
                  ? record.id === id
                  : !existing.some((row) => row.id === id),
              )
              .map((id) => (
                <option
                  value={id}
                  key={id}
                >{`${providerName(id)} · ${id}`}</option>
              ))}
          </SelectField>
        </label>
        <div className={css.keyField}>
          <label htmlFor="platform-model-api-key">API 密钥</label>
          <div className={css.keyControl}>
            <input
              id="platform-model-api-key"
              ref={key}
              type={visible ? 'text' : 'password'}
              disabled={disabled}
              autoComplete="new-password"
              spellCheck={false}
              autoCapitalize="none"
              placeholder={record ? '留空保留原密钥' : '输入 API 密钥'}
              onChange={() => {
                setStatus(undefined);
                setNotice('');
              }}
            />
            <AdminButton
              variant="quiet"
              onClick={() => setVisible(!visible)}
              disabled={disabled}
            >
              {visible ? '隐藏' : '显示'}
            </AdminButton>
          </div>
          {record && <span className={css.hint}>已保存 · {record.mask}</span>}
        </div>
      </div>
      <section className={css.scope} aria-label="模型范围">
        <div className={css.bar}>
          <div>
            <h3>模型范围</h3>
            <p className={css.hint}>
              {selected
                ? `已选 ${selected.length} 个模型。员工只能使用勾选的模型。`
                : '默认启用该提供商内置目录的全部模型。获取目录后，也可以只开放勾选的模型。'}
            </p>
          </div>
          <AdminButton
            icon="refresh"
            disabled={disabled}
            onClick={() => void discover()}
          >
            {testing
              ? '正在测试并获取…'
              : models
                ? '重新获取模型'
                : '获取可用模型'}
          </AdminButton>
        </div>
        {status && (
          <div role="status" className={css.probeResult}>
            {status === 'connected' && (
              <AdminStatus tone="success">连通性测试通过</AdminStatus>
            )}
            <span>
              已读 DSH 内置目录 · {models?.length} 个模型
              {status === 'unverified' ? '，凭据未在线验证' : ''}
            </span>
          </div>
        )}
        {models && (
          <div className={css.picker}>
            <div className={css.bar}>
              <h3>挑选模型</h3>
              {selected && (
                <AdminButton
                  disabled={disabled}
                  variant="quiet"
                  onClick={() => setSelected(null)}
                >
                  恢复全部内置模型
                </AdminButton>
              )}
            </div>
            <div role="group" aria-label="员工可用模型">
              {(expanded ? models : models.slice(0, 4)).map((model) => (
                <label key={model.id} className={css.option}>
                  <input
                    type="checkbox"
                    disabled={disabled}
                    checked={selected?.includes(model.id) ?? false}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setSelected((old) =>
                        checked
                          ? [...(old ?? []), model.id]
                          : (old ?? []).filter((id) => id !== model.id),
                      );
                    }}
                  />
                  <span>{model.name}</span>
                  <code>{model.id}</code>
                </label>
              ))}
            </div>
            {models.length > 4 && (
              <AdminButton
                variant="quiet"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                {expanded ? '收起其余模型' : `展开全部 ${models.length} 个模型`}
              </AdminButton>
            )}
          </div>
        )}
      </section>
      {notice && (
        <p role="alert" className={css.error}>
          {notice}
        </p>
      )}
      <footer className={css.actions}>
        <AdminButton variant="quiet" disabled={busy} onClick={close}>
          取消
        </AdminButton>
        <AdminButton type="submit" variant="primary" disabled={disabled}>
          {busy ? '保存中…' : '保存'}
        </AdminButton>
      </footer>
    </form>
  );
}

function WorkDefault({
  state,
  busy,
  save,
}: {
  state: PlatformModelApiState;
  busy: boolean;
  save(action: Action, revision: number): Promise<void>;
}) {
  const [draft, setDraft] = useState<{
    model: PlatformModelRoute;
    revision: number;
  } | null>(null);
  function choose(model: PlatformModelRoute) {
    setDraft((current) => ({
      model,
      revision: current?.revision ?? state.revision,
    }));
  }
  const saved = state.defaultModel;
  const pending = draft?.model ?? saved;
  const options = state.catalogs.flatMap((group) =>
    group.models.map((model) => ({
      provider: group.provider,
      model: model.id,
      info: model,
    })),
  );
  const selected =
    pending && options.find((option) => routeKey(option) === routeKey(pending));
  const effort = selected?.info.reasoning;
  const currentEffort = pending?.reasoningEffort ?? '';
  const valid =
    !currentEffort || effort?.efforts.some(({ id }) => id === currentEffort);
  const [notice, setNotice] = useState('');
  return (
    <section
      className={css.defaults}
      aria-labelledby="platform-default-model-title"
    >
      <div>
        <h3 id="platform-default-model-title">平台默认工作模型</h3>
        <p className={css.hint}>用于未指定模型的员工工作。</p>
      </div>
      <div className={css.defaultFields}>
        <label className={css.defaultModel}>
          工作模型
          <SelectField
            className={css.select}
            value={selected ? routeKey(selected) : ''}
            disabled={!options.length || busy}
            onChange={(event) => {
              const entry = options.find(
                (row) => routeKey(row) === event.target.value,
              );
              if (entry)
                choose({ provider: entry.provider, model: entry.model });
              setNotice('');
            }}
          >
            <option disabled value="">
              {options.length ? '请选择默认模型' : '暂无可用模型'}
            </option>
            {state.catalogs.map((group) => (
              <optgroup
                key={group.provider}
                label={providerName(group.provider)}
              >
                {group.models.map((model) => (
                  <option
                    key={model.id}
                    value={routeKey({
                      provider: group.provider,
                      model: model.id,
                    })}
                  >{`${model.name} · ${group.provider === 'openai-codex' ? 'Codex' : providerName(group.provider)}`}</option>
                ))}
              </optgroup>
            ))}
          </SelectField>
        </label>
        {selected && effort?.efforts.length ? (
          <label>
            默认推理强度
            <SelectField
              className={css.select}
              value={valid ? currentEffort : ''}
              disabled={busy}
              onChange={(event) =>
                choose({
                  provider: selected.provider,
                  model: selected.model,
                  reasoningEffort: event.target.value || undefined,
                })
              }
            >
              <option value="">跟随模型默认</option>
              {effort.efforts.map(({ id, name }) => (
                <option value={id} key={id}>
                  {effortLabels[id] ?? name}
                </option>
              ))}
            </SelectField>
          </label>
        ) : (
          <div className={css.modelEffort}>
            <span>默认推理强度</span>
            <output>{selected ? '跟随模型默认' : '—'}</output>
          </div>
        )}
        <AdminButton
          disabled={
            busy ||
            !pending ||
            !selected ||
            !valid ||
            sameDefault(pending, saved)
          }
          onClick={() => {
            if (!pending) return;
            setNotice('');
            void save(
              { action: 'default', selection: pending },
              draft?.revision ?? state.revision,
            ).then(
              () => setDraft(null),
              (error) => setNotice(errorText(error)),
            );
          }}
        >
          保存默认
        </AdminButton>
      </div>
      {notice && (
        <p className={css.error} role="alert">
          {notice}
        </p>
      )}
    </section>
  );
}

export function PlatformModelApiPanel(
  codex: ComponentProps<typeof CodexSubscriptionsPanel>,
) {
  const [state, setState] = useState<PlatformModelApiState | null>(null);
  const [editor, setEditor] = useState<{
    record: Provider | null;
    revision: number;
  } | null>(null);
  const [remove, setRemove] = useState<{
    record: Provider;
    revision: number;
  } | null>(null);
  const [authOpen, setAuthOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [loadError, setLoadError] = useState('');
  const request = useRef<AbortController | null>(null);
  const authButton = useRef<HTMLSpanElement>(null);
  const account = codex.accounts.find(
    ({ enabled, provider }) => enabled && provider.status === 'connected',
  );
  const codexSlot = account?.slot;

  const load = useCallback(async () => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoadError('');
    try {
      const value = await read<PlatformModelApiState>(
        await fetch(url, { cache: 'no-store', signal: controller.signal }),
      );
      if (!controller.signal.aborted) setState(value);
    } catch (error) {
      if (!controller.signal.aborted) setLoadError(errorText(error));
    }
  }, []);
  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load, codexSlot]);

  async function save(action: Action, revision: number) {
    if (busy) return;
    setBusy(true);
    setNotice('');
    try {
      await read(
        await fetch(url, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...action, revision }),
        }),
      );
      setEditor(null);
      setRemove(null);
      setNotice(
        action.action === 'save'
          ? '提供商已保存。'
          : action.action === 'delete'
            ? '提供商已删除。'
            : '平台默认配置已保存。',
      );
      await load();
    } finally {
      setBusy(false);
    }
  }
  function manageAuthorization() {
    setAuthOpen(true);
    authButton.current?.scrollIntoView({ block: 'nearest' });
    authButton.current?.querySelector('button')?.focus({ preventScroll: true });
  }
  const locked = busy || Boolean(editor);
  const hasConnections = Boolean(account || state?.providers.length);
  return (
    <>
      <section className={css.panel} aria-label="模型配置">
        <header className={`${css.bar} ${css.header}`}>
          <h2>模型配置</h2>
          <AdminButton
            icon="plus"
            variant={editor ? 'secondary' : 'primary'}
            disabled={
              !state ||
              locked ||
              Boolean(loadError) ||
              state.providers.length === providerIds.length
            }
            onClick={() => {
              setNotice('');
              if (state) setEditor({ record: null, revision: state.revision });
            }}
          >
            添加提供商
          </AdminButton>
        </header>
        {hasConnections && (
          <div className={css.columns} aria-hidden="true">
            <span>已配置的提供商</span>
            <span>模型范围</span>
            <span>操作</span>
          </div>
        )}
        {account && (
          <div className={css.row}>
            <div className={css.identity}>
              <div>
                <strong>OpenAI Codex</strong>
                <AdminStatus tone="success">已授权</AdminStatus>
              </div>
              <code>openai-codex</code>
            </div>
            <span className={css.range}>Codex 订阅模型</span>
            <div className={css.rowActions}>
              <AdminButton variant="quiet" onClick={manageAuthorization}>
                管理授权
              </AdminButton>
            </div>
          </div>
        )}
        {state?.providers.map((row) => (
          <div key={row.id} className={css.row}>
            <div className={css.identity}>
              <div>
                <strong>{providerName(row.id)}</strong>
                <AdminStatus tone={row.enabled ? 'success' : 'muted'}>
                  {row.enabled ? '已启用' : '不可用'}
                </AdminStatus>
              </div>
              <code>
                {row.id} · {row.mask}
              </code>
            </div>
            <span className={css.range}>
              {row.modelIds
                ? `已选 ${row.modelIds.length} 个模型`
                : '启用全部内置模型'}
            </span>
            <div className={css.rowActions}>
              <AdminButton
                variant="quiet"
                aria-label={`编辑 ${providerName(row.id)}`}
                disabled={locked || Boolean(loadError)}
                onClick={() => {
                  setNotice('');
                  if (state)
                    setEditor({ record: row, revision: state.revision });
                }}
              >
                编辑
              </AdminButton>
              <AdminButton
                className={css.remove}
                variant="quiet"
                aria-label={`删除 ${providerName(row.id)}`}
                disabled={locked || Boolean(loadError)}
                onClick={() => {
                  setNotice('');
                  if (state)
                    setRemove({ record: row, revision: state.revision });
                }}
              >
                删除
              </AdminButton>
            </div>
          </div>
        ))}
        {state && !hasConnections && (
          <p className={css.empty}>
            暂无可用提供商。添加 API 密钥或启用已授权的 Codex
            订阅后，员工即可选择模型。
          </p>
        )}
        {!state && !loadError && (
          <p role="status" className={css.empty}>
            正在读取模型配置…
          </p>
        )}
        {loadError && (
          <div className={css.empty}>
            <p role="alert" className={css.error}>
              {loadError}
            </p>
            <AdminButton onClick={() => void load()}>刷新配置</AdminButton>
          </div>
        )}
        {editor && state && (
          <ProviderEditor
            record={editor.record}
            existing={state.providers}
            busy={busy}
            close={() => setEditor(null)}
            save={(action) => save(action, editor.revision)}
          />
        )}
        {state && (
          <WorkDefault
            state={state}
            busy={busy || Boolean(loadError)}
            save={save}
          />
        )}
        {notice && (
          <p role="status" className={css.notice}>
            {notice}
          </p>
        )}
      </section>
      <section className={css.panel} aria-label="Codex 订阅授权">
        <header className={`${css.bar} ${css.header}`}>
          <div>
            <h2>Codex 订阅授权</h2>
            <p className={css.hint}>
              {account
                ? `当前启用：${account.slot} 号 · ${account.label}`
                : '暂无已启用的授权账号'}
            </p>
          </div>
          <span ref={authButton}>
            <AdminButton
              variant="quiet"
              icon="chevron"
              aria-expanded={authOpen}
              onClick={() => setAuthOpen(!authOpen)}
            >
              {authOpen ? '收起账号' : '查看账号'}
            </AdminButton>
          </span>
        </header>
        {authOpen && (
          <div className={css.accounts}>
            <CodexSubscriptionsPanel {...codex} />
          </div>
        )}
      </section>
      {remove && (
        <AdminDialog
          title="删除提供商"
          busy={busy}
          onClose={() => {
            setRemove(null);
            setNotice('');
          }}
        >
          <p>
            删除 {providerName(remove.record.id)} 后，该提供商的 API
            密钥将被移除，员工将无法再选择它的模型。
            {state?.defaultModel?.provider === remove.record.id &&
              '平台默认工作模型也会清空。'}
          </p>
          {notice && (
            <p role="alert" className={css.error}>
              {notice}
            </p>
          )}
          <div className={css.actions}>
            <AdminButton
              data-autofocus
              disabled={busy}
              onClick={() => {
                setRemove(null);
                setNotice('');
              }}
            >
              取消
            </AdminButton>
            <AdminButton
              variant="danger"
              disabled={busy}
              onClick={() =>
                void save(
                  { action: 'delete', provider: remove.record.id },
                  remove.revision,
                ).catch((error) => setNotice(errorText(error)))
              }
            >
              确认删除
            </AdminButton>
          </div>
        </AdminDialog>
      )}
    </>
  );
}
