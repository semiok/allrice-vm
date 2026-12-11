'use client';
import { SelectField } from '../../components/select-field';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import { AutomationSchema, type Automation } from '@allrice/contracts';
import { DshDialog } from '../chatflow/dsh-upstream/Dialog';
import { bridgeDeviceName } from '../chatflow/bridge-view';
import {
  publishSettingsLoginLoss,
  settingsAccessLost,
  settingsLoginHeaders,
  useSettingsLoginScope,
  type ScopedSettingsLogin,
} from '../chatflow/use-personal-preferences';
import styles from './folder-rules.module.css';
type Options = {
  workspaceId: string;
  editable: boolean;
  employees: { id: string; name: string }[];
  devices: {
    id: string;
    name: string;
    ready: boolean;
    grants: { id: string; label: string; version: number }[];
  }[];
};
type History = {
  observation: {
    status: string;
    errorCode: string | null;
    observedAt: string;
  } | null;
  events: {
    id: string;
    path: string;
    state: string;
    errorMessage: string | null;
    observedAt: string;
    sessionId: string | null;
    runId: string | null;
    runStatus: string | null;
  }[];
};
const runLabel: Record<string, string> = {
  queued: '待处理',
  running: '处理中',
  waiting_approval: '等待确认',
  succeeded: '已完成',
  failed: '未完成',
  canceled: '已停止',
  unknown: '结果待核实',
};
class FolderRulesRequestError extends Error {
  constructor(readonly status: number) {
    super(
      status === 403
        ? '请确认员工、文件夹授权和电脑自动工作仍可用。'
        : status === 401
          ? '请先登录。'
          : '暂时无法保存或读取，请刷新后重试。',
    );
  }
}

async function request<T>(url: string, init: RequestInit): Promise<T> {
  const r = await fetch(url, {
    ...init,
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
  if (!r.ok) throw new FolderRulesRequestError(r.status);
  return r.status === 204 ? (undefined as T) : r.json();
}

export function FolderRules({ workspaceId }: { workspaceId?: string }) {
  const { snapshot, retry } = useSettingsLoginScope(workspaceId);
  return (
    <WorkspaceFolderRules
      key={`${workspaceId}/${snapshot?.login?.sessionId}`}
      workspaceId={workspaceId}
      login={snapshot?.login?.signal.aborted ? undefined : snapshot?.login}
      loginError={snapshot?.error}
      retryLogin={retry}
    />
  );
}

function WorkspaceFolderRules({
  workspaceId,
  login,
  loginError,
  retryLogin,
}: {
  workspaceId: string | undefined;
  login: ScopedSettingsLogin | undefined;
  loginError: string | undefined;
  retryLogin: () => void;
}) {
  const [rules, setRules] = useState<Automation[]>([]),
    [options, setOptions] = useState<Options | null>(null),
    [history, setHistory] = useState<{
      login?: ScopedSettingsLogin;
      entries: Record<string, History>;
    }>({ entries: {} }),
    [draft, setDraft] = useState<Automation | null | undefined>(undefined),
    [busy, setBusy] = useState(false),
    [failure, setError] = useState(''),
    [loadedFor, setLoadedFor] = useState<ScopedSettingsLogin>();
  const [name, setName] = useState(''),
    [prompt, setPrompt] = useState(''),
    [employee, setEmployee] = useState(''),
    [device, setDevice] = useState(''),
    [grant, setGrant] = useState(''),
    [path, setPath] = useState('.'),
    [extensions, setExtensions] = useState<string[]>(['pdf', 'xlsx', 'csv']),
    [ignore, setIgnore] = useState('成果');
  const error = loginError ?? failure;
  const loaded = !!login && loadedFor === login;
  const query = `workspaceId=${encodeURIComponent(workspaceId ?? '')}`;
  const generation = useRef(0);
  const reading = useRef<AbortController | null>(null);
  const histories = useRef(new Map<string, AbortController>());
  const writing = useRef<AbortController | null>(null);
  const supersedeReads = useCallback(() => {
    generation.current++;
    reading.current?.abort();
    reading.current = null;
    for (const controller of histories.current.values()) controller.abort();
    histories.current.clear();
  }, []);
  const invalidate = useCallback(
    (id?: string) => {
      supersedeReads();
      writing.current?.abort();
      writing.current = null;
      setBusy(false);
      setDraft(undefined);
      setName('');
      setPrompt('');
      setEmployee('');
      setDevice('');
      setGrant('');
      setPath('.');
      setExtensions(['pdf', 'xlsx', 'csv']);
      setIgnore('成果');
      if (id) {
        setRules((old) => old.filter((rule) => rule.id !== id));
        setHistory((old) => {
          const entries = { ...old.entries };
          delete entries[id];
          return { ...old, entries };
        });
      } else {
        setRules([]);
        setOptions(null);
        setHistory({ entries: {} });
        setLoadedFor(undefined);
      }
    },
    [supersedeReads],
  );

  const reload = useCallback(async () => {
    if (
      !workspaceId ||
      !login ||
      login.signal.aborted ||
      reading.current ||
      writing.current
    )
      return;
    supersedeReads();
    const controller = new AbortController();
    const requestedGeneration = generation.current;
    reading.current = controller;
    const signal = AbortSignal.any([controller.signal, login.signal]);
    const active = () =>
      !signal.aborted && generation.current === requestedGeneration;
    setBusy(true);
    setError('');
    try {
      const init = {
        signal,
        headers: settingsLoginHeaders(login, workspaceId),
      };
      const [list, choices] = await Promise.all([
        request<{ automations: unknown[] }>(
          `/api/v1/automations?${query}&triggerType=folder`,
          init,
        ),
        request<Options>(`/api/v1/automations/folder-options?${query}`, init),
      ]);
      if (!active()) return;
      const next = list.automations.map((rule) => AutomationSchema.parse(rule));
      if (
        choices.workspaceId !== workspaceId ||
        next.some(
          (rule) =>
            rule.workspaceId !== workspaceId ||
            rule.organizationId !== login.organizationId ||
            rule.ownerId !== login.viewerId,
        )
      ) {
        invalidate();
        setError('工作区已变化，请重新打开。');
        return;
      }
      const visible = new Set(next.map((rule) => rule.id));
      setHistory((old) => ({
        login,
        entries:
          old.login === login
            ? Object.fromEntries(
                Object.entries(old.entries).filter(([id]) => visible.has(id)),
              )
            : {},
      }));
      setDraft((current) =>
        !choices.editable || (current && !visible.has(current.id))
          ? undefined
          : current,
      );
      setRules(next);
      setOptions(choices);
      setLoadedFor(login);
    } catch (cause) {
      if (!active()) return;
      if (
        cause instanceof FolderRulesRequestError &&
        settingsAccessLost(cause.status)
      ) {
        invalidate();
        if (cause.status === 401) publishSettingsLoginLoss(login);
      }
      setError(cause instanceof Error ? cause.message : '读取失败');
    } finally {
      if (reading.current === controller) {
        reading.current = null;
        if (active()) setBusy(false);
      }
      controller.abort();
    }
  }, [invalidate, login, query, supersedeReads, workspaceId]);

  useEffect(() => {
    void reload();
    return supersedeReads;
  }, [reload, supersedeReads]);
  const latestReload = useRef(reload);
  latestReload.current = reload;
  useEffect(() => {
    return () => {
      writing.current?.abort();
      writing.current = null;
    };
  }, []);

  const selectedDevice = options?.devices.find((d) => d.id === device);
  function edit(rule: Automation | null) {
    setDraft(rule);
    setName(rule?.name ?? '');
    setPrompt(rule?.prompt ?? '');
    setEmployee(rule?.employeeAssignmentId ?? options?.employees[0]?.id ?? '');
    const d = options?.devices.find((d) => d.ready && d.grants.length);
    setDevice(rule?.folder?.deviceId ?? d?.id ?? '');
    setGrant(rule?.folder?.folderGrantId ?? d?.grants[0]?.id ?? '');
    setPath(rule?.folder?.relativePath ?? '.');
    setExtensions(rule?.folder?.extensions ?? ['pdf', 'xlsx', 'csv']);
    setIgnore(rule?.folder?.ignorePaths.join('\n') ?? '成果');
    setError('');
  }

  async function mutate(
    url: string,
    init: RequestInit,
    id?: string,
    closeDraft = false,
  ) {
    if (!login || login.signal.aborted || busy || writing.current) return;
    supersedeReads();
    const controller = new AbortController();
    writing.current = controller;
    // A submitted write may already have committed when the tab is hidden.
    // Keep its acknowledgement within this login's mounted component.
    const { signal } = controller;
    setBusy(true);
    setError('');
    try {
      await request(url, {
        ...init,
        signal,
        headers: settingsLoginHeaders(login, workspaceId),
      });
      if (signal.aborted) return;
      if (closeDraft) setDraft(undefined);
      writing.current = null;
      await latestReload.current();
    } catch (cause) {
      if (signal.aborted) return;
      const creationUnconfirmed =
        closeDraft &&
        !id &&
        (!(cause instanceof FolderRulesRequestError) || cause.status >= 500);
      if (creationUnconfirmed) setDraft(undefined);
      if (
        cause instanceof FolderRulesRequestError &&
        settingsAccessLost(cause.status)
      ) {
        invalidate(cause.status === 404 ? id : undefined);
        if (cause.status === 401) publishSettingsLoginLoss(login);
      }
      setError(
        creationUnconfirmed
          ? '暂时无法确认创建结果。规则可能稍后出现在列表中，请勿重复提交。'
          : cause instanceof Error
            ? cause.message
            : '保存失败',
      );
    } finally {
      if (writing.current === controller) writing.current = null;
      if (!signal.aborted) setBusy(false);
    }
  }

  async function save() {
    if (busy || !workspaceId || !selectedDevice) return;
    const g = selectedDevice.grants.find((g) => g.id === grant);
    if (!g) return;
    const folder = {
      contractVersion: 1,
      deviceId: device,
      folderGrantId: grant,
      folderGrantVersion: g.version,
      relativePath: path.trim() || '.',
      extensions,
      ignorePaths: ignore
        .split('\n')
        .map((v) => v.trim())
        .filter(Boolean),
    };
    await mutate(
      `/api/v1/automations${draft ? `/${draft.id}?${query}` : ''}`,
      {
        method: draft ? 'PATCH' : 'POST',
        body: JSON.stringify(
          draft
            ? {
                name,
                prompt,
                employeeAssignmentId: employee,
                folder,
                expectedRevision: draft.revision,
              }
            : {
                workspaceId,
                name,
                prompt,
                employeeAssignmentId: employee,
                triggerType: 'folder',
                conversationMode: 'new_each_run',
                folder,
              },
        ),
      },
      draft?.id,
      true,
    );
  }
  function change(rule: Automation, enabled: boolean) {
    return mutate(
      `/api/v1/automations/${rule.id}?${query}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          expectedRevision: rule.revision,
          status: enabled ? 'enabled' : 'paused',
        }),
      },
      rule.id,
    );
  }
  function remove(rule: Automation) {
    return mutate(
      `/api/v1/automations/${rule.id}?${query}`,
      {
        method: 'DELETE',
      },
      rule.id,
    );
  }
  async function showHistory(rule: Automation) {
    if (
      !login ||
      login.signal.aborted ||
      reading.current ||
      writing.current ||
      histories.current.has(rule.id)
    )
      return;
    const requestedGeneration = generation.current;
    const controller = new AbortController();
    histories.current.set(rule.id, controller);
    const signal = AbortSignal.any([controller.signal, login.signal]);
    const active = () =>
      !signal.aborted && generation.current === requestedGeneration;
    setError('');
    try {
      const value = await request<History>(
        `/api/v1/automations/${rule.id}/folder-events?${query}`,
        { signal, headers: settingsLoginHeaders(login, workspaceId) },
      );
      if (active())
        setHistory((old) => ({
          login,
          entries: { ...old.entries, [rule.id]: value },
        }));
    } catch (cause) {
      if (!active()) return;
      if (
        cause instanceof FolderRulesRequestError &&
        settingsAccessLost(cause.status)
      ) {
        invalidate(cause.status === 404 ? rule.id : undefined);
        if (cause.status === 401) publishSettingsLoginLoss(login);
      }
      setError(cause instanceof Error ? cause.message : '读取失败');
    } finally {
      if (histories.current.get(rule.id) === controller)
        histories.current.delete(rule.id);
    }
  }
  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <div>
          <h1>文件夹自动处理</h1>
          <p>
            把文件放进指定文件夹，AI 员工会自动处理，并在新的工作中交付成果。
          </p>
        </div>
        <Link href="/chatflow/4.0">返回工作台</Link>
      </header>
      {!workspaceId ? (
        <p>请从工作台设置中的「员工工作方式」打开此页面。</p>
      ) : (
        <>
          <div className={styles.toolbar}>
            <Button
              disabled={busy || !loaded || !options?.editable}
              onClick={() => edit(null)}
            >
              添加文件夹规则
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => (login ? void reload() : retryLogin())}
            >
              刷新
            </Button>
          </div>
          {error ? <p role="alert">{error}</p> : null}
          {!loaded && !error ? <p role="status">正在读取文件夹规则…</p> : null}
          {loaded && !options?.editable ? (
            <p>请先在员工工作方式中开启「我的电脑自动工作」。</p>
          ) : null}
          {loaded && !rules.length ? (
            <div className={styles.empty}>
              <p>还没有文件夹规则。你可以让员工自动读取 PDF、Excel 或 CSV。</p>
              <p>
                需要新版 AllRice 助手
                保持在线，并在「我的电脑」选择允许使用的文件夹。添加规则时，已有文件会作为起点；之后的新文件或新版本才会启动工作。
              </p>
            </div>
          ) : null}
          {loaded &&
            rules.map((rule) => {
              const h =
                  history.login === login
                    ? history.entries[rule.id]
                    : undefined,
                choice = options?.devices.find(
                  (d) => d.id === rule.folder?.deviceId,
                );
              const listening =
                rule.status === 'enabled' &&
                choice?.ready &&
                h?.observation?.status === 'listening';
              return (
                <section
                  className={styles.card}
                  key={rule.id}
                  aria-label={`文件夹规则 ${rule.name}`}
                >
                  <div className={styles.row}>
                    <div>
                      <h2>{rule.name}</h2>
                      <p>
                        {choice?.name ?? '我的电脑'} ·{' '}
                        {choice?.grants.find(
                          (g) => g.id === rule.folder?.folderGrantId,
                        )?.label ?? '已授权文件夹'}
                        {rule.folder?.relativePath !== '.'
                          ? ` / ${rule.folder?.relativePath}`
                          : ''}
                      </p>
                    </div>
                    <Switch
                      label={`启用 ${rule.name}`}
                      checked={rule.status === 'enabled'}
                      disabled={
                        busy ||
                        (!options?.editable && rule.status !== 'enabled')
                      }
                      onChange={(v) => void change(rule, v)}
                    />
                  </div>
                  <p className={styles.muted}>
                    {rule.status === 'paused'
                      ? '已暂停'
                      : listening
                        ? '正在监听'
                        : choice?.ready
                          ? '已启用，等待监听状态'
                          : '等待电脑就绪'}{' '}
                    ·{' '}
                    {rule.folder?.extensions
                      .map((v) => v.toUpperCase())
                      .join(' / ')}
                  </p>
                  <p>{rule.prompt}</p>
                  <div className={styles.toolbar}>
                    <Button
                      variant="outline"
                      disabled={busy || !options?.editable}
                      onClick={() => edit(rule)}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => void showHistory(rule)}
                    >
                      最近处理
                    </Button>
                    <Button
                      variant="outline"
                      disabled={busy}
                      onClick={() => void remove(rule)}
                    >
                      删除规则
                    </Button>
                  </div>
                  {h ? (
                    <div className={styles.history}>
                      {!h.events.length ? (
                        <p>还没有新文件版本。</p>
                      ) : (
                        h.events.map((e) => (
                          <div className={styles.event} key={e.id}>
                            <div>
                              <strong>{e.path}</strong>
                              <small>
                                {new Date(e.observedAt).toLocaleString('zh-CN')}
                              </small>
                            </div>
                            <span>
                              {e.runStatus
                                ? (runLabel[e.runStatus] ?? '状态待核实')
                                : e.state === 'blocked'
                                  ? '未启动'
                                  : e.state === 'received'
                                    ? '等待导入'
                                    : '正在校验原件'}
                            </span>
                            {e.runId && e.sessionId ? (
                              <Link
                                href={
                                  workspaceId
                                    ? `/chatflow/4.0?${new URLSearchParams({ workspaceId })}`
                                    : '/chatflow/4.0'
                                }
                              >
                                查看工作与成果
                              </Link>
                            ) : null}
                            {e.errorMessage ? <p>{e.errorMessage}</p> : null}
                          </div>
                        ))
                      )}
                    </div>
                  ) : null}
                </section>
              );
            })}
          {loaded && draft !== undefined ? (
            <DshDialog
              ariaLabel={draft ? '编辑文件夹规则' : '添加文件夹规则'}
              onClose={() => {
                if (!busy) setDraft(undefined);
              }}
              title={draft ? '编辑文件夹规则' : '添加文件夹规则'}
            >
              <form
                className={styles.form}
                onSubmit={(e) => {
                  e.preventDefault();
                  void save();
                }}
              >
                <label>
                  规则名称
                  <Input
                    aria-label="规则名称"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    maxLength={160}
                    required
                    disabled={busy}
                  />
                </label>
                <label>
                  负责的 AI 员工
                  <SelectField
                    aria-label="负责的 AI 员工"
                    value={employee}
                    onChange={(e) => setEmployee(e.target.value)}
                    disabled={busy}
                    required
                  >
                    {options?.employees.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}
                      </option>
                    ))}
                  </SelectField>
                </label>
                <label>
                  处理电脑
                  <SelectField
                    aria-label="处理电脑"
                    value={device}
                    onChange={(e) => {
                      setDevice(e.target.value);
                      setGrant(
                        options?.devices.find((d) => d.id === e.target.value)
                          ?.grants[0]?.id ?? '',
                      );
                    }}
                    disabled={busy}
                    required
                  >
                    <option value="">请选择在线电脑</option>
                    {options?.devices.map((d) => (
                      <option key={d.id} value={d.id} disabled={!d.ready}>
                        {bridgeDeviceName(d.name)}
                        {d.ready ? '' : ' · 请安装新版 AllRice 助手并保持在线'}
                      </option>
                    ))}
                  </SelectField>
                </label>
                <label>
                  已授权文件夹
                  <SelectField
                    aria-label="已授权文件夹"
                    value={grant}
                    onChange={(e) => setGrant(e.target.value)}
                    disabled={busy}
                    required
                  >
                    {selectedDevice?.grants.map((g) => (
                      <option key={g.id} value={g.id}>
                        {g.label}
                      </option>
                    ))}
                  </SelectField>
                </label>
                <label>
                  监听子文件夹
                  <Input
                    aria-label="监听子文件夹"
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                    placeholder=". 表示整个已授权文件夹"
                    disabled={busy}
                  />
                </label>
                <fieldset>
                  <legend>处理文件类型</legend>
                  {['pdf', 'xlsx', 'csv'].map((ext) => (
                    <label className={styles.check} key={ext}>
                      <input
                        type="checkbox"
                        checked={extensions.includes(ext)}
                        onChange={(e) =>
                          setExtensions((v) =>
                            e.target.checked
                              ? [...v, ext]
                              : v.filter((x) => x !== ext),
                          )
                        }
                        disabled={busy}
                      />
                      {ext.toUpperCase()}
                    </label>
                  ))}
                </fieldset>
                <label>
                  处理要求
                  <textarea
                    aria-label="处理要求"
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    rows={4}
                    required
                    maxLength={40000}
                    placeholder="例如：读取每份报表，汇总关键数据，并生成结果文件。"
                    disabled={busy}
                  />
                </label>
                <label>
                  排除子文件夹（每行一个）
                  <textarea
                    aria-label="排除子文件夹"
                    value={ignore}
                    onChange={(e) => setIgnore(e.target.value)}
                    rows={2}
                    required
                    disabled={busy}
                  />
                </label>
                <p className={styles.muted}>
                  原文件保持不变，处理结果在工作台交付。临时文件、隐藏文件与排除目录不触发任务。电脑断线后，恢复同一授权范围时再继续校验新版本。
                </p>
                {error ? <p role="alert">{error}</p> : null}
                <div className={styles.toolbar}>
                  <Button
                    type="submit"
                    disabled={
                      busy ||
                      !selectedDevice?.ready ||
                      !grant ||
                      !employee ||
                      !extensions.length ||
                      !ignore.trim()
                    }
                  >
                    {busy ? '正在保存…' : '保存规则'}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => setDraft(undefined)}
                  >
                    取消
                  </Button>
                </div>
              </form>
            </DshDialog>
          ) : null}
        </>
      )}
    </main>
  );
}
