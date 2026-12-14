'use client';

import { StatusNotice } from './workbench-panel-alert';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type FormEvent,
  type SetStateAction,
} from 'react';
import { SelectField } from '../../components/select-field';
import { SearchField } from '../../components/search-field';
import {
  Button,
  IconClockOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  AutomationCatalogSchema,
  AutomationCatalogHistorySchema,
  OnceTaskSchema,
  type AutomationCatalogTask,
  type ChangeRecurringTaskInput,
  type RecurringTask,
} from '@allrice/contracts';
import {
  clearRecurringIntent,
  mergeRecurringTasks,
  parseRecurringIntent,
  recurringContent,
  recurringEditRequest,
  recurringDraft,
  recurringStorageKey,
  resolveRecurringIntent,
  saveRecurringIntent,
  type RecurringTaskDraft,
  type RecurringTaskIntent,
} from './recurring-task-intent';
import {
  clearStopOccurrenceIntent,
  parseStopOccurrenceIntent,
  resolveStopOccurrenceReceipt,
  saveStopOccurrenceIntent,
  stopOccurrenceStorageKey,
  stopOccurrenceURL,
  type StopOccurrenceIntent,
} from './stop-occurrence-intent';
import native from './dsh-upstream/automation/TaskManagerPage.module.css';
import card from './dsh-upstream/automation/ScheduleCreateCard.module.css';
import css from './automation-tasks.module.css';
import { AutomationManualRun } from './automation-manual-run';
import { RecurringWeekdays } from './recurring-weekdays';
import {
  requestNotSent,
  timeZoneLabel,
  timeZoneOptions,
} from '../../lib/chatflow/automation-copy';
import { shortDateTime } from '../../lib/chatflow/short-date-time';
import {
  responseError,
  userFacingMessage,
} from '../../lib/chatflow/user-facing-error';

const resultUnknown = '结果待确认。';
const unreadable = '暂时读不到这个任务，请稍后刷新再试。';
const changeUnknown =
  '操作结果待确认，请点「检查操作结果」查看，不会重复提交。';
const operationReadUnavailable = '暂时查不到操作结果，连接恢复后会再查。';
const detailStale = '任务详情暂时没有刷新，请稍后点「刷新状态」。';
const time = (value: string, timeZone?: string) =>
  shortDateTime(value, { timeZone });
/** The zone a task's own times are read in; interval tasks have none. */
function taskZone(entry: AutomationCatalogTask) {
  const d = entry.definition;
  if (d.kind === 'once') return d.task.timezone;
  if (d.kind === 'legacy') return d.schedule.timezone;
  return d.task.rule.kind === 'every' ? undefined : d.task.rule.timezone;
}

type Identity = {
  workspaceId: string;
  scope: string;
  headers: Record<string, string>;
};
export function automationStatus(entry: AutomationCatalogTask) {
  const d = entry.definition;
  const status = d.kind === 'legacy' ? d.status : d.task.status;
  const labels: Record<string, string> = {
    preparing: '准备中',
    enabled: '已启用',
    paused: '已暂停',
    deleting: '删除中',
    deleted: '已删除',
    pending: '待执行',
    queued: '排队中',
    running: '执行中',
    awaiting_input: '待你回复',
    succeeded: '已完成',
    failed: '未完成',
    canceled: '已取消',
    not_executed: '未执行',
  };
  return labels[status] ?? status;
}
function active(entry: AutomationCatalogTask) {
  const d = entry.definition;
  const status = d.kind === 'legacy' ? d.status : d.task.status;
  return [
    'preparing',
    'enabled',
    'pending',
    'queued',
    'running',
    'awaiting_input',
  ].includes(status);
}
export function automationFrequency(entry: AutomationCatalogTask) {
  const d = entry.definition;
  if (d.kind === 'once')
    return `一次性 · ${time(d.task.runAt, d.task.timezone)} · ${timeZoneLabel(d.task.timezone)}`;
  const rule = d.kind === 'recurring' ? d.task.rule : null;
  if (rule?.kind === 'every')
    return rule.seconds % 3600 === 0
      ? `每 ${rule.seconds / 3600} 小时`
      : rule.seconds % 60 === 0
        ? `每 ${rule.seconds / 60} 分钟`
        : `每 ${rule.seconds} 秒`;
  if (rule?.kind === 'daily')
    return `每天 ${rule.time.endsWith(':00') ? rule.time.slice(0, 5) : rule.time} · ${timeZoneLabel(rule.timezone)}`;
  if (rule?.kind === 'weekly')
    return `每周${rule.weekdays.map((day) => '一二三四五六日'[day - 1]).join('、')} ${rule.time.endsWith(':00') ? rule.time.slice(0, 5) : rule.time} · ${timeZoneLabel(rule.timezone)}`;
  if (rule?.kind === 'monthly')
    return `每月 ${rule.monthDay} 日 ${rule.time.endsWith(':00') ? rule.time.slice(0, 5) : rule.time} · ${timeZoneLabel(rule.timezone)}`;
  if (d.kind === 'legacy') {
    const s = d.schedule;
    if (s.frequency === 'once')
      return `一次性 · ${time(s.runAt!, s.timezone)} · ${timeZoneLabel(s.timezone)}`;
    return (
      (s.frequency === 'daily'
        ? '每天'
        : s.frequency === 'weekly'
          ? `每周${'日一二三四五六'[s.weekday!]}`
          : `每月 ${s.monthDay} 日`) +
      ` ${s.time} · ${timeZoneLabel(s.timezone)}`
    );
  }
  return '';
}
async function read(response: Response) {
  const body: unknown = await response.json();
  if (!response.ok) throw responseError(response.status, body);
  return body;
}
function scopeDenied(status: number) {
  return status === 401 || status === 403 || status === 404;
}
const catalogDenialEvent = 'allrice:automation-scope-denied';
type ScopeDenial = {
  scope: string;
  workspaceId: string;
  status: number;
  taskId?: string;
  source?: AbortSignal;
};
function denyCatalogScope(detail: ScopeDenial) {
  window.dispatchEvent(new CustomEvent(catalogDenialEvent, { detail }));
}
function watchCatalogDenial(
  scope: string,
  workspaceId: string,
  invalidate: (denial: ScopeDenial) => void,
) {
  const onDenial = (event: Event) => {
    const denial = (event as CustomEvent<ScopeDenial>).detail;
    if (denial?.scope === scope && denial.workspaceId === workspaceId)
      invalidate(denial);
  };
  window.addEventListener(catalogDenialEvent, onDenial);
  return () => window.removeEventListener(catalogDenialEvent, onDenial);
}
function useHeaders(headers: Record<string, string>) {
  const key = JSON.stringify(
    Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
  );
  return useMemo(() => JSON.parse(key) as [string, string][], [key]);
}

type CatalogRead = {
  controller: AbortController;
  readers: number;
  result: Promise<
    | { page: ReturnType<typeof AutomationCatalogSchema.parse>; error?: never }
    | { page?: never; error: Error }
  >;
};
const catalogReads = new Map<string, CatalogRead>();
const broadcastCatalogReads = new WeakMap<Event, typeof catalogReads>();

async function readCatalog(
  scope: string,
  credentials: ReturnType<typeof useHeaders>,
  query: URLSearchParams,
  signal: AbortSignal,
  broadcast?: Event,
) {
  signal.throwIfAborted();
  // A new refresh event can follow a write. Its readers share fresh work.
  let reads = broadcast ? broadcastCatalogReads.get(broadcast) : catalogReads;
  if (!reads) {
    reads = new Map();
    broadcastCatalogReads.set(broadcast!, reads);
  }
  const url = '/api/v1/scheduled-tasks?' + query;
  const key = JSON.stringify([scope, credentials, url]);
  let pending = reads.get(key);
  if (!pending) {
    const controller = new AbortController();
    pending = {
      controller,
      readers: 0,
      result: fetch(url, {
        headers: Object.fromEntries(credentials),
        cache: 'no-store',
        signal: controller.signal,
      }).then(async (response) => {
        if (scopeDenied(response.status)) {
          if (!controller.signal.aborted)
            denyCatalogScope({
              scope,
              workspaceId: query.get('workspaceId')!,
              status: response.status,
            });
          return { error: responseError(response.status, null) };
        }
        return { page: AutomationCatalogSchema.parse(await read(response)) };
      }),
    };
    reads.set(key, pending);
  }
  const entry = pending;
  entry.readers++;
  const leave = () => {
    if (--entry.readers || reads.get(key) !== entry) return;
    reads.delete(key);
    entry.controller.abort();
  };
  signal.addEventListener('abort', leave, { once: true });
  try {
    const result = await entry.result;
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener('abort', leave);
    if (!signal.aborted) leave();
  }
}

/** Flat catalog across employees and conversations. Host SQL owns its scope. */
export function AutomationTaskList(
  props: Identity & {
    sessionId?: string;
    employees: Array<{ id: string; name: string }>;
    selectedId?: string | null;
    onSelect: (task: AutomationCatalogTask) => void;
    onNew: () => void;
  },
) {
  const [query, setQuery] = useState(''),
    [employeeId, setEmployeeId] = useState('');
  const [filter, setFilter] = useState('all');
  const status = props.sessionId
    ? 'active'
    : filter === 'all'
      ? undefined
      : filter;
  const [result, setResult] = useState<{
    generation: string;
    tasks: AutomationCatalogTask[];
    nextCursor: string | null;
  } | null>(null);
  const [loading, setLoading] = useState(false),
    [error, setError] = useState('');
  const credentials = useHeaders(props.headers);
  const request = useRef<AbortController | null>(null);
  const generation = JSON.stringify([
    props.scope,
    props.workspaceId,
    credentials,
    query,
    employeeId,
    props.sessionId,
    status,
  ]);
  const current = useRef(generation);
  current.current = generation;
  const load = useCallback(
    async (cursor?: string, broadcast?: Event) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setError('');
      const qs = new URLSearchParams({
        workspaceId: props.workspaceId,
        ...(props.sessionId ? { sessionId: props.sessionId } : {}),
        ...(query ? { query } : {}),
        ...(employeeId ? { employeeId } : {}),
        ...(status ? { status } : {}),
        ...(cursor ? { cursor } : {}),
      });
      try {
        const { page, error } = await readCatalog(
          props.scope,
          credentials,
          qs,
          controller.signal,
          broadcast,
        );
        if (controller.signal.aborted || current.current !== generation) return;
        if (error) {
          setResult(null);
          throw error;
        }
        setResult((previous) => ({
          generation,
          tasks:
            cursor && previous?.generation === generation
              ? [
                  ...new Map(
                    [...previous.tasks, ...page.tasks].map((t) => [t.id, t]),
                  ).values(),
                ]
              : page.tasks,
          nextCursor: page.nextCursor,
        }));
      } catch (cause) {
        if (!controller.signal.aborted && current.current === generation)
          setError(
            userFacingMessage(
              cause,
              '暂时读不到自动化任务，请稍后点「刷新」再试。',
            ),
          );
      } finally {
        if (!controller.signal.aborted && current.current === generation)
          setLoading(false);
      }
    },
    [
      props.workspaceId,
      props.scope,
      props.sessionId,
      credentials,
      query,
      employeeId,
      status,
      generation,
    ],
  );
  useEffect(() => {
    setResult(null);
    const timer = setTimeout(() => void load(), 180);
    return () => {
      clearTimeout(timer);
      request.current?.abort();
    };
  }, [load]);
  useEffect(
    () =>
      watchCatalogDenial(
        props.scope,
        props.workspaceId,
        ({ status, taskId }) => {
          request.current?.abort();
          request.current = null;
          setLoading(false);
          if (taskId) {
            setResult(
              (previous) =>
                previous && {
                  ...previous,
                  tasks: previous.tasks.filter((task) => task.id !== taskId),
                },
            );
          } else {
            setResult(null);
            setError(
              userFacingMessage(responseError(status, null), unreadable),
            );
          }
        },
      ),
    [props.scope, props.workspaceId],
  );
  useEffect(() => {
    const refresh = (event: Event) => {
      if (
        document.visibilityState === 'visible' &&
        !request.current?.signal.aborted
      )
        void load(undefined, event);
    };
    window.addEventListener('allrice:automation-changed', refresh);
    return () =>
      window.removeEventListener('allrice:automation-changed', refresh);
  }, [load]);
  const shown = result?.generation === generation ? result : null;
  const tasks = shown?.tasks ?? [];
  return (
    <section
      className={`${native.page} ${css.catalog}`}
      aria-label={props.sessionId ? '当前对话的自动化任务' : '自动化任务'}
    >
      <div className={native.listPane}>
        <div className={native.pageScroll}>
          <div className={native.pageContent}>
            <header className={native.pageHeading}>
              <h1>{props.sessionId ? '当前对话的自动化任务' : '自动化任务'}</h1>
              <div className={native.creationActions}>
                <Button variant="outline" size="sm" onClick={() => void load()}>
                  刷新
                </Button>
                {!props.sessionId && (
                  <Button size="sm" onClick={props.onNew}>
                    新的自动化任务
                  </Button>
                )}
              </div>
            </header>
            {!props.sessionId && (
              <p className={css.caption}>
                统一管理各位 AI 员工的任务。到期后由对应员工按任务设置执行。
              </p>
            )}
            {!props.sessionId && (
              <div className={native.filters}>
                <div className={native.filterTabs}>
                  {[
                    ['all', '全部'],
                    ['active', '进行中'],
                    ['inactive', '已暂停 / 已结束'],
                  ].map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      aria-pressed={filter === id}
                      className={`${native.filterTab} ${filter === id ? native.filterTabActive : ''}`}
                      onClick={() => setFilter(id!)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {!props.sessionId && (
                  <SelectField
                    aria-label="筛选员工"
                    className={css.employeeFilter}
                    value={employeeId}
                    onChange={(e) => setEmployeeId(e.target.value)}
                  >
                    <option value="">所有员工</option>
                    {props.employees.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.name}
                      </option>
                    ))}
                  </SelectField>
                )}
              </div>
            )}
            <SearchField
              className={css.search}
              aria-label="搜索自动化任务"
              placeholder="搜索名称、工作内容或员工"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            {error && (
              <p role="alert" className={native.notice}>
                {error}
              </p>
            )}
            {loading && !tasks.length ? (
              <p role="status" className={native.empty}>
                正在加载任务…
              </p>
            ) : null}
            {!loading && !error && !tasks.length ? (
              <div className={`${native.empty} ${css.emptyState}`}>
                <IconClockOutlineRegular size={24} />
                {props.sessionId ? (
                  <>
                    <h2>这个对话没有进行中的自动化任务</h2>
                    <p>已暂停或已结束的任务，可以在「自动化任务」页查看。</p>
                  </>
                ) : !shown?.nextCursor &&
                  !query &&
                  !employeeId &&
                  filter === 'all' ? (
                  <>
                    <h2>还没有自动化任务</h2>
                    <p>在对话里说「每天 9 点提醒我写日报」就能创建。</p>
                  </>
                ) : (
                  <>
                    <h2>
                      {shown?.nextCursor
                        ? '当前已加载任务中没有匹配项'
                        : '没有匹配的自动化任务'}
                    </h2>
                    <p>换个关键词或筛选条件试试。</p>
                  </>
                )}
              </div>
            ) : null}
            <ul className={native.listRows}>
              {tasks.map((task) => (
                <li key={task.id}>
                  <button
                    type="button"
                    className={`${native.row} ${css.row} ${props.selectedId === task.id ? native.selectedRow : ''} ${!active(task) ? native.endedRow : ''}`}
                    onClick={() => props.onSelect(task)}
                  >
                    <IconClockOutlineRegular
                      size={18}
                      className={native.rowGlyph}
                    />
                    <span className={native.rowContent}>
                      <span className={native.rowTitle}>{task.name}</span>
                      <span className={native.rowSummary}>
                        <span className={native.metadata}>
                          {task.employeeName}
                        </span>
                        <span className={native.metadata}>
                          {automationFrequency(task)}
                        </span>
                      </span>
                      <span className={native.rowSummary}>
                        {task.nextRunAt
                          ? '下次运行 ' + time(task.nextRunAt, taskZone(task))
                          : automationStatus(task)}
                        {task.sourceArchived ? ' · 原对话已归档' : ''}
                      </span>
                    </span>
                    <span className={css.status}>{automationStatus(task)}</span>
                    <span aria-hidden>›</span>
                  </button>
                </li>
              ))}
            </ul>
            {shown?.nextCursor && (
              <Button
                variant="outline"
                size="sm"
                disabled={loading}
                onClick={() => void load(shown.nextCursor!)}
              >
                {loading ? '正在加载…' : '加载更多'}
              </Button>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

/** Navigation/editing only; never starts another clock or mounts a native Host. */
export function AutomationTaskDetail(
  props: Identity & {
    taskId: string;
    active: boolean;
    onOpenSession: (id: string) => void;
  },
) {
  const credentials = useHeaders(props.headers);
  const identity = JSON.stringify([
    props.scope,
    props.workspaceId,
    props.taskId,
    credentials,
  ]);
  const headers = useMemo(() => Object.fromEntries(credentials), [credentials]);
  return <AutomationDetailBody key={identity} {...props} headers={headers} />;
}
function projectRecurringReceipt(
  entry: AutomationCatalogTask,
  task: RecurringTask,
): AutomationCatalogTask {
  const deleted = task.status === 'deleting' || task.status === 'deleted';
  return {
    ...entry,
    name: task.name,
    prompt: task.prompt,
    revision: task.revision,
    nextRunAt: task.nextRunAt,
    canStop: entry.canStop && !deleted,
    canRunNow: entry.canRunNow && !deleted,
    definition: { kind: 'recurring', task },
  };
}
function AutomationDetailBody({
  workspaceId,
  scope,
  headers,
  taskId,
  active: visible,
  onOpenSession,
}: Identity & {
  taskId: string;
  active: boolean;
  onOpenSession: (id: string) => void;
}) {
  const [detail, setDetail] = useState<ReturnType<
    typeof AutomationCatalogHistorySchema.parse
  > | null>(null);
  const [draft, setDraft] = useState<RecurringTaskDraft | null>(null);
  const [tab, setTab] = useState('rule'),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(''),
    [notice, setNotice] = useState('');
  const [pending, setPending] = useState<RecurringTaskIntent | null>(null);
  const [restored, setRestored] = useState(false),
    [storageError, setStorageError] = useState('');
  const [confirm, setConfirm] = useState<'delete' | 'cancel' | null>(null);
  const [legacyUnknown, setLegacyUnknown] = useState(false);
  const [stopIntent, setStopIntent] = useState<StopOccurrenceIntent | null>(
    null,
  );
  const [stopConfirm, setStopConfirm] = useState<StopOccurrenceIntent | null>(
    null,
  );
  const [stopReady, setStopReady] = useState(false),
    [stopBusy, setStopBusy] = useState(false),
    [stopError, setStopError] = useState(''),
    [stopNotice, setStopNotice] = useState('');
  const stopRef = useRef<StopOccurrenceIntent | null>(null);
  const stopWriting = useRef(false);
  const mounted = useRef(true),
    controller = useRef<AbortController | null>(null);
  const operationRead = useRef<AbortController | null>(null);
  const operationWrite = useRef<AbortController | null>(null);
  const receiptTask = useRef<RecurringTask | null>(null);
  const pendingRef = useRef(pending);
  pendingRef.current = pending;
  const task = detail?.task,
    definition = task?.definition;
  const nativeTask = definition?.kind === 'recurring' ? definition.task : null;
  const zone = task ? taskZone(task) : undefined;
  // The saved zone stays on offer after picking another one.
  const zones = useMemo(
    () => timeZoneOptions([zone ?? '', draft?.timezone ?? '']),
    [zone, draft?.timezone],
  );
  const storageKey =
    task?.employeeId && task.sessionId
      ? recurringStorageKey(scope + '/' + task.employeeId, task.sessionId)
      : null;
  const url =
    '/api/v1/scheduled-tasks/' +
    encodeURIComponent(taskId) +
    '?workspaceId=' +
    encodeURIComponent(workspaceId);
  const clearScope = useCallback(
    (status: number, source?: AbortSignal) => {
      denyCatalogScope({
        scope,
        workspaceId,
        status,
        source,
        ...(status === 404 && { taskId }),
      });
    },
    [scope, taskId, workspaceId],
  );
  const clearDetail = useCallback(() => {
    operationRead.current?.abort();
    operationWrite.current?.abort();
    pendingRef.current = null;
    receiptTask.current = null;
    setPending(null);
    setRestored(false);
    setDetail(null);
    setDraft(null);
    setConfirm(null);
    setBusy(false);
    setNotice('');
    setError(unreadable);
  }, []);
  useEffect(
    () =>
      watchCatalogDenial(scope, workspaceId, (denial) => {
        if (denial.taskId && denial.taskId !== taskId) return;
        if (controller.current?.signal !== denial.source)
          controller.current?.abort();
        clearDetail();
      }),
    [scope, workspaceId, taskId, clearDetail],
  );
  const load = useCallback(
    async (cursor?: string, replaceDraft = false) => {
      if (!mounted.current) return;
      controller.current?.abort();
      const reading = new AbortController();
      controller.current = reading;
      try {
        const response = await fetch(
          url + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
          { headers, cache: 'no-store', signal: reading.signal },
        );
        if (reading.signal.aborted) return;
        if (scopeDenied(response.status))
          clearScope(response.status, reading.signal);
        const data = AutomationCatalogHistorySchema.parse(await read(response));
        if (reading.signal.aborted) return;
        if (data.task.definition.kind === 'recurring' && receiptTask.current) {
          const task = mergeRecurringTasks(
            [data.task.definition.task],
            [receiptTask.current],
          )[0]!;
          data.task = projectRecurringReceipt(data.task, task);
        }
        setDetail((previous) =>
          cursor && previous
            ? {
                ...data,
                occurrences: [
                  ...new Map(
                    [...previous.occurrences, ...data.occurrences].map((o) => [
                      o.id,
                      o,
                    ]),
                  ).values(),
                ],
              }
            : data,
        );
        if (replaceDraft) {
          setDraft(
            data.task.definition.kind === 'recurring'
              ? recurringDraft(data.task.definition.task)
              : null,
          );
        }
        return data;
      } catch (error) {
        if (!reading.signal.aborted) throw error;
      } finally {
        if (controller.current === reading) controller.current = null;
      }
    },
    [url, headers, clearScope],
  );
  // A confirmed result stays on screen even when the follow-up read fails.
  const refreshAfter = useCallback(
    (note: Dispatch<SetStateAction<string>>, replaceDraft = false) =>
      load(undefined, replaceDraft).then(
        () => {},
        (cause: unknown) => {
          console.error(cause);
          if (mounted.current) note((current) => current + detailStale);
        },
      ),
    [load],
  );
  // headers belongs to the keyed parent and is stable for this mount.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      controller.current?.abort();
      operationRead.current?.abort();
      operationWrite.current?.abort();
    };
  }, []);
  useEffect(() => {
    try {
      const key = stopOccurrenceStorageKey(scope, workspaceId, taskId);
      const raw = sessionStorage.getItem(key);
      const intent = raw ? parseStopOccurrenceIntent(raw, key) : null;
      stopRef.current = intent;
      setStopIntent(intent);
      if (intent)
        setStopNotice(
          '上次停止本轮的结果待确认，请点「检查本轮停止结果」查看，不会再次提交。',
        );
      setStopReady(true);
    } catch (cause) {
      setStopError(userFacingMessage(cause, '暂时读不到上次的停止记录。'));
    }
  }, [scope, workspaceId, taskId]);
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    void load(undefined, true).catch((e) => {
      if (!cancelled) setError(userFacingMessage(e, unreadable));
    });
    return () => {
      cancelled = true;
    };
  }, [visible, load]);
  useEffect(() => {
    if (!task || restored) return;
    if (definition?.kind !== 'recurring') {
      setRestored(true);
      return;
    }
    try {
      if (!storageKey) throw new Error('身份不完整，暂时不能修改。');
      const raw = sessionStorage.getItem(storageKey);
      const intent = raw ? parseRecurringIntent(raw, storageKey) : null;
      if (intent && intent.kind === 'change' && intent.taskId === taskId) {
        setPending(intent);
        setNotice('上次操作尚待确认，只读取结果，不会重复提交。');
      } else if (intent)
        throw new Error('这个对话还有一项操作结果待确认，请先回到原处查看。');
      setRestored(true);
    } catch (e) {
      setStorageError(
        userFacingMessage(e, '保存的操作记录无法读取，请刷新页面。'),
      );
    }
  }, [task, definition, restored, storageKey, taskId]);
  const settle = useCallback(
    async (
      intent: RecurringTaskIntent,
      response: Response,
      signal: AbortSignal,
    ) => {
      if (signal.aborted || !mounted.current || pendingRef.current !== intent)
        return;
      if (scopeDenied(response.status)) {
        clearScope(response.status);
        return;
      }
      const body: unknown = await response.json();
      const result = resolveRecurringIntent(intent, {
        source: 'readback',
        status: response.status,
        body,
      });
      if (signal.aborted || !mounted.current || pendingRef.current !== intent)
        return;
      if (result.state === 'unconfirmed') {
        setNotice(changeUnknown);
        return;
      }
      const latest = result.task;
      if (latest) {
        receiptTask.current = mergeRecurringTasks(
          [latest],
          receiptTask.current ? [receiptTask.current] : [],
        )[0]!;
        setDetail((previous) => {
          if (previous?.task.definition.kind !== 'recurring') return previous;
          const task = mergeRecurringTasks(
            [latest],
            [previous.task.definition.task],
          )[0]!;
          return {
            ...previous,
            task: projectRecurringReceipt(previous.task, task),
          };
        });
      }
      if (result.state === 'pending') {
        setNotice('已保存，等待调度确认。');
        return;
      }
      clearRecurringIntent(sessionStorage, intent);
      setPending(null);
      pendingRef.current = null;
      operationWrite.current?.abort();
      setBusy(false);
      setNotice(
        result.outcome === 'rejected'
          ? (result.errorMessage ?? '任务已变化，请核对最新规则。')
          : '设置已更新。',
      );
      await refreshAfter(setNotice, true);
      window.dispatchEvent(new Event('allrice:automation-changed'));
    },
    [clearScope, refreshAfter],
  );
  const check = useCallback(async () => {
    const intent = pendingRef.current;
    if (
      !mounted.current ||
      !visible ||
      (operationRead.current && !operationRead.current.signal.aborted) ||
      !intent ||
      intent.kind !== 'change' ||
      document.visibilityState !== 'visible'
    )
      return;
    const reading = new AbortController();
    operationRead.current = reading;
    const deadline = setTimeout(() => {
      reading.abort();
      if (mounted.current && pendingRef.current === intent)
        setNotice(operationReadUnavailable);
    }, 5_000);
    try {
      await settle(
        intent,
        await fetch(url + '&operationId=' + intent.body.operationId, {
          headers,
          cache: 'no-store',
          signal: reading.signal,
        }),
        reading.signal,
      );
    } catch {
      if (mounted.current && !reading.signal.aborted)
        setNotice(operationReadUnavailable);
    } finally {
      clearTimeout(deadline);
      if (operationRead.current === reading) operationRead.current = null;
    }
  }, [visible, url, headers, settle]);
  useEffect(() => {
    if (!pending || !visible) return;
    void check();
    const timer = setInterval(() => void check(), 4000);
    return () => {
      clearInterval(timer);
      operationRead.current?.abort();
    };
  }, [check, pending, visible]);
  const change = async (
    action: Exclude<ChangeRecurringTaskInput['action'], 'conversation'>,
  ) => {
    if (
      !nativeTask ||
      !storageKey ||
      !task?.sessionId ||
      busy ||
      pendingRef.current ||
      !restored ||
      storageError
    )
      return;
    setError('');
    let sentIntent: RecurringTaskIntent | undefined;
    const writing = new AbortController();
    try {
      const content =
        action === 'update' ? recurringContent(draft!, nativeTask.rule) : null;
      const body: ChangeRecurringTaskInput =
        action === 'update'
          ? recurringEditRequest(nativeTask, content!, crypto.randomUUID())
          : {
              action,
              operationId: crypto.randomUUID(),
              expectedRevision: nativeTask.revision,
            };
      const intent: RecurringTaskIntent = {
        version: 1,
        kind: 'change',
        storageKey,
        sessionId: task.sessionId,
        taskId,
        body,
      };
      saveRecurringIntent(sessionStorage, intent);
      setPending(intent);
      pendingRef.current = intent;
      setBusy(true);
      setConfirm(null);
      // Exact write acknowledgement is verified by the same receipt checker.
      sentIntent = intent;
      operationWrite.current = writing;
      const response = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: writing.signal,
      });
      const payload: unknown = await response.json();
      if (!mounted.current || pendingRef.current !== intent) return;
      const result = resolveRecurringIntent(intent, {
        source: 'write',
        status: response.status,
        body: payload,
      });
      if (result.state === 'unconfirmed') {
        setNotice(changeUnknown);
        return;
      }
      // Readback includes the exact original operation, including a rejection.
      await check();
    } catch (e) {
      if (
        mounted.current &&
        !writing.signal.aborted &&
        (!sentIntent || pendingRef.current === sentIntent)
      )
        setError(
          userFacingMessage(
            e,
            sentIntent ? '操作结果待确认，请刷新查看。' : requestNotSent,
          ),
        );
    } finally {
      if (operationWrite.current === writing) {
        operationWrite.current = null;
        if (mounted.current) setBusy(false);
      }
    }
  };
  const cancel = async () => {
    if (busy || legacyUnknown) return;
    setBusy(true);
    setConfirm(null);
    setError('');
    try {
      const response = await fetch(url, {
        method: 'PATCH',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      });
      const body = await read(response);
      const actual = OnceTaskSchema.parse((body as { task: unknown }).task);
      if (actual.id !== taskId) throw new Error(resultUnknown);
      setNotice(
        actual.status === 'canceled'
          ? '任务已取消。'
          : '任务已经派发，取消没有撤回本轮执行。',
      );
      await refreshAfter(setNotice);
      window.dispatchEvent(new Event('allrice:automation-changed'));
    } catch (e) {
      setLegacyUnknown(true);
      setError(
        userFacingMessage(e, resultUnknown) + '请刷新查看，不会自动重试。',
      );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const legacyChange = async (action: 'pause' | 'delete') => {
    if (busy || legacyUnknown || !task || definition?.kind !== 'legacy') return;
    setBusy(true);
    setError('');
    setConfirm(null);
    try {
      await read(
        await fetch(url, {
          method: 'PATCH',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            action,
            expectedRevision: definition.revision,
          }),
        }),
      );
      setNotice('设置已更新。');
      await refreshAfter(setNotice, true);
      window.dispatchEvent(new Event('allrice:automation-changed'));
    } catch (e) {
      setLegacyUnknown(true);
      setError(
        userFacingMessage(e, resultUnknown) + '请刷新查看，不会自动重试。',
      );
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  const disabled = busy || !!pending || !restored || !!storageError;
  const settleStop = async (
    intent: StopOccurrenceIntent,
    response: Response,
  ) => {
    const result = resolveStopOccurrenceReceipt(intent, await read(response));
    if (!mounted.current || stopRef.current?.runId !== intent.runId) return;
    if (result.state === 'terminal') {
      clearStopOccurrenceIntent(sessionStorage, intent);
      stopRef.current = null;
      setStopIntent(null);
      setStopNotice(
        result.run.status === 'canceled'
          ? '本轮已取消。未来计划仍按原设置执行。'
          : '本轮已经结束，保留原结果。未来计划仍按原设置执行。',
      );
      await refreshAfter(setStopNotice);
    } else
      setStopNotice(
        result.state === 'stopping'
          ? '已请求停止本轮，等待执行退出。可检查本轮结果；未来计划仍按原设置执行。'
          : '停止结果待确认，可以点「检查本轮停止结果」查看，不会再次提交。',
      );
  };
  const checkStop = async () => {
    const intent = stopRef.current;
    if (!intent || stopWriting.current) return;
    stopWriting.current = true;
    setStopBusy(true);
    setStopError('');
    try {
      await settleStop(
        intent,
        await fetch(stopOccurrenceURL(intent, true), {
          headers,
          cache: 'no-store',
        }),
      );
    } catch (cause) {
      if (mounted.current)
        setStopError(userFacingMessage(cause, '本轮结果待确认，请稍后再查。'));
    } finally {
      stopWriting.current = false;
      if (mounted.current) setStopBusy(false);
    }
  };
  const stopOccurrence = async (intent: StopOccurrenceIntent) => {
    if (!stopReady || stopRef.current || stopWriting.current) return;
    stopWriting.current = true;
    setStopBusy(true);
    setStopConfirm(null);
    setStopError('');
    let saved = false;
    try {
      saveStopOccurrenceIntent(sessionStorage, intent);
      saved = true;
      stopRef.current = intent;
      setStopIntent(intent);
      setStopNotice('正在请求停止本轮；未来计划仍按原设置执行。');
      await settleStop(
        intent,
        await fetch(stopOccurrenceURL(intent), {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            occurrenceId: intent.occurrenceId,
            runId: intent.runId,
            ...(intent.source ? { source: intent.source } : {}),
          }),
        }),
      );
    } catch (cause) {
      if (!saved) setStopReady(false);
      if (mounted.current)
        setStopError(
          saved
            ? userFacingMessage(cause, '停止结果待确认。') +
                '不会自动重试，请点「检查本轮停止结果」查看。'
            : userFacingMessage(cause, requestNotSent),
        );
    } finally {
      stopWriting.current = false;
      if (mounted.current) setStopBusy(false);
    }
  };
  const editable = !!nativeTask?.canManage;
  const changed =
    !!nativeTask &&
    draft !== null &&
    JSON.stringify(draft) !== JSON.stringify(recurringDraft(nativeTask));
  if (!task)
    return (
      <div className={native.empty}>
        <StatusNotice tone={error ? 'danger' : 'neutral'}>
          {error || '正在加载任务…'}
        </StatusNotice>
        <Button
          variant="outline"
          size="sm"
          onClick={() =>
            void load(undefined, true).catch((e) =>
              setError(userFacingMessage(e, unreadable)),
            )
          }
        >
          重试
        </Button>
      </div>
    );
  const refresh = () =>
    void load(undefined, true)
      .then((data) => {
        if (!data) return;
        setLegacyUnknown(false);
        setError('');
      })
      .catch((e) => setError(userFacingMessage(e, unreadable)));
  return (
    <section className={css.detail} aria-label={'自动化任务详情：' + task.name}>
      <div className={native.detailTabsBar}>
        <div
          role="tablist"
          aria-label="任务详情"
          className={`${native.detailTabs} ${css.detailTabs}`}
        >
          {[
            ['rule', '规则'],
            ['history', '任务运行记录'],
          ].map(([id, label]) => (
            <button
              type="button"
              role="tab"
              key={id}
              className={`${native.detailTab} ${css.detailTab}`}
              aria-selected={tab === id}
              onClick={() => setTab(id!)}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className={css.detailScroll}>
        <header>
          <div className={css.detailTitle}>
            <h2>{task.name}</h2>
            <span className={css.status}>{automationStatus(task)}</span>
          </div>
          <p className={css.caption}>
            {task.employeeName}
            {task.nextRunAt
              ? ` · 下次运行 ${time(task.nextRunAt, zone)}${zone ? `（${timeZoneLabel(zone)}）` : ''}`
              : ''}
          </p>
        </header>
        {task.sourceArchived && (
          <p className={native.notice}>
            原对话已归档。仍可查看或停止任务；要恢复执行，请先恢复原对话。
          </p>
        )}
        {error && (
          <p role="alert" className={css.error}>
            {error}
          </p>
        )}
        {storageError && (
          <p role="alert" className={css.error}>
            {storageError}
          </p>
        )}
        {notice && (
          <p role="status" className={native.notice}>
            {notice}
          </p>
        )}
        {stopError && (
          <p role="alert" className={css.error}>
            {stopError}
          </p>
        )}
        {stopNotice && (
          <p role="status" className={native.notice}>
            {stopNotice}
          </p>
        )}
        {stopIntent && (
          <Button
            variant="outline"
            size="sm"
            disabled={stopBusy}
            onClick={() => void checkStop()}
          >
            检查本轮停止结果
          </Button>
        )}
        {pending && (
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => void check()}
          >
            检查操作结果
          </Button>
        )}
        {tab === 'rule' ? (
          <>
            {nativeTask && draft ? (
              <form
                id={'automation-edit-' + taskId}
                onSubmit={(e: FormEvent) => {
                  e.preventDefault();
                  void change('update');
                }}
                className={css.form}
              >
                <label>
                  任务名称
                  <input
                    aria-label="任务名称"
                    maxLength={160}
                    disabled={!editable || disabled}
                    value={draft.name}
                    onChange={(e) =>
                      setDraft({ ...draft, name: e.target.value })
                    }
                  />
                </label>
                <label>
                  工作内容
                  <textarea
                    aria-label="工作内容"
                    className={native.instruction}
                    rows={5}
                    maxLength={40000}
                    disabled={!editable || disabled}
                    value={draft.prompt}
                    onChange={(e) =>
                      setDraft({ ...draft, prompt: e.target.value })
                    }
                  />
                </label>
                <label>
                  在哪个对话里执行
                  <SelectField
                    aria-label="在哪个对话里执行"
                    value={draft.conversationMode ?? 'reuse'}
                    disabled={!editable || disabled}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        conversationMode:
                          e.target.value === 'new_each_run'
                            ? 'new_each_run'
                            : 'reuse',
                      })
                    }
                  >
                    <option value="reuse">沿用原对话</option>
                    <option value="new_each_run">每次新建对话</option>
                  </SelectField>
                </label>
                <p className={css.caption}>
                  只影响还没排队的执行，已经排队的这一轮不变。原对话仍用于管理这个任务和检查权限。
                </p>
                <h3>运行时间</h3>
                <div className={css.rules}>
                  <label>
                    重复
                    <SelectField
                      aria-label="重复"
                      disabled={!editable || disabled}
                      value={draft.kind}
                      onChange={(e) =>
                        setDraft({
                          ...draft,
                          kind: e.target.value as RecurringTaskDraft['kind'],
                        })
                      }
                    >
                      <option
                        value="every"
                        disabled={nativeTask.rule.kind === 'monthly'}
                      >
                        每 N 分钟
                      </option>
                      <option
                        value="daily"
                        disabled={nativeTask.rule.kind === 'monthly'}
                      >
                        每天
                      </option>
                      <option
                        value="weekly"
                        disabled={nativeTask.rule.kind === 'monthly'}
                      >
                        每周
                      </option>
                      <option
                        value="monthly"
                        disabled={nativeTask.rule.kind !== 'monthly'}
                      >
                        每月
                      </option>
                    </SelectField>
                  </label>
                  {draft.kind === 'every' ? (
                    <label>
                      重复间隔
                      <span>
                        <input
                          aria-label="重复间隔（分钟）"
                          type="number"
                          min="1"
                          step="any"
                          disabled={!editable || disabled}
                          value={draft.minutes}
                          onChange={(e) =>
                            setDraft({ ...draft, minutes: e.target.value })
                          }
                        />{' '}
                        分钟
                      </span>
                    </label>
                  ) : (
                    <>
                      <label>
                        执行时间
                        <input
                          aria-label="执行时间"
                          type="time"
                          disabled={!editable || disabled}
                          value={draft.time}
                          onChange={(e) =>
                            setDraft({ ...draft, time: e.target.value })
                          }
                        />
                      </label>
                      <label>
                        时区
                        <SelectField
                          aria-label="时区"
                          disabled={!editable || disabled}
                          value={draft.timezone}
                          onChange={(e) =>
                            setDraft({ ...draft, timezone: e.target.value })
                          }
                        >
                          <optgroup label="常用时区">
                            {zones.common.map((name) => (
                              <option key={name} value={name}>
                                {timeZoneLabel(name)}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="其他时区">
                            {zones.others.map((name) => (
                              <option key={name} value={name}>
                                {name}
                              </option>
                            ))}
                          </optgroup>
                        </SelectField>
                      </label>
                    </>
                  )}
                </div>
                {draft.kind === 'weekly' && (
                  <RecurringWeekdays
                    days={draft.weekdays}
                    disabled={!editable || disabled}
                    onChange={(weekdays) => setDraft({ ...draft, weekdays })}
                  />
                )}
                {draft.kind === 'monthly' && (
                  <label>
                    每月日期
                    <input
                      aria-label="每月日期"
                      type="number"
                      min="1"
                      max="31"
                      step="1"
                      disabled={!editable || disabled}
                      value={draft.monthDay}
                      onChange={(e) =>
                        setDraft({ ...draft, monthDay: e.target.value })
                      }
                    />
                  </label>
                )}
                <p className={css.caption}>
                  {draft.kind === 'every'
                    ? '至少 1 分钟。间隔自任务创建或修改规则时起计，不受时区影响。'
                    : draft.kind === 'monthly'
                      ? '不存在的日期按当月最后一天；夏令时缺失时间顺延，重复时间只执行一次；停机后只处理最近一期。'
                      : '按所选时区执行。夏令时跳过不存在的当地时间，重复时间只执行一次；停机后只处理最近一期。'}
                  {nativeTask.rule.kind !== 'every' &&
                  !nativeTask.rule.time.endsWith(':00')
                    ? '原时间含秒，未修改分钟时保留原秒数。'
                    : ''}
                </p>
              </form>
            ) : definition?.kind === 'legacy' ? (
              <div className={css.form}>
                <h3>工作内容</h3>
                <p className={native.readonlyPrompt}>{task.prompt}</p>
                <h3>运行时间</h3>
                <p>{automationFrequency(task)}</p>
                <p>
                  历史任务支持查看、暂停和删除。后续执行请在对话中创建新任务。
                </p>
              </div>
            ) : (
              <div className={css.form}>
                <h3>工作内容</h3>
                <p className={native.readonlyPrompt}>{task.prompt}</p>
                {definition?.kind === 'once' && (
                  <p>
                    在哪个对话里执行：
                    {definition.task.conversationMode === 'new_each_run'
                      ? '每次新建对话'
                      : '沿用原对话'}
                    （创建时确定）
                  </p>
                )}
                <h3>运行时间</h3>
                <p>{automationFrequency(task)}</p>
                <p className={css.caption}>
                  一次性任务可取消；如需调整时间，请在原对话重新安排。
                </p>
              </div>
            )}
            <div className={css.management}>
              {definition &&
                definition.kind !== 'legacy' &&
                task.revision !== undefined && (
                  <AutomationManualRun
                    scope={scope}
                    workspaceId={workspaceId}
                    taskId={taskId}
                    revision={task.revision}
                    available={task.canRunNow === true}
                    headers={headers}
                    onChanged={() => load()}
                  />
                )}
              {nativeTask && (
                <Button
                  variant="outline"
                  size="sm"
                  disabled={
                    disabled ||
                    (nativeTask.status === 'paused'
                      ? !nativeTask.canManage
                      : !task.canStop)
                  }
                  onClick={() =>
                    void change(
                      nativeTask.status === 'paused' ? 'resume' : 'pause',
                    )
                  }
                >
                  {nativeTask.status === 'paused' ? '恢复任务' : '暂停任务'}
                </Button>
              )}
              {definition?.kind === 'legacy' &&
                definition.status === 'enabled' &&
                task.canStop && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy || legacyUnknown}
                    onClick={() => void legacyChange('pause')}
                  >
                    暂停任务
                  </Button>
                )}
              {task.canStop && (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={
                    busy || !!pending || legacyUnknown || !!storageError
                  }
                  onClick={() =>
                    setConfirm(
                      definition?.kind === 'once' ? 'cancel' : 'delete',
                    )
                  }
                >
                  {definition?.kind === 'once' ? '取消任务' : '删除任务'}
                </Button>
              )}
            </div>
            {confirm && (
              <div
                role="alertdialog"
                aria-label="确认停止任务"
                aria-modal="false"
                className={css.confirm}
              >
                <p>
                  {confirm === 'delete'
                    ? '删除后不再触发，已有运行记录保留。'
                    : '取消尚未派发的任务；已派发的本轮工作不会撤回。'}
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setConfirm(null)}
                >
                  返回
                </Button>
                <Button
                  size="sm"
                  onClick={() =>
                    void (confirm === 'cancel'
                      ? cancel()
                      : definition?.kind === 'legacy'
                        ? legacyChange('delete')
                        : change('delete'))
                  }
                >
                  确认{confirm === 'cancel' ? '取消' : '删除'}
                </Button>
              </div>
            )}
          </>
        ) : (
          <div className={native.detailRecords}>
            {!detail.occurrences.length ? (
              <p className={css.caption}>
                暂无运行记录。创建成功不代表已执行。
              </p>
            ) : zone ? (
              <p className={css.caption}>以下时间为{timeZoneLabel(zone)}。</p>
            ) : null}
            {detail.occurrences.map((o) => (
              <article key={o.id} className={native.delivery}>
                <IconClockOutlineRegular
                  size={16}
                  className={native.deliveryGlyph}
                />
                <div className={native.deliveryBody}>
                  <time className={native.deliveryTime}>
                    {o.source?.kind === 'manual' ? '立即执行 · ' : ''}
                    {time(o.scheduledAt, zone)}
                  </time>
                  <p className={css.caption}>
                    {
                      {
                        pending: '待派发',
                        queued: '排队中',
                        running: '执行中',
                        awaiting_input: '待你回复',
                        succeeded: '已完成',
                        failed: '未完成',
                        canceled: '已取消',
                        not_executed: '未执行',
                      }[o.status]
                    }
                  </p>
                  {o.errorMessage && (
                    <p className={css.error}>{o.errorMessage}</p>
                  )}
                  {o.runId &&
                    ['queued', 'running', 'awaiting_input'].includes(
                      o.status,
                    ) && (
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!stopReady || stopBusy || !!stopIntent}
                        onClick={() =>
                          setStopConfirm({
                            version: 1,
                            storageKey: stopOccurrenceStorageKey(
                              scope,
                              workspaceId,
                              taskId,
                            ),
                            workspaceId,
                            taskId,
                            occurrenceId: o.id,
                            runId: o.runId!,
                            ...(o.source ? { source: o.source.kind } : {}),
                          })
                        }
                      >
                        停止本轮
                      </Button>
                    )}
                  {stopConfirm?.occurrenceId === o.id && (
                    <div
                      role="alertdialog"
                      aria-label="确认停止本轮"
                      className={css.confirm}
                    >
                      <p>
                        仅停止 {time(o.scheduledAt, zone)}{' '}
                        这一轮。未来计划仍按原设置执行。
                      </p>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setStopConfirm(null)}
                      >
                        返回
                      </Button>
                      <Button
                        size="sm"
                        disabled={stopBusy || !!stopIntent}
                        onClick={() => void stopOccurrence(stopConfirm)}
                      >
                        确认停止本轮
                      </Button>
                    </div>
                  )}
                  {o.runId && (o.sessionId ?? task.sessionId) && (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        onOpenSession(o.sessionId ?? task.sessionId!)
                      }
                    >
                      查看本轮结果 ↗
                    </Button>
                  )}
                </div>
              </article>
            ))}
            {detail.nextCursor && (
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void load(detail.nextCursor!).catch((e) =>
                    setError(userFacingMessage(e, unreadable)),
                  )
                }
              >
                更多运行记录
              </Button>
            )}
          </div>
        )}
      </div>
      <footer className={native.saveFooter}>
        <Button variant="ghost" size="sm" disabled={busy} onClick={refresh}>
          刷新状态
        </Button>
        {tab === 'rule' && editable && changed && (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => setDraft(recurringDraft(nativeTask!))}
            >
              放弃修改
            </Button>
            <Button
              size="sm"
              type="submit"
              form={'automation-edit-' + taskId}
              disabled={disabled}
            >
              保存修改
            </Button>
          </>
        )}
      </footer>
    </section>
  );
}

/** The caller supplies a task obtained from the authenticated task catalog. */
export function AutomationTaskCard({
  task,
  onOpen,
}: {
  task: AutomationCatalogTask;
  onOpen: () => void;
}) {
  return (
    <div className={card.card} data-tool="schedule_create">
      <button
        type="button"
        className={card.cardOpen}
        aria-label={'打开自动化任务：' + task.name}
        onClick={onOpen}
      />
      <div className={card.row}>
        <span className={card.leading}>
          <IconClockOutlineRegular size={18} />
        </span>
        <span className={card.body}>
          <span className={card.title}>{task.name}</span>
          <span className={card.frequency}>
            {automationFrequency(task)} · {automationStatus(task)}
          </span>
        </span>
        <Button
          variant="outline"
          size="sm"
          className={card.openButton}
          onClick={onOpen}
        >
          打开
        </Button>
      </div>
      {task.definition.kind === 'once' && (
        <div className={css.createdOnceReceipt}>
          <p>
            执行时间：
            <time dateTime={task.definition.task.runAt}>
              {new Intl.DateTimeFormat('zh-CN', {
                timeZone: task.definition.task.timezone,
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit',
                hour12: false,
              }).format(new Date(task.definition.task.runAt))}
            </time>
            {' · '}
            {task.definition.task.timezone}
          </p>
          <p>任务内容：{task.prompt}</p>
        </div>
      )}
    </div>
  );
}

/** One authorized catalog read supplies all row markers and the current-session
 * entry. It neither starts a clock nor opens or activates any conversation. */
export function useSessionAutomations(
  input: Identity & { enabled: boolean; refreshKey: string },
) {
  const credentials = useHeaders(input.headers);
  const [snapshot, setSnapshot] = useState<{
    key: string;
    tasks: AutomationCatalogTask[];
  } | null>(null);
  const key = JSON.stringify([input.scope, input.workspaceId, credentials]);
  useEffect(() => {
    if (!input.enabled || !input.workspaceId) {
      setSnapshot(null);
      return;
    }
    let request: AbortController | undefined;
    const load = (event?: Event) => {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void (async () => {
        let cursor: string | null = null;
        const tasks: AutomationCatalogTask[] = [],
          seen = new Set<string>();
        do {
          const qs = new URLSearchParams({
            workspaceId: input.workspaceId,
            status: 'active',
            ...(cursor ? { cursor } : {}),
          });
          const { page, error } = await readCatalog(
            input.scope,
            credentials,
            qs,
            controller.signal,
            event,
          );
          if (error) throw error;
          tasks.push(...page.tasks);
          cursor = page.nextCursor;
          if (cursor && seen.has(cursor))
            throw Error('INVALID_AUTOMATION_CURSOR');
          if (cursor) seen.add(cursor);
        } while (cursor && !controller.signal.aborted);
        if (!controller.signal.aborted) setSnapshot({ key, tasks });
      })().catch(() => {
        if (!controller.signal.aborted) setSnapshot(null);
      });
    };
    const timer = setTimeout(load, 180);
    const stopDenied = watchCatalogDenial(
      input.scope,
      input.workspaceId,
      ({ taskId }) => {
        clearTimeout(timer);
        request?.abort();
        setSnapshot((previous) =>
          taskId && previous
            ? {
                ...previous,
                tasks: previous.tasks.filter((task) => task.id !== taskId),
              }
            : null,
        );
      },
    );
    const refresh = (event: Event) => {
      if (document.visibilityState !== 'visible') return;
      clearTimeout(timer);
      load(event);
    };
    window.addEventListener('allrice:automation-changed', refresh);
    window.addEventListener('focus', refresh);
    return () => {
      request?.abort();
      clearTimeout(timer);
      stopDenied();
      window.removeEventListener('allrice:automation-changed', refresh);
      window.removeEventListener('focus', refresh);
    };
  }, [
    key,
    input.enabled,
    input.workspaceId,
    input.scope,
    credentials,
    input.refreshKey,
  ]);
  return input.enabled && snapshot?.key === key ? snapshot.tasks : [];
}
