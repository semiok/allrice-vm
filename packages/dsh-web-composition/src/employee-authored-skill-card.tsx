import type { Context } from '@deepseek-ai/cordis';
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client';
import {
  Button,
  Checkbox,
  IconSkillOutlineRegular,
  Tag,
  TextShimmer,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  employeeSkillAuthorTool,
  EmployeeAuthoredSkillConfirmResultSchema,
  EmployeeAuthoredSkillPreviewSchema,
  EmployeeSkillAuthorResultSchema,
  type EmployeeAuthoredSkillPreview,
} from '@allrice/contracts';
import { StatusNotice, ToolFlowStatus } from '@allrice/ui/workbench';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { EmployeeAccountSelection } from './employee-account-workbench';
import {
  vocationalSkillHeaders,
  vocationalRequestError,
  type VocationalSkillRequestError,
  type VocationalSkillScope,
} from './employee-vocational-skills-http';
import css from './employee-authored-skill-card.module.css';

const previewNotices = {
  denied: { tone: 'danger', text: '当前登录无权查看此技能预览。' },
  expired: { tone: 'neutral', text: '技能预览已过期，请让员工重新提交。' },
  retry: { tone: 'neutral', text: '暂时无法读取技能预览。', action: '重试' },
  unknown: {
    tone: 'danger',
    text: '确认结果暂未返回。请先核对安装状态。',
    action: '核对结果',
  },
} as const;
type PreviewFailure = keyof typeof previewNotices;

export function bindEmployeeAuthoredSkillCard(
  ctx: Context,
  selection: EmployeeAccountSelection,
  options: {
    loginSessionId?: string;
    onWriteSettled: () => void;
    onAccessLost: (
      scope: VocationalSkillScope,
      error: VocationalSkillRequestError,
    ) => void;
  },
) {
  function Card(props: ToolCallViewProps) {
    const active = useSyncExternalStore(
      selection.subscribe,
      selection.getSnapshot,
    );
    const scope = useMemo(
      () =>
        active && {
          ...active.root.target,
          loginSessionId: options.loginSessionId,
        },
      [active],
    );
    if (
      !active ||
      !scope ||
      active.signal.aborted ||
      props.sessionId !== active.root.target.nativeSessionId
    )
      return null;
    if (props.phase !== 'result')
      return (
        <ToolFlowStatus className={css.muted}>
          <TextShimmer active>正在准备技能预览…</TextShimmer>
        </ToolFlowStatus>
      );
    const [content] = props.block.content;
    if (props.block.isError || content?.type !== 'text')
      return (
        <ToolFlowStatus className={css.muted}>技能预览未生成。</ToolFlowStatus>
      );
    let output: unknown;
    try {
      output = JSON.parse(content.text);
    } catch {
      return null;
    }
    const ref = EmployeeSkillAuthorResultSchema.safeParse(output);
    if (
      !ref.success &&
      typeof output === 'object' &&
      output &&
      'kind' in output &&
      (output.kind === 'skill-resource' ||
        output.kind === 'skill-resource-stale')
    )
      return (
        <ToolFlowStatus className={css.muted}>
          {output.kind === 'skill-resource'
            ? '已读取技能资源。'
            : '技能版本已变化，请从头读取资源。'}
        </ToolFlowStatus>
      );
    if (!ref.success)
      return (
        <ToolFlowStatus className={css.muted}>
          技能预览尚未生成，员工可核对后重新提交。
        </ToolFlowStatus>
      );
    return (
      <EmployeeAuthoredSkillCard
        key={[
          scope.loginSessionId,
          scope.organizationId,
          scope.personId,
          scope.workspaceId,
          scope.employeeInstanceId,
          scope.threadId,
          ref.data.draftId,
        ].join('/')}
        draftId={ref.data.draftId}
        callId={props.callId}
        scope={scope}
        scopeSignal={active.signal}
        onWriteSettled={options.onWriteSettled}
        onAccessLost={options.onAccessLost}
      />
    );
  }
  return ctx.slots.inject('tool.call.toolview', () =>
    ctx.slots.register(
      { name: 'tool.call.toolview', key: employeeSkillAuthorTool },
      Card,
    ),
  );
}

export function EmployeeAuthoredSkillCard({
  draftId,
  callId,
  scope,
  scopeSignal,
  onWriteSettled,
  onAccessLost,
}: {
  draftId: string;
  callId: string;
  scope: VocationalSkillScope;
  scopeSignal: AbortSignal;
  onWriteSettled?: () => void;
  onAccessLost?: (
    scope: VocationalSkillScope,
    error: VocationalSkillRequestError,
  ) => void;
}) {
  const [draft, setDraft] = useState<EmployeeAuthoredSkillPreview>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<PreviewFailure>();
  const [reading, setReading] = useState(true);
  const [checkedPending, setCheckedPending] = useState(false);
  const [readVersion, reread] = useState(0);
  const action = useRef<AbortController | undefined>(undefined);
  const attempted = useRef<{ href: string; selected: string[] } | undefined>(
    undefined,
  );
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    ...(scope.threadId && { threadId: scope.threadId }),
  });
  const href = `/api/v1/d-entry/panels/${scope.employeeInstanceId}/skills/authored/${draftId}?${query}`;
  const retirePreview = useCallback((reason: 'denied' | 'expired') => {
    action.current?.abort();
    attempted.current = undefined;
    setCheckedPending(false);
    setDraft(undefined);
    setChosen([]);
    setPending(false);
    setFailure(reason);
  }, []);
  const rejectPreview = useCallback(
    (response: Response) => {
      const error = vocationalRequestError(response);
      if (error.panelAccessLoss || [401, 403, 404].includes(error.status)) {
        retirePreview('denied');
        if (error.panelAccessLoss || error.status !== 404)
          onAccessLost?.(scope, error);
      } else if (error.status === 410) retirePreview('expired');
      else return false;
      return true;
    },
    [onAccessLost, retirePreview, scope],
  );

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([scopeSignal, read.signal]);
    const unreadable = () =>
      setFailure((previous) => (previous === 'unknown' ? previous : 'retry'));
    fetch(href, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: vocationalSkillHeaders(scope),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
      .then(async (response) => {
        if (signal.aborted) return;
        if (!response.ok) {
          if (!rejectPreview(response)) unreadable();
          return;
        }
        const result = EmployeeAuthoredSkillPreviewSchema.parse(
          await response.json(),
        );
        if (signal.aborted) return;
        if (result.id !== draftId || result.callId !== callId)
          retirePreview('denied');
        else if (result.status === 'expired') retirePreview('expired');
        else {
          setDraft(result);
          setChosen((previous) =>
            previous.filter((id) =>
              result.employees.some((employee) => employee.id === id),
            ),
          );
          // Pending can race an earlier POST. Allow only an exact manual replay.
          setCheckedPending(
            result.status === 'pending' && attempted.current?.href === href,
          );
          setFailure((previous) =>
            previous === 'unknown' && result.status === 'pending'
              ? previous
              : undefined,
          );
        }
      })
      .catch(() => {
        if (!signal.aborted) unreadable();
      })
      .finally(() => {
        if (!signal.aborted) setReading(false);
      });
    return () => read.abort();
  }, [
    href,
    scope,
    scopeSignal,
    draftId,
    callId,
    readVersion,
    rejectPreview,
    retirePreview,
  ]);

  useEffect(() => () => action.current?.abort(), [scopeSignal, href]);

  async function confirm(replay = false) {
    const selection = replay
      ? attempted.current?.href === href
        ? attempted.current.selected
        : undefined
      : chosen;
    if (
      !draft ||
      draft.status !== 'pending' ||
      reading ||
      (replay ? failure !== 'unknown' || !checkedPending : !!failure) ||
      !selection ||
      action.current ||
      scopeSignal.aborted
    )
      return;
    const controller = new AbortController();
    action.current = controller;
    attempted.current = { href, selected: selection };
    setCheckedPending(false);
    const signal = AbortSignal.any([scopeSignal, controller.signal]);
    setPending(true);
    setFailure(undefined);
    try {
      const response = await fetch(href, {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: {
          ...vocationalSkillHeaders(scope),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabledEmployeeIds: selection }),
        signal,
      });
      if (!response.ok) {
        if (!signal.aborted && !rejectPreview(response))
          setFailure(
            [409, 422].includes(response.status) ? 'retry' : 'unknown',
          );
        return;
      }
      const reply = EmployeeAuthoredSkillConfirmResultSchema.parse(
        await response.json(),
      );
      if (
        reply.status !==
          (draft.operation === 'install' ? 'installed' : 'upgraded') ||
        reply.skill.source.kind !== 'employee_authored' ||
        reply.skill.source.draftId !== draft.id
      )
        throw Error('Unexpected personal Skill receipt');
      if (!signal.aborted) {
        attempted.current = undefined;
        setDraft({ ...draft, status: reply.status });
      }
    } catch {
      if (!signal.aborted) setFailure('unknown');
    } finally {
      onWriteSettled?.();
      if (action.current === controller) action.current = undefined;
      if (!signal.aborted) setPending(false);
    }
  }

  const visible = !failure || failure === 'unknown' ? draft : undefined;
  const applied =
    visible?.status === 'installed' || visible?.status === 'upgraded';
  const notice = failure && previewNotices[failure];
  return (
    <section aria-label="技能预览" className={css.card}>
      <header className={css.header}>
        <span className={css.title}>
          <IconSkillOutlineRegular size={16} />
          技能预览
        </span>
        {applied && (
          <Tag>{visible.status === 'installed' ? '已安装' : '已升级'}</Tag>
        )}
      </header>
      {!visible ? (
        !failure && (
          <ToolFlowStatus className={css.muted}>
            正在读取技能预览…
          </ToolFlowStatus>
        )
      ) : (
        <>
          <div>
            <h3>{visible.card.title}</h3>
            <p className={css.muted}>
              @{visible.name} · {visible.card.version}
            </p>
            <p>{visible.description}</p>
            <p className={css.muted}>AI 员工创作 · {visible.employeeName}</p>
          </div>
          {visible.previousVersion && (
            <p>
              版本 {visible.previousVersion} → {visible.card.version}
              {visible.changeSummary ? ` · ${visible.changeSummary}` : ''}
            </p>
          )}
          {visible.otherWorkspaceBindings?.length ? (
            <div>
              <strong>其他工作区已启用</strong>
              <ul className={css.examples}>
                {visible.otherWorkspaceBindings.map(
                  ({ id, employeeLabel, workspaceLabel }) => (
                    <li key={id}>
                      {employeeLabel} · {workspaceLabel}
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
          {visible.attachmentCount > 0 && (
            <p className={css.muted}>
              包含 {visible.attachmentCount} 个资源文件
            </p>
          )}
          <div>
            <strong>示例任务</strong>
            <ul className={css.examples}>
              {visible.card.examples.map((example, index) => (
                <li key={index}>{example}</li>
              ))}
            </ul>
          </div>
          {!applied && (
            <>
              {visible.employees.length > 0 && (
                <fieldset className={css.employees}>
                  <legend>同时启用给</legend>
                  {visible.employees.map((employee) => (
                    <Checkbox
                      key={employee.id}
                      label={employee.name}
                      checked={employee.enabled || chosen.includes(employee.id)}
                      disabled={
                        employee.enabled || pending || reading || !!failure
                      }
                      onChange={(enable) =>
                        setChosen((previous) =>
                          enable
                            ? [...new Set([...previous, employee.id])]
                            : previous.filter((id) => id !== employee.id),
                        )
                      }
                    />
                  ))}
                </fieldset>
              )}
              <div className={css.actions}>
                <Button
                  type="button"
                  size="sm"
                  variant="primary"
                  disabled={pending || reading || !!failure}
                  onClick={() => void confirm()}
                >
                  {pending
                    ? '正在确认…'
                    : visible.operation === 'update'
                      ? '确认升级'
                      : '确认安装'}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      {notice && (
        <StatusNotice tone={notice.tone}>
          <div className={css.notice}>
            <span>{notice.text}</span>
            {'action' in notice && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={reading}
                onClick={() => {
                  setReading(true);
                  setCheckedPending(false);
                  reread((n) => n + 1);
                }}
              >
                {notice.action}
              </Button>
            )}
            {failure === 'unknown' && checkedPending && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={reading || pending}
                onClick={() => void confirm(true)}
              >
                按原选择重试
              </Button>
            )}
          </div>
        </StatusNotice>
      )}
    </section>
  );
}
