// Isolated browser+DB E2E harness for 4.2.5 Materials Science Industry Pack.
// Renders live OrganizationAdministration, EmployeeVocationalIndustry, useVocationalIndustryPacks,
// and bindEmployeeScienceMention against real HTTP handlers and isolated PostgreSQL.
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Badge, Button } from '@allrice/ui/workbench';
import { OrganizationAdministration } from '../app/runtime-console/organization-administration';
import {
  EmployeeVocationalIndustry,
  useVocationalIndustryPacks,
} from '../../../packages/dsh-web-composition/src/employee-vocational-industry';
import { VocationalPanelCache } from '../../../packages/dsh-web-composition/src/employee-vocational-panel-cache';
import type {
  EmployeeAccountActiveRoot,
  EmployeeAccountSelection,
  EmployeeAccountWorkbenchPort,
} from '../../../packages/dsh-web-composition/src/employee-account-workbench';
import { bindEmployeeScienceMention } from '../../../packages/dsh-web-composition/src/employee-science-mention';
import { subscribeIndustryPackChanges } from '../../../packages/dsh-web-composition/src/employee-science-pack-http';
import type { VocationalSkillScope } from '../../../packages/dsh-web-composition/src/employee-vocational-skills-http';
import css from '../../../packages/dsh-web-composition/src/employee-vocational-catalog.module.css';

type HarnessCandidate = {
  value?: string;
  name: string;
  description?: string;
  hint?: string;
  section?: string;
  drill?: boolean;
};

type HarnessInputTriggerSource = {
  candidates(
    session: {
      sessionId: string;
      cwd: string;
      workspaceId: string;
      workspacePath: string;
    },
    input: {
      query: string;
      quoted: boolean;
      signal: AbortSignal;
    },
  ): Promise<HarnessCandidate[]>;
  onPick(input: {
    session: {
      sessionId: string;
      cwd: string;
      workspaceId: string;
      workspacePath: string;
    };
    candidate: HarnessCandidate;
    query: string;
    quoted: boolean;
  }): Promise<unknown> | unknown;
  codec?: {
    serialize?(raw: string, signal: AbortSignal): Promise<string>;
  };
};

type ScienceBootstrapConfig = {
  organizationId: string;
  workspaceId: string;
  viewerId: string;
  loginSessionId: string;
  employees: { id: string; name: string }[];
};

function readBootstrap(): ScienceBootstrapConfig {
  const el = document.getElementById('science-e2e-bootstrap');
  if (!el?.textContent) {
    throw new Error('Missing #science-e2e-bootstrap JSON payload');
  }
  return JSON.parse(el.textContent) as ScienceBootstrapConfig;
}

function ScienceVocationalAndMentionView() {
  const bootstrap = useMemo(() => readBootstrap(), []);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState(
    bootstrap.employees[0]?.id ?? '',
  );
  const [activeSurface, setActiveSurface] = useState<'vocational' | 'mention'>(
    () =>
      new URLSearchParams(window.location.search).get('surface') === 'mention'
        ? 'mention'
        : 'vocational',
  );
  const [draft, setDraft] = useState('');
  const [mentionQuery, setMentionQuery] = useState('');
  const [candidates, setCandidates] = useState<HarnessCandidate[]>([]);
  const [insertedChips, setInsertedChips] = useState<
    { label: string; ref: string; serialized: string }[]
  >([]);
  const [submitCount, setSubmitCount] = useState(0);
  const [sendError, setSendError] = useState<string>();
  const [runCount, setRunCount] = useState(0);
  const [triggerReady, setTriggerReady] = useState(0);
  const [refreshTick, setRefreshTick] = useState(0);

  const cache = useMemo(() => new VocationalPanelCache(), []);
  const scopeController = useMemo(() => new AbortController(), []);
  const sourceRef = useRef<HarnessInputTriggerSource | null>(null);
  const userTextRuleRef = useRef<{
    match(
      text: string,
      from: number,
    ): { start: number; end: number; data: { display: string } } | undefined;
  } | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const selectedRef = useRef(selectedEmployeeId);
  selectedRef.current = selectedEmployeeId;
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const sessionIdFor = (employeeId: string) => `native-session-${employeeId}`;

  useEffect(() => {
    const viewController = new AbortController();
    const buildActiveView = (): EmployeeAccountActiveRoot => ({
      signal: viewController.signal,
      root: {
        signal: viewController.signal,
        target: {
          organizationId: bootstrap.organizationId,
          workspaceId: bootstrap.workspaceId,
          personId: bootstrap.viewerId,
          employeeInstanceId: selectedRef.current,
          threadId: '77777777-7777-4777-8777-777777777777',
          nativeSessionId: sessionIdFor(selectedRef.current),
        },
      } as EmployeeAccountActiveRoot['root'],
    });

    const selection: EmployeeAccountSelection = {
      getSnapshot: () => buildActiveView(),
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        return () => listenersRef.current.delete(listener);
      },
    };

    const workbench = {
      principal: {
        organizationId: bootstrap.organizationId,
        personId: bootstrap.viewerId,
      },
      signal: scopeController.signal,
      loginSessionId: bootstrap.loginSessionId,
      subscribeDirectory: () => () => {},
      queryReadAuthority: () => scopeController.signal,
    } as unknown as EmployeeAccountWorkbenchPort;

    const cleanups: Array<() => void> = [];
    const native = {
      sessions: {
        binding(sessionId: string) {
          return { ctx: sessionId };
        },
      },
      conversation: {
        input: {
          for() {
            return { notify() {} };
          },
        },
      },
      uiConversation: {
        userText: {
          register(rule: {
            match(
              text: string,
              from: number,
            ):
              | { start: number; end: number; data: { display: string } }
              | undefined;
          }) {
            userTextRuleRef.current = rule;
            return () => {
              if (userTextRuleRef.current === rule)
                userTextRuleRef.current = null;
            };
          },
        },
      },
      inputTriggers: {
        registerSource(source: HarnessInputTriggerSource) {
          sourceRef.current = source;
          setTriggerReady((n) => n + 1);
          return () => {
            if (sourceRef.current === source) sourceRef.current = null;
          };
        },
      },
      sidebarRight: {
        mounted: {
          getSnapshot: () => sessionIdFor(selectedRef.current),
        },
      },
      effect(fn: () => () => void) {
        cleanups.push(fn());
      },
    };

    const ctx = {
      inject(_deps: string[], fn: (scope: typeof native) => void) {
        fn(native);
      },
    };

    bindEmployeeScienceMention(
      ctx as unknown as Parameters<typeof bindEmployeeScienceMention>[0],
      workbench,
      selection,
    );

    return () => {
      for (const dispose of cleanups) dispose();
      viewController.abort();
    };
  }, [bootstrap, scopeController]);

  useEffect(() => {
    for (const listener of listenersRef.current) listener();
  }, [selectedEmployeeId]);

  const scope = useMemo<VocationalSkillScope>(
    () => ({
      organizationId: bootstrap.organizationId,
      workspaceId: bootstrap.workspaceId,
      personId: bootstrap.viewerId,
      loginSessionId: bootstrap.loginSessionId,
      employeeInstanceId: selectedEmployeeId,
    }),
    [bootstrap, selectedEmployeeId],
  );

  const industry = useVocationalIndustryPacks({
    scope,
    scopeSignal: scopeController.signal,
    cache,
    refresh: refreshTick,
    canManage: true,
  });

  useEffect(() => {
    const controller = new AbortController();
    const runSearch = async () => {
      const source = sourceRef.current;
      if (!source) return;
      const result = await source.candidates(
        {
          sessionId: sessionIdFor(selectedEmployeeId),
          cwd: '/work/employees/' + selectedEmployeeId,
          workspaceId: bootstrap.workspaceId,
          workspacePath: '/work',
        },
        {
          query: mentionQuery,
          quoted: false,
          signal: controller.signal,
        },
      );
      if (!controller.signal.aborted) {
        setCandidates(result);
      }
    };
    void runSearch();
    const unsubscribe = subscribeIndustryPackChanges(() => {
      void runSearch();
    }, controller.signal);
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [
    bootstrap.workspaceId,
    mentionQuery,
    selectedEmployeeId,
    triggerReady,
    industry.packages,
  ]);

  async function handlePick(candidate: HarnessCandidate) {
    const source = sourceRef.current;
    if (!source) return;
    const session = {
      sessionId: sessionIdFor(selectedEmployeeId),
      cwd: '/work/employees/' + selectedEmployeeId,
      workspaceId: bootstrap.workspaceId,
      workspacePath: '/work',
    };
    const outcome = (await source.onPick({
      session,
      candidate,
      query: mentionQuery,
      quoted: false,
    })) as
      | {
          continue?: boolean;
          text?: string;
          insert?: { ref: string; label: string };
        }
      | null
      | undefined;
    if (!outcome || typeof outcome !== 'object') return;
    if (outcome.continue && typeof outcome.text === 'string') {
      const next = outcome.text.startsWith('@')
        ? outcome.text.slice(1)
        : outcome.text;
      setMentionQuery(next);
      return;
    }
    if (typeof outcome.text === 'string') {
      // Example task: draft fill ONLY — never auto-submits, never overwrites a non-empty draft.
      setDraft((prev) =>
        prev.trim().length > 0 ? `${prev}\n${outcome.text}` : outcome.text!,
      );
      return;
    }
    if (outcome.insert) {
      const refValue = outcome.insert.ref;
      const label = outcome.insert.label;
      const serialized = source.codec?.serialize
        ? await source.codec.serialize(refValue, scopeController.signal)
        : refValue;
      setInsertedChips((prev) => [
        ...prev,
        { label, ref: refValue, serialized: serialized.trim() },
      ]);
      setDraft((prev) =>
        prev ? `${prev}\n${serialized.trim()}` : serialized.trim(),
      );
    }
  }

  async function sendDraft() {
    setSendError(undefined);
    const serialize = sourceRef.current?.codec?.serialize;
    const attempt = AbortSignal.any([scopeController.signal]);
    try {
      if (serialize) {
        await Promise.all(
          insertedChips.map(({ ref }) => serialize(ref, attempt)),
        );
      }
      if (attempt.aborted) return;
      setSubmitCount((count) => count + 1);
      setRunCount((count) => count + 1);
    } catch (error) {
      if (!attempt.aborted)
        setSendError(error instanceof Error ? error.message : String(error));
    }
  }

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
        padding: '16px',
        boxSizing: 'border-box',
        maxWidth: '100%',
        overflowX: 'clip',
      }}
    >
      <header
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
          marginBottom: '16px',
          paddingBottom: '12px',
          borderBottom: '1px solid var(--dsw-alias-border-l2)',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
          <Button
            type="button"
            variant={activeSurface === 'vocational' ? 'default' : 'outline'}
            onClick={() => setActiveSurface('vocational')}
          >
            职业技能 · 行业方案
          </Button>
          <Button
            type="button"
            variant={activeSurface === 'mention' ? 'default' : 'outline'}
            onClick={() => setActiveSurface('mention')}
          >
            对话 @ 提及目录
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={() => setRefreshTick((n) => n + 1)}
          >
            刷新行业包
          </Button>
        </div>
        <div
          aria-label="当前测试员工"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            alignItems: 'center',
          }}
        >
          <span>当前员工：</span>
          {bootstrap.employees.map((employee) => (
            <Button
              key={employee.id}
              type="button"
              variant={
                selectedEmployeeId === employee.id ? 'default' : 'outline'
              }
              aria-pressed={selectedEmployeeId === employee.id}
              onClick={() => setSelectedEmployeeId(employee.id)}
            >
              {employee.name}
            </Button>
          ))}
        </div>
      </header>

      {activeSurface === 'vocational' ? (
        <main className={css.inner} aria-label="职业技能">
          <EmployeeVocationalIndustry
            packages={industry.packages}
            employees={bootstrap.employees}
            activeEmployeeId={selectedEmployeeId}
            loading={industry.loading}
            failed={industry.failed}
            saving={industry.saving}
            onRetry={industry.retry}
            stageDraft={(promptText) => {
              if (draftRef.current.trim().length > 0) return false;
              setDraft(promptText);
              setActiveSurface('mention');
              return true;
            }}
            setEmployees={industry.setEmployees}
          />
        </main>
      ) : (
        <main
          aria-label="科研对话输入台"
          style={{
            maxWidth: '920px',
            margin: '0 auto',
            display: 'grid',
            gap: '16px',
          }}
        >
          <section
            style={{
              border: '1px solid var(--dsw-alias-border-l2)',
              borderRadius: '14px',
              background: 'var(--dsw-alias-bg-layer-1)',
              padding: '16px',
              display: 'grid',
              gap: '12px',
            }}
          >
            <div
              style={{
                display: 'flex',
                gap: '8px',
                alignItems: 'center',
                flexWrap: 'wrap',
              }}
            >
              <label htmlFor="mention-query-input">输入 @ 检索：</label>
              <input
                id="mention-query-input"
                type="text"
                aria-label="@ 提及检索"
                value={mentionQuery}
                placeholder="留空查看顶层目录，或输入 材料科研/ / LAMMPS / pymatgen / MACE"
                onChange={(event) => setMentionQuery(event.target.value)}
                style={{
                  flex: '1 1 240px',
                  minWidth: 0,
                  borderRadius: '10px',
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-primary)',
                  padding: '8px 12px',
                  fontSize: '14px',
                }}
              />
              {mentionQuery ? (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setMentionQuery('')}
                >
                  返回顶层
                </Button>
              ) : null}
            </div>

            <div
              role="listbox"
              aria-label="@ 提及候选项"
              style={{
                display: 'grid',
                gap: '8px',
                border: '1px solid var(--dsw-alias-border-l2)',
                borderRadius: '12px',
                padding: '12px',
                background: 'var(--dsw-alias-bg-base)',
              }}
            >
              {!mentionQuery.trim() ? (
                <div
                  role="option"
                  aria-selected="false"
                  data-peer-root="company-materials"
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    padding: '10px 12px',
                    borderRadius: '10px',
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    gap: '12px',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>企业资料</div>
                    <div style={{ fontSize: '12px', opacity: 0.78 }}>
                      公司知识库与共享参考资料（与 @材料科研 平级）
                    </div>
                  </div>
                  <Badge>已有目录</Badge>
                </div>
              ) : null}

              {candidates.map((candidate) => (
                <button
                  key={candidate.value ?? candidate.name}
                  type="button"
                  role="option"
                  aria-selected="false"
                  data-candidate-label={candidate.name}
                  data-candidate-section={candidate.section ?? ''}
                  onClick={() => void handlePick(candidate)}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    justifyContent: 'space-between',
                    alignItems: 'flex-start',
                    textAlign: 'left',
                    width: '100%',
                    padding: '12px 14px',
                    gap: '10px',
                    borderRadius: '10px',
                    border: '1px solid var(--dsw-alias-border-l2)',
                    background: 'var(--dsw-alias-bg-layer-1)',
                    color: 'var(--dsw-alias-label-primary)',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  <span
                    style={{
                      display: 'grid',
                      gap: '4px',
                      flex: '1 1 200px',
                      minWidth: 0,
                    }}
                  >
                    <span style={{ fontWeight: 600, fontSize: '14px' }}>
                      {candidate.name}
                    </span>
                    {candidate.description ? (
                      <span
                        style={{
                          fontSize: '12px',
                          lineHeight: 1.45,
                          opacity: 0.78,
                          whiteSpace: 'normal',
                          overflowWrap: 'anywhere',
                        }}
                      >
                        {candidate.description}
                      </span>
                    ) : null}
                  </span>
                  <span
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      gap: '6px',
                      flexShrink: 0,
                    }}
                  >
                    {candidate.hint ? <Badge>{candidate.hint}</Badge> : null}
                    {candidate.section ? (
                      <Badge>{candidate.section}</Badge>
                    ) : null}
                  </span>
                </button>
              ))}

              {candidates.length === 0 ? (
                <p
                  data-mention-empty="true"
                  style={{ margin: 0, fontSize: '13px', opacity: 0.72 }}
                >
                  当前员工未启用材料科研提及项或无匹配结果。
                </p>
              ) : null}
            </div>

            {insertedChips.length > 0 ? (
              <div
                aria-label="已插入科研引用芯片"
                style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}
              >
                {insertedChips.map((chip, index) => {
                  const matched = userTextRuleRef.current?.match(
                    chip.serialized,
                    0,
                  );
                  return (
                    <Badge key={`${chip.ref}-${index}`}>
                      {matched?.data.display ?? chip.label}
                    </Badge>
                  );
                })}
              </div>
            ) : null}

            <div style={{ display: 'grid', gap: '8px' }}>
              <label htmlFor="science-draft-input">
                对话草稿（不会自动发送）：
              </label>
              <textarea
                id="science-draft-input"
                aria-label="对话草稿"
                rows={4}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                style={{
                  width: '100%',
                  boxSizing: 'border-box',
                  borderRadius: '10px',
                  border: '1px solid var(--dsw-alias-border-l2)',
                  background: 'var(--dsw-alias-bg-base)',
                  color: 'var(--dsw-alias-label-primary)',
                  padding: '10px 12px',
                  fontFamily: 'inherit',
                  fontSize: '14px',
                }}
              />
              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: '8px',
                }}
              >
                <output aria-label="草稿发送统计">
                  {JSON.stringify({ submitCount, runCount })}
                </output>
                <Button type="button" onClick={() => void sendDraft()}>
                  手动发送
                </Button>
                {sendError && <p role="alert">{sendError}</p>}
              </div>
            </div>
          </section>
        </main>
      )}
    </div>
  );
}

const view = new URLSearchParams(window.location.search).get('view') ?? 'admin';
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {view === 'admin' ? (
      <OrganizationAdministration />
    ) : (
      <ScienceVocationalAndMentionView />
    )}
  </StrictMode>,
);
