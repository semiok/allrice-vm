import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StateDot, TextShimmer } from '@deepseek-ai/dsh-client-ui-primitives';
import type { BrandMediaAiInput, BrandMediaAiRun } from '@allrice/contracts';
import { EmployeePluginUnavailableError } from './employee-plugin-carrier-authority';
import {
  brandMediaSourceDenied,
  type BrandMediaClient,
} from './employee-brand-media-files';
import { EmployeeBrandMediaRequestError } from './employee-brand-media-client';
import { BrandMediaButton as Button } from './employee-brand-media-controls';
import css from './employee-brand-media.module.css';

type ImageInput = Extract<BrandMediaAiInput, { operation: 'image' }>;
export type BrandMediaAiChange = Pick<BrandMediaAiRun, 'input' | 'articleId'>;

export function brandMediaAiArticle(run: BrandMediaAiRun) {
  return (
    run.articleId ??
    ('articleId' in run.input ? run.input.articleId : undefined)
  );
}

function articleReceiptFailure(cause: unknown) {
  if (brandMediaSourceDenied(cause)) return cause;
  // The legacy exact receipt and history routes can map source failure to 500.
  if (cause instanceof EmployeeBrandMediaRequestError && cause.status === 500)
    return new Error('暂时无法核验稿件权限，请重试。');
}

export function brandMediaAiActive(run: BrandMediaAiRun) {
  return (
    run.state === 'queued' ||
    run.state === 'running' ||
    run.state === 'cancelling'
  );
}

function runMessage({ input, state }: BrandMediaAiRun) {
  const name = {
    topics: 'AI 生成选题',
    draft: 'AI 撰稿',
    rewrite: 'AI 改稿',
    image: 'AI 配图',
  }[input.operation];
  return (
    name +
    ' · ' +
    {
      queued: '等待生成',
      running: '生成中…',
      cancelling: '正在取消并确认结算…',
      succeeded: {
        topics: '已加入选题库',
        draft: '稿件已保存',
        rewrite: '新版本已回填',
        image: '已加入配图',
      }[input.operation],
      failed: '生成失败',
      uncertain: '结果待核对',
      cancelled: '已取消',
      conflict: '已有更新，未覆盖当前版本',
    }[state]
  );
}

export function useBrandMediaAiRuns(
  client: BrandMediaClient,
  signal: AbortSignal,
  enabled: boolean,
  unavailable: () => void,
  reload: (records: readonly BrandMediaAiChange[]) => void,
  write: (
    operation: (client: BrandMediaClient) => Promise<BrandMediaAiRun>,
  ) => Promise<BrandMediaAiRun>,
) {
  const [runs, setRuns] = useState<BrandMediaAiRun[]>([]);
  const [readError, setReadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [unknownImages, setUnknownImages] = useState<
    ReadonlyMap<string, ImageInput>
  >(new Map());
  const currentRuns = useRef<BrandMediaAiRun[]>([]);
  const version = useRef(0);
  const reading = useRef<Promise<void> | undefined>(undefined);
  const unconfirmed = useRef(new Map<string, BrandMediaAiInput>());
  const withdrawnArticles = useRef(new Set<string>());
  const applied = useRef(new Set<string>());
  const request = useRef(false);
  const withoutWithdrawnDraft = useCallback((run: BrandMediaAiRun) => {
    const articleId = brandMediaAiArticle(run);
    return run.draft && articleId && withdrawnArticles.current.has(articleId)
      ? { ...run, draft: undefined }
      : run;
  }, []);
  const withdrawArticle = useCallback(
    (id: string) => {
      withdrawnArticles.current.add(id);
      version.current += 1;
      currentRuns.current = currentRuns.current.map(withoutWithdrawnDraft);
      setRuns(currentRuns.current);
    },
    [withoutWithdrawnDraft],
  );
  const forgetAttempt = useCallback((input: BrandMediaAiInput) => {
    if (!unconfirmed.current.delete(input.requestId)) return;
    setActionError('');
    if (input.operation !== 'image') return;
    setUnknownImages((images) => {
      if (images.get(input.articleId)?.requestId !== input.requestId)
        return images;
      const updated = new Map(images);
      updated.delete(input.articleId);
      return updated;
    });
  }, []);
  const reconcile = useCallback(
    (receipts: readonly BrandMediaAiRun[]) => {
      const changed: BrandMediaAiChange[] = [];
      for (const run of receipts) {
        forgetAttempt(run.input);
        if (run.state !== 'succeeded' && run.state !== 'conflict') continue;
        const key = run.id + ':' + run.state;
        if (applied.current.has(key)) continue;
        applied.current.add(key);
        changed.push({ input: run.input, articleId: run.articleId });
      }
      if (changed.length) reload(changed);
    },
    [forgetAttempt, reload],
  );
  const failure = useCallback(
    (cause: unknown) => {
      if (signal.aborted) return;
      if (cause instanceof EmployeePluginUnavailableError) unavailable();
      else
        setReadError(
          cause instanceof Error ? cause.message : '无法读取生成状态。',
        );
    },
    [signal, unavailable],
  );
  const refresh = useCallback(() => {
    if (signal.aborted) return Promise.resolve();
    if (reading.current) return reading.current;
    const before = ++version.current;
    const read = (async () => {
      try {
        const received = await client.aiRuns();
        if (signal.aborted || before !== version.current) return;
        const result = received.map(withoutWithdrawnDraft);
        reconcile(result);
        currentRuns.current = result;
        setRuns(result);
        setReadError('');
      } catch (cause) {
        if (
          cause instanceof EmployeePluginUnavailableError ||
          before === version.current
        )
          failure(cause);
      } finally {
        reading.current = undefined;
      }
    })();
    reading.current = read;
    return read;
  }, [client, failure, reconcile, signal, withoutWithdrawnDraft]);
  const restoreArticle = useCallback(
    (id: string) => {
      if (!withdrawnArticles.current.delete(id)) return;
      version.current += 1;
      void (reading.current ?? Promise.resolve()).then(refresh);
    },
    [refresh],
  );

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const visible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [enabled, refresh]);

  const pending = runs.some(brandMediaAiActive);
  const uncertain = runs.some(({ state }) => state === 'uncertain');
  useEffect(() => {
    if (!enabled || (!pending && !uncertain && !unknownImages.size)) return;
    const timer = window.setInterval(
      () => void refresh(),
      pending ? 1500 : 5000,
    );
    return () => window.clearInterval(timer);
  }, [enabled, pending, uncertain, unknownImages.size, refresh]);

  async function change(
    action: () => Promise<BrandMediaAiRun>,
    input?: BrandMediaAiInput,
  ) {
    if (!enabled || request.current) return false;
    if (
      input?.operation === 'image' &&
      [...unconfirmed.current.values()].some(
        (prior) =>
          prior.operation === 'image' &&
          prior.articleId === input.articleId &&
          prior.requestId !== input.requestId,
      )
    )
      return false;
    request.current = true;
    setActionError('');
    try {
      const run = await action();
      signal.throwIfAborted();
      version.current += 1;
      const result = [
        withoutWithdrawnDraft(run),
        ...currentRuns.current.filter((prior) => prior.id !== run.id),
      ];
      currentRuns.current = result;
      setRuns(result);
      reconcile([run]);
      return true;
    } catch (cause) {
      if (!signal.aborted) {
        if (cause instanceof EmployeePluginUnavailableError) {
          unavailable();
          return false;
        }
        if (input) {
          if (
            cause instanceof EmployeeBrandMediaRequestError &&
            cause.status === 409
          ) {
            forgetAttempt(input);
            reload([{ input }]);
          } else if (!(
            cause instanceof EmployeeBrandMediaRequestError &&
            cause.status < 500
          )) {
            unconfirmed.current.set(input.requestId, input);
            if (input.operation === 'image')
              setUnknownImages((images) =>
                new Map(images).set(input.articleId, input),
              );
          }
        }
        setActionError(
          cause instanceof Error ? cause.message : '无法提交生成请求。',
        );
      }
      // An already running GET may have started before the write. Read once
      // from the server after it has settled.
      void (reading.current ?? Promise.resolve()).then(refresh);
      return false;
    } finally {
      request.current = false;
    }
  }
  return {
    runs,
    error: actionError || readError,
    refresh,
    reconcile,
    withdrawArticle,
    restoreArticle,
    unknownImages,
    start: (input: BrandMediaAiInput) =>
      change(() => write((current) => current.startAi(input)), input),
    cancel: (id: string) =>
      change(() => write((current) => current.cancelAi(id))),
  };
}

export function useBrandMediaArticleReceipts(
  client: BrandMediaClient,
  signal: AbortSignal,
  articleId: string | undefined,
  unavailable: () => void,
  sourceDenied: (cause: unknown) => void,
  reconcile: (receipts: readonly BrandMediaAiRun[]) => void,
  observedImage?: string,
) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(
    () => ({ articleId, attempt, client, signal, observedImage }),
    [articleId, attempt, client, signal, observedImage],
  );
  const [receipt, setReceipt] = useState<{
    request: typeof request;
    runs?: BrandMediaAiRun[];
  }>();
  useEffect(() => {
    const { articleId, client, signal } = request;
    if (!articleId || signal.aborted) return;
    const lifetime = new AbortController();
    const active = AbortSignal.any([signal, lifetime.signal]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read(id: string) {
      try {
        const runs = await client.aiArticleReceipts(id, active);
        if (active.aborted) return;
        reconcile(runs);
        setReceipt({ request, runs });
        if (
          runs.some(
            (run) => brandMediaAiActive(run) || run.state === 'uncertain',
          )
        )
          timer = setTimeout(() => void read(id), 5_000);
      } catch (cause) {
        if (active.aborted) return;
        const failure = articleReceiptFailure(cause);
        if (cause instanceof EmployeePluginUnavailableError) unavailable();
        else if (failure) sourceDenied(failure);
        else setReceipt({ request });
      }
    }
    void read(articleId);
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [reconcile, request, sourceDenied, unavailable]);
  const current = receipt?.request === request ? receipt : undefined;
  return {
    runs: current?.runs,
    failed: Boolean(current && !current.runs),
    retry: () => {
      setReceipt(undefined);
      setAttempt((value) => value + 1);
    },
  };
}

export function BrandMediaAiStatus({
  run,
  cancel,
  retry,
  open,
}: {
  run: BrandMediaAiRun;
  cancel: () => void;
  retry?: () => void;
  open?: () => void;
}) {
  const pending = brandMediaAiActive(run);
  return (
    <div className={css['ai-status']} data-state={run.state}>
      <span role="status" className={css.actions}>
        <StateDot
          state={
            run.state === 'succeeded'
              ? 'done'
              : pending
                ? 'ongoing'
                : run.state === 'failed'
                  ? 'error'
                  : 'idle'
          }
        />
        {pending ? (
          <TextShimmer active>{runMessage(run)}</TextShimmer>
        ) : (
          runMessage(run)
        )}
      </span>
      <span className={css.actions}>
        {pending && run.state !== 'cancelling' && run.canCancel !== false && (
          <Button size="sm" variant="outline" onClick={cancel}>
            取消生成
          </Button>
        )}
        {retry && (run.state === 'failed' || run.state === 'cancelled') && (
          <Button size="sm" variant="outline" onClick={retry}>
            重试
          </Button>
        )}
        {open && (
          <Button size="sm" variant="outline" onClick={open}>
            查看稿件
          </Button>
        )}
      </span>
      {run.draft && run.state === 'conflict' && (
        <details className={css['generated-draft']}>
          <summary>查看保留的 AI 稿</summary>
          <strong>{run.draft.title}</strong>
          <p>{run.draft.text}</p>
        </details>
      )}
    </div>
  );
}

export function BrandMediaAiHistory({
  articleId,
  client,
  unavailable,
  sourceDenied,
}: {
  articleId: string;
  client: BrandMediaClient;
  unavailable: () => void;
  sourceDenied: (cause: unknown) => void;
}) {
  const [history, setHistory] = useState<BrandMediaAiRun[]>();
  const [next, setNext] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  async function load(before?: string) {
    setBusy(true);
    setError(false);
    try {
      const batch = await client.aiConflicts(articleId, before);
      setHistory((existing) =>
        before ? [...(existing ?? []), ...batch] : batch,
      );
      setNext(batch.length === 10 ? batch.at(-1)?.id : undefined);
    } catch (cause) {
      setHistory(undefined);
      setNext(undefined);
      const failure = articleReceiptFailure(cause);
      if (cause instanceof EmployeePluginUnavailableError) unavailable();
      else if (failure) sourceDenied(failure);
      else setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className={css['ai-history']}>
      <Button
        size="sm"
        disabled={busy}
        onClick={() => {
          if (history) setHistory(undefined);
          else void load();
        }}
      >
        {history ? '收起冲突稿件' : '查看历史冲突稿'}
      </Button>
      {error && <p role="alert">无法读取历史冲突稿，请重试。</p>}
      {history?.length === 0 && <p role="status">没有保留的冲突稿件。</p>}
      {history?.map(
        (run) =>
          run.draft && (
            <details className={css['generated-draft']} key={run.id}>
              <summary>{run.draft.title}</summary>
              <p>{run.draft.text}</p>
            </details>
          ),
      )}
      {history && next && (
        <Button size="sm" disabled={busy} onClick={() => void load(next)}>
          查看更早的冲突稿
        </Button>
      )}
    </div>
  );
}
