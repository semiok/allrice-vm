'use client';

import { useEffect, useRef, useState, type FormEvent } from 'react';
import {
  ThreadDiagnosticsResult,
  ThreadTrajectory,
  threadDiagnosticsMaxDays,
  threadDiagnosticsPeriodFits,
  type ThreadDiagnosticRow,
  type ThreadDiagnosticsQuery,
} from '@allrice/contracts/thread-diagnostics';
import { AdminButton, AdminStatus } from '../../../components/admin/admin-ui';
import { categories, diagnosticTime, labelDiagnostic, statuses } from './copy';
import { ThreadTrajectoryLanes } from './trajectory';
import styles from './panel.module.css';

const api = '/api/v1/admin/thread-diagnostics';
const timezone = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const dateRange = (days: number) => {
  const now = Date.now();
  return {
    from: timezone.format(now - (days - 1) * 86400000),
    through: timezone.format(now),
  };
};
type Range = Pick<ThreadDiagnosticsQuery, 'from' | 'through'>;
type Filters = Pick<
  ThreadDiagnosticsQuery,
  'category' | 'organizationId' | 'status'
>;
type Cursor = ThreadDiagnosticsResult['next'];
type Organizations = {
  organizations: { id: string; name: string }[];
  nextCursor: string | null;
};
type Selected = {
  row: ThreadDiagnosticRow;
  report?: ThreadTrajectory;
  error?: boolean;
};

class DiagnosticRequestError extends Error {
  constructor(readonly status: number) {
    super('Diagnostic request failed');
  }
}
async function readJson(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(path, { cache: 'no-store', signal });
  if (!response.ok) throw new DiagnosticRequestError(response.status);
  return response.json();
}

export function ThreadDiagnosticsPanel() {
  const [range, setRange] = useState(() => dateRange(7));
  const [submitted, setSubmitted] = useState<Range>();
  const [filters, setFilters] = useState<Filters>({});
  const [result, setResult] = useState<ThreadDiagnosticsResult>();
  const [totals, setTotals] = useState<ThreadDiagnosticsResult['totals']>(null);
  const [cursors, setCursors] = useState<Cursor[]>([null]);
  const [selected, setSelected] = useState<Selected>();
  const [organizations, setOrganizations] = useState<Organizations>();
  const [pending, setPending] = useState(false);
  const [periodError, setPeriodError] = useState<'order' | 'span'>();
  const [error, setError] = useState<'load' | 'denied'>();
  const query = useRef<AbortController>(null);
  const detail = useRef<AbortController>(null);
  const orgRead = useRef<AbortController>(null);
  const headline = useRef<HTMLHeadingElement>(null);
  const btnId = (row: ThreadDiagnosticRow) => 'thread-diagnostic-' + row.id;

  useEffect(
    () => () => {
      query.current?.abort();
      detail.current?.abort();
      orgRead.current?.abort();
    },
    [],
  );

  function deny() {
    setError('denied');
    setResult(undefined);
    setTotals(null);
    setSubmitted(undefined);
    setSelected(undefined);
    setOrganizations(undefined);
    query.current?.abort();
    detail.current?.abort();
    orgRead.current?.abort();
    setPending(false);
  }

  async function loadOrganizations(after?: string) {
    orgRead.current?.abort();
    const controller = new AbortController();
    orgRead.current = controller;
    try {
      const page = (await readJson(
        '/api/v1/admin/organizations' +
          (after ? `?${new URLSearchParams({ after })}` : ''),
        controller.signal,
      )) as Organizations;
      if (!controller.signal.aborted)
        setOrganizations((current) => ({
          organizations: [
            ...(after ? (current?.organizations ?? []) : []),
            ...page.organizations,
          ],
          nextCursor: page.nextCursor,
        }));
    } catch (reason) {
      if (
        !controller.signal.aborted &&
        reason instanceof DiagnosticRequestError &&
        [401, 403].includes(reason.status)
      )
        deny();
    }
  }

  async function statistics(
    dates: Range,
    filter: Filters,
    pages: Cursor[],
    includeTotals = false,
  ) {
    query.current?.abort();
    const controller = new AbortController();
    query.current = controller;
    setError(undefined);
    setPending(true);
    const params = new URLSearchParams(dates);
    for (const [name, value] of Object.entries(filter))
      if (value) params.set(name, value);
    if (includeTotals) params.set('summary', '1');
    const cursor = pages.at(-1);
    if (cursor) {
      params.set('after', cursor.at);
      params.set('afterId', cursor.id);
    }
    try {
      const next = ThreadDiagnosticsResult.parse(
        await readJson(api + '?' + params, controller.signal),
      );
      if (controller.signal.aborted) return;
      setResult(next);
      setSubmitted(dates);
      setCursors(pages);
      if (includeTotals) setTotals(next.totals);
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (
        reason instanceof DiagnosticRequestError &&
        [401, 403].includes(reason.status)
      )
        deny();
      else {
        setResult(undefined);
        if (includeTotals) {
          setTotals(null);
          setSubmitted(undefined);
        }
        setError('load');
      }
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!threadDiagnosticsPeriodFits(range.from, range.through)) {
      setPeriodError(range.through < range.from ? 'order' : 'span');
      return;
    }
    setPeriodError(undefined);
    void statistics(range, filters, [null], true);
    if (!organizations) void loadOrganizations();
  }

  function changeFilters(next: Filters) {
    setFilters(next);
    if (submitted) void statistics(submitted, next, [null]);
  }

  async function open(row: ThreadDiagnosticRow) {
    detail.current?.abort();
    const controller = new AbortController();
    detail.current = controller;
    setSelected({ row });
    requestAnimationFrame(() => headline.current?.focus());
    try {
      const value = ThreadTrajectory.parse(
        await readJson(`${api}/${row.id}`, controller.signal),
      );
      if (value.diagnostic.id !== row.id)
        throw Error('Diagnostic identity changed');
      if (!controller.signal.aborted) setSelected({ row, report: value });
    } catch (reason) {
      if (controller.signal.aborted) return;
      if (
        reason instanceof DiagnosticRequestError &&
        [401, 403].includes(reason.status)
      )
        deny();
      else if (
        reason instanceof DiagnosticRequestError &&
        reason.status === 404
      ) {
        setResult(undefined);
        setTotals(null);
        setSelected({ row, error: true });
      } else setSelected({ row, error: true });
    }
  }

  if (selected) {
    const { row, report } = selected;
    return (
      <div className={styles.panel}>
        <AdminButton
          variant="quiet"
          onClick={() => {
            detail.current?.abort();
            setSelected(undefined);
            requestAnimationFrame(() =>
              document.getElementById(btnId(row))?.focus(),
            );
          }}
        >
          返回统计
        </AdminButton>
        <h1 ref={headline} tabIndex={-1}>
          线程轨迹
        </h1>
        <p className={styles.subtitle}>
          <strong>{labelDiagnostic(row.source, row.code)}</strong>
          <span>{row.organizationName ?? '组织未确认'}</span>
          {row.threadId && <span>{row.threadId}</span>}
          <span>{row.code}</span>
        </p>
        {selected.error ? (
          <p role="alert" className={styles.notice}>
            轨迹暂时无法读取。
          </p>
        ) : report ? (
          <ThreadTrajectoryLanes report={report} />
        ) : (
          <p role="status" className={styles.notice}>
            正在读取轨迹…
          </p>
        )}
      </div>
    );
  }

  return (
    <div className={styles.panel}>
      <h1>运行诊断</h1>
      {error === 'denied' ? (
        <p className={styles.notice} role="alert">
          当前账号没有查看运行诊断的权限。
        </p>
      ) : (
        <>
          <form onSubmit={submit} className={styles.filters}>
            <div className={styles.shortcuts}>
              {[1, 7].map((days) => {
                const preset = dateRange(days);
                const active =
                  range.from === preset.from &&
                  range.through === preset.through;
                return (
                  <AdminButton
                    key={days}
                    variant={active ? 'secondary' : 'quiet'}
                    aria-pressed={active}
                    onClick={() => {
                      setRange(preset);
                      setPeriodError(undefined);
                    }}
                  >
                    {days === 1 ? '今天' : '近 7 天'}
                  </AdminButton>
                );
              })}
            </div>
            <label>
              开始日期
              <input
                name="from"
                type="date"
                required
                value={range.from}
                onChange={(event) => {
                  setRange({ ...range, from: event.target.value });
                  setPeriodError(undefined);
                }}
              />
            </label>
            <label>
              结束日期
              <input
                name="through"
                type="date"
                required
                value={range.through}
                onChange={(event) => {
                  setRange({ ...range, through: event.target.value });
                  setPeriodError(undefined);
                }}
              />
            </label>
            <AdminButton type="submit" variant="primary" disabled={pending}>
              统计
            </AdminButton>
          </form>
          {periodError && (
            <p className={styles.notice} role="alert">
              {periodError === 'order'
                ? '结束日期不能早于开始日期。'
                : `日期区间最多 ${threadDiagnosticsMaxDays} 天。`}
            </p>
          )}
          {pending && (
            <p className={styles.notice} role="status">
              正在统计…
            </p>
          )}
          {error === 'load' && (
            <p className={styles.notice} role="alert">
              统计暂时无法完成。请点击「统计」重试。
            </p>
          )}
          {!pending && !submitted && !error && (
            <p className={styles.notice}>选择日期区间后点击「统计」。</p>
          )}
          {submitted && totals && (
            <>
              <p className={styles.period}>
                {submitted.from} 至 {submitted.through} · 北京时间
              </p>
              <dl className={styles.counts}>
                {Object.entries(categories).map(([key, label]) => (
                  <div key={key}>
                    <dt>{label}</dt>
                    <dd>
                      {totals.find((item) => item.category === key)?.count ?? 0}
                    </dd>
                  </div>
                ))}
              </dl>
              <section aria-label="问题线程" aria-busy={pending}>
                <div className={styles.listTools}>
                  <h2>
                    问题线程{' '}
                    {result && !pending && <small>{result.count}</small>}
                  </h2>
                  <label>
                    分类
                    <select
                      value={filters.category ?? ''}
                      onChange={(event) =>
                        changeFilters({
                          ...filters,
                          category: (event.target.value ||
                            undefined) as Filters['category'],
                        })
                      }
                    >
                      <option value="">全部分类</option>
                      {Object.entries(categories).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    组织
                    <select
                      value={filters.organizationId ?? ''}
                      onChange={(event) => {
                        if (event.target.value === 'more') {
                          if (organizations?.nextCursor)
                            void loadOrganizations(organizations.nextCursor);
                        } else
                          changeFilters({
                            ...filters,
                            organizationId: event.target.value || undefined,
                          });
                      }}
                    >
                      <option value="">全部组织</option>
                      {organizations?.organizations.map((org) => (
                        <option key={org.id} value={org.id}>
                          {org.name}
                        </option>
                      ))}
                      {organizations?.nextCursor && (
                        <option value="more">加载更多组织…</option>
                      )}
                    </select>
                  </label>
                  <label>
                    状态
                    <select
                      value={filters.status ?? ''}
                      onChange={(event) =>
                        changeFilters({
                          ...filters,
                          status: (event.target.value ||
                            undefined) as Filters['status'],
                        })
                      }
                    >
                      <option value="">全部状态</option>
                      {Object.entries(statuses).map(([key, label]) => (
                        <option key={key} value={key}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {result &&
                  !pending &&
                  (result.rows.length ? (
                    <div
                      role="table"
                      aria-label="问题线程"
                      className={styles.table}
                    >
                      <div className={styles.thead} role="row">
                        {[
                          '诊断 / 错误码',
                          '分类',
                          '组织',
                          '状态',
                          '发生时间',
                          '操作',
                        ].map((text) => (
                          <span key={text} role="columnheader">
                            {text}
                          </span>
                        ))}
                      </div>
                      {result.rows.map((row) => (
                        <div role="row" key={row.id} className={styles.entry}>
                          <span role="cell">
                            <strong>
                              {labelDiagnostic(row.source, row.code)}
                            </strong>
                            <small>{row.code}</small>
                          </span>
                          <span role="cell">{categories[row.category]}</span>
                          <span role="cell">
                            {row.organizationName ?? '组织未确认'}
                          </span>
                          <span role="cell">
                            <AdminStatus
                              tone={
                                row.status === 'failed'
                                  ? 'danger'
                                  : row.status === 'unknown'
                                    ? 'warning'
                                    : 'muted'
                              }
                            >
                              {statuses[row.status]}
                            </AdminStatus>
                          </span>
                          <time role="cell" dateTime={row.at}>
                            {diagnosticTime.format(new Date(row.at))}
                          </time>
                          <span role="cell">
                            <AdminButton
                              variant="quiet"
                              id={btnId(row)}
                              onClick={() => void open(row)}
                            >
                              查看轨迹
                            </AdminButton>
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className={styles.notice}>
                      这个日期区间和筛选条件下没有问题线程。
                    </p>
                  ))}
                {!pending && result && (result.next || cursors.length > 1) && (
                  <div className={styles.pager}>
                    <AdminButton
                      disabled={cursors.length === 1}
                      onClick={() =>
                        void statistics(
                          submitted,
                          filters,
                          cursors.slice(0, -1),
                        )
                      }
                    >
                      上一页
                    </AdminButton>
                    <span>第 {cursors.length} 页</span>
                    <AdminButton
                      disabled={!result.next}
                      onClick={() =>
                        void statistics(submitted, filters, [
                          ...cursors,
                          result.next,
                        ])
                      }
                    >
                      下一页
                    </AdminButton>
                  </div>
                )}
              </section>
            </>
          )}
        </>
      )}
    </div>
  );
}
