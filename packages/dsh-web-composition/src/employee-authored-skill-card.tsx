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
        <p className={css.muted} role="status">
          <TextShimmer active>正在准备技能预览…</TextShimmer>
        </p>
      );
    const [content] = props.block.content;
    if (props.block.isError || content?.type !== 'text')
      return (
        <p className={css.muted} role="status">
          技能预览未生成。
        </p>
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
        <p className={css.muted} role="status">
          {output.kind === 'skill-resource'
            ? '已读取技能资源。'
            : '技能版本已变化，请从头读取资源。'}
        </p>
      );
    if (!ref.success)
      return (
        <p className={css.muted} role="status">
          技能预览尚未生成，员工可核对后重新提交。
        </p>
      );
    return (
      <EmployeeAuthoredSkillCard
        key={ref.data.draftId}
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
  const [failure, setFailure] = useState<'expired' | 'retry' | 'unknown'>();
  const [readVersion, reread] = useState(0);
  const action = useRef<AbortController | undefined>(undefined);
  const query = new URLSearchParams({
    workspaceId: scope.workspaceId,
    ...(scope.threadId && { threadId: scope.threadId }),
  });
  const href = `/api/v1/d-entry/panels/${scope.employeeInstanceId}/skills/authored/${draftId}?${query}`;
  const retireDenied = useCallback(
    (response: Response) => {
      const error = vocationalRequestError(response);
      if (
        !error.panelAccessLoss &&
        ![401, 403, 404, 410].includes(error.status)
      )
        return false;
      action.current?.abort();
      setDraft(undefined);
      setChosen([]);
      setPending(false);
      setFailure('expired');
      if (error.panelAccessLoss || error.status === 401 || error.status === 403)
        onAccessLost?.(scope, error);
      return true;
    },
    [onAccessLost, scope],
  );

  useEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([scopeSignal, read.signal]);
    fetch(href, {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: vocationalSkillHeaders(scope),
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
    })
      .then(async (response) => {
        if (!response.ok) {
          if (!signal.aborted && !retireDenied(response)) setFailure('retry');
          return;
        }
        const result = EmployeeAuthoredSkillPreviewSchema.parse(
          await response.json(),
        );
        if (result.id !== draftId || result.callId !== callId) {
          if (!signal.aborted) setFailure('expired');
          return;
        }
        if (!signal.aborted) {
          setDraft(result);
          setFailure(undefined);
        }
      })
      .catch(() => {
        if (!signal.aborted) setFailure('retry');
      });
    return () => read.abort();
  }, [href, scope, scopeSignal, draftId, callId, readVersion, retireDenied]);

  useEffect(() => () => action.current?.abort(), [scopeSignal, href]);

  async function confirm() {
    if (
      !draft ||
      draft.status !== 'pending' ||
      action.current ||
      scopeSignal.aborted
    )
      return;
    const controller = new AbortController();
    action.current = controller;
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
        body: JSON.stringify({ enabledEmployeeIds: chosen }),
        signal,
      });
      if (!response.ok) {
        if (!signal.aborted && !retireDenied(response))
          setFailure(
            [409, 422].includes(response.status) ? 'expired' : 'unknown',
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
      if (!signal.aborted) setDraft({ ...draft, status: reply.status });
    } catch {
      if (!signal.aborted) setFailure('unknown');
    } finally {
      onWriteSettled?.();
      if (action.current === controller) action.current = undefined;
      if (!signal.aborted) setPending(false);
    }
  }

  const applied = draft?.status === 'installed' || draft?.status === 'upgraded';
  const expired = failure === 'expired' || draft?.status === 'expired';
  return (
    <section aria-label="技能预览" className={css.card}>
      <header className={css.header}>
        <span className={css.title}>
          <IconSkillOutlineRegular size={16} />
          技能预览
        </span>
        {applied && (
          <Tag>{draft.status === 'installed' ? '已安装' : '已升级'}</Tag>
        )}
      </header>
      {expired ? (
        <p role="status">预览已失效，请让员工重新提交。</p>
      ) : !draft ? (
        !failure && (
          <p className={css.muted} role="status">
            正在读取技能预览…
          </p>
        )
      ) : (
        <>
          <div>
            <h3>{draft.card.title}</h3>
            <p className={css.muted}>
              @{draft.name} · {draft.card.version}
            </p>
            <p>{draft.description}</p>
            <p className={css.muted}>AI 员工创作 · {draft.employeeName}</p>
          </div>
          {draft.previousVersion && (
            <p>
              版本 {draft.previousVersion} → {draft.card.version}
              {draft.changeSummary ? ` · ${draft.changeSummary}` : ''}
            </p>
          )}
          {draft.otherWorkspaceBindings?.length ? (
            <div>
              <strong>其他工作区已启用</strong>
              <ul className={css.examples}>
                {draft.otherWorkspaceBindings.map(
                  ({ id, employeeLabel, workspaceLabel }) => (
                    <li key={id}>
                      {employeeLabel} · {workspaceLabel}
                    </li>
                  ),
                )}
              </ul>
            </div>
          ) : null}
          {draft.attachmentCount > 0 && (
            <p className={css.muted}>包含 {draft.attachmentCount} 个资源文件</p>
          )}
          <div>
            <strong>示例任务</strong>
            <ul className={css.examples}>
              {draft.card.examples.map((example, index) => (
                <li key={index}>{example}</li>
              ))}
            </ul>
          </div>
          {!applied && (
            <>
              {draft.employees.length > 0 && (
                <fieldset className={css.employees}>
                  <legend>同时启用给</legend>
                  {draft.employees.map((employee) => (
                    <Checkbox
                      key={employee.id}
                      label={employee.name}
                      checked={employee.enabled || chosen.includes(employee.id)}
                      disabled={
                        employee.enabled || pending || failure === 'unknown'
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
                  disabled={pending || !!failure}
                  onClick={() => void confirm()}
                >
                  {pending
                    ? '正在确认…'
                    : draft.operation === 'update'
                      ? '确认升级'
                      : '确认安装'}
                </Button>
              </div>
            </>
          )}
        </>
      )}
      {(failure === 'retry' || failure === 'unknown') && (
        <div className={css.actions}>
          <p role="alert">
            {failure === 'unknown'
              ? '暂时未收到确认回执。'
              : '暂时无法读取技能预览。'}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => reread((n) => n + 1)}
          >
            {failure === 'unknown' ? '核对结果' : '重试'}
          </Button>
        </div>
      )}
    </section>
  );
}
