'use client';

import {
  Children,
  useEffect,
  useId,
  useLayoutEffect,
  useState,
  useRef,
  type ReactNode,
} from 'react';
import {
  WorkProcessReadingState,
  WorkProcessDisclosureScope,
  useProcessDisclosure,
  useProcessMaterialReveal,
  useQuestionDisclosureOpen,
} from './work-process-reading-state';
import { AssistantMarkdown } from './assistant-markdown';
import {
  workProcessReferenceKey,
  type WorkProgressPart,
  type WorkProcessReference,
} from '../../lib/chatflow/work-progress';
import {
  DisclosureRow,
  IconThinkOutlineRegular,
  IconSearchOutlineRegular,
  IconGlobeOutlineRegular,
  IconBrowseOutlineRegular,
  IconEditOutlineRegular,
  IconApiOutlineRegular,
  IconPlanOutlineRegular,
  IconQuestionOutlineRegular,
  IconCordisPluginOutlineRegular,
  IconSkillOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconDataOutlineRegular,
  IconRefreshOutlineRegular,
} from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  TaskRuntimeTiming,
  WorkbenchArtifact,
  UserPreferences,
} from '@allrice/contracts';
import type { NativeExperienceItem } from '../../lib/chatflow/native-experience';
import {
  nativeSubagentCallKind,
  nativeSubagentDirectoryCall,
} from '../../lib/chatflow/native-subagent-view';
import {
  summarizeWorkProcess,
  workProcessTitle,
  type WorkProcessCategory,
  type WorkProcessStep,
} from '../../lib/chatflow/work-process';
import reasoning from './dsh-upstream/ReasoningRow.module.css';
import { RunElapsedTime } from './run-timing';
import { useWorkProcessPulse } from './work-process-pulse';
import { WorkProcessStepView } from './work-process-step';
import {
  UserQuestionReceipt,
  questionReceiptDisclosureId,
  userQuestionReceiptState,
} from './user-question-receipt';
import type { WorkProcessQuestion } from '../../lib/chatflow/work-process-questions';
import styles from './dsh-saas.module.css';
import subagentStyles from './native-subagent-directory.module.css';
import { presentationPolicyFor } from './dsh-upstream/presentation/presentation-policy';
import type { ChatPresentationPolicy } from '@deepseek-ai/dsh-client-ui-chat/client';
import {
  workProcessDisplayState,
  workProcessPresentation,
  sameWorkProcessAnswer,
  type WorkProcessDisclosure,
  type WorkProcessPresentation,
} from '../../lib/chatflow/work-process-presentation';

const stepIcons: Record<WorkProcessCategory, ReactNode> = {
  think: <IconThinkOutlineRegular />,
  search: <IconSearchOutlineRegular />,
  market: <IconGlobeOutlineRegular />,
  analyze: <IconDataOutlineRegular />,
  read: <IconBrowseOutlineRegular />,
  find: <IconFolderOpenOutlineRegular />,
  write: <IconEditOutlineRegular />,
  edit: <IconEditOutlineRegular />,
  execute: <IconApiOutlineRegular />,
  browse: <IconBrowseOutlineRegular />,
  skill: <IconSkillOutlineRegular />,
  question: <IconQuestionOutlineRegular />,
  organize: <IconRefreshOutlineRegular />,
  plan: <IconPlanOutlineRegular />,
  tool: <IconCordisPluginOutlineRegular />,
};

/** A live reasoning lifecycle adds no detail beyond the current phase header. */
function onlyLiveThinking(steps: WorkProcessStep[], running: boolean) {
  return (
    running &&
    steps.length > 0 &&
    steps.every(
      (step) =>
        step.category === 'think' &&
        ['started', 'updated'].includes(step.status),
    )
  );
}

/** DSH's native disclosure/Think chrome over Allrice's public event summary. */
export function WorkProcess({
  items,
  questions = [],
  parts,
  timing,
  running,
  streaming,
  failed,
  failureTitle,
  canceled,
  traceStatus,
  onRetry,
  children,
  artifacts,
  accessibleFiles,
  onOpenArtifact,
  onOpenSubagents,
  subagentCount,
  renderMaterial,
  sharedReadingState = false,
  transcriptView = 'detailed',
  collapseTiming = 'completion',
  presentation,
  label = '工作过程',
}: {
  items: NativeExperienceItem[];
  questions?: readonly WorkProcessQuestion[];
  parts?: WorkProgressPart[];
  timing?: TaskRuntimeTiming;
  running: boolean;
  streaming: boolean;
  failed: boolean;
  failureTitle?: string;
  canceled: boolean;
  traceStatus?: string;
  onRetry: () => void;
  children?: ReactNode;
  artifacts?: readonly WorkbenchArtifact[];
  accessibleFiles?: readonly { id: string; fileName: string }[];
  onOpenArtifact?: (id: string) => void;
  onOpenSubagents?: (origin: { runId: string; callId: string }) => void;
  subagentCount?: number;
  label?: string;
  renderMaterial?: (reference: WorkProcessReference) => ReactNode;
  sharedReadingState?: boolean;
  transcriptView?: UserPreferences['transcriptView'];
  collapseTiming?: UserPreferences['collapseTiming'];
  presentation?: WorkProcessPresentation;
}) {
  const root = useRef<HTMLDivElement>(null);
  useWorkProcessPulse(root);
  const processId = useId();
  const [disclosure, setDisclosure] = useState<WorkProcessDisclosure>();
  const [settledOnMount] = useState(!running);
  const [materialReveal, setMaterialReveal] = useProcessMaterialReveal();
  const revealingMaterial =
    materialReveal &&
    items.some((item) =>
      item.operations?.some(
        (ref) =>
          ref.requiresAttention ||
          workProcessReferenceKey(ref) === materialReveal,
      ),
    )
      ? materialReveal
      : undefined;
  const requiringAttention = items.some((item) =>
    item.operations?.some((ref) => ref.requiresAttention),
  );
  const policy = presentationPolicyFor(transcriptView, collapseTiming);
  const currentPresentation =
    presentation ?? workProcessPresentation([], parts, undefined, false);
  const withReadingState = (content: ReactNode) => {
    const frame = (
      <div
        ref={root}
        className={styles.processBlock}
        data-process-region={currentPresentation.runId}
      >
        {content}
      </div>
    );
    return sharedReadingState ? (
      frame
    ) : (
      <WorkProcessReadingState key={currentPresentation.runId} root={root}>
        {frame}
      </WorkProcessReadingState>
    );
  };
  useLayoutEffect(() => {
    if (!revealingMaterial) return;
    if (
      !disclosure?.open ||
      !sameWorkProcessAnswer(disclosure.presentation, currentPresentation)
    )
      setDisclosure({ presentation: currentPresentation, open: true });
    const target = root.current?.querySelector<HTMLElement>(
      `[data-process-material="${CSS.escape(revealingMaterial)}"]`,
    );
    if (!target?.getClientRects().length) return;
    target
      .closest('[data-step-id]')
      ?.querySelector<HTMLElement>('[data-disclosure-row]')
      ?.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    setMaterialReveal(undefined);
  });
  useEffect(() => {
    // A history answer can be expanded before its trace arrives. Bind that
    // choice once to the restored identity, so a later retry still resets it.
    if (
      disclosure &&
      !disclosure.presentation.identityKnown &&
      currentPresentation.identityKnown &&
      disclosure.presentation.runId === currentPresentation.runId
    )
      setDisclosure((current) =>
        current === disclosure
          ? { ...disclosure, presentation: currentPresentation }
          : current,
      );
  }, [disclosure, currentPresentation]);
  const process = summarizeWorkProcess(items);
  const directoryCall = nativeSubagentDirectoryCall(items);
  const directoryLink =
    onOpenSubagents && directoryCall && currentPresentation.identityKnown ? (
      <button
        type="button"
        className={subagentStyles.processLink}
        onClick={() =>
          onOpenSubagents({
            runId: currentPresentation.runId,
            callId: directoryCall.id.slice(5),
          })
        }
      >
        <IconCordisPluginOutlineRegular />
        查看子智能体
        {Number.isSafeInteger(subagentCount) && subagentCount! >= 0
          ? ` · ${subagentCount} 个智能体`
          : ''}
        <span aria-hidden>›</span>
      </button>
    ) : null;
  const processItems = (entries: NativeExperienceItem[]) =>
    directoryLink
      ? entries.filter(
          (item) =>
            !(
              item.kind === 'tool' &&
              item.toolName === 'list_agents' &&
              item.status === 'completed'
            ),
        )
      : entries;
  const microStatus = running && (!streaming || !!parts);
  const waiting = timing?.phase === 'waiting';
  const acceptingAnswers = running && !failed && !canceled;
  const waitingQuestion =
    acceptingAnswers &&
    questions.some((question) => question.pending && !question.answer);
  const submittedQuestion =
    acceptingAnswers &&
    questions.some(
      (question) =>
        question.pending &&
        question.answer &&
        userQuestionReceiptState(question.answer.status).state !== 'confirmed',
    );
  const title = waitingQuestion
    ? '等待回答'
    : submittedQuestion
      ? '回答已提交'
      : microStatus
        ? waiting
          ? timing?.resourceWaiting
            ? '等待计算资源…'
            : '等待处理…'
          : process.active === '正在重新连接模型'
            ? '正在重新连接模型…'
            : process.active === '等待模型响应'
              ? '等待模型响应…'
              : process.active === '正在整理上下文'
                ? '正在整理对话…'
                : process.active
                  ? '思考中…'
                  : streaming
                    ? '回复中…'
                    : '思考中…'
        : failed
          ? (failureTitle ?? '未完成')
          : canceled
            ? '已停止'
            : '已完成';
  const executingTitle =
    acceptingAnswers && !waiting && !waitingQuestion && !submittedQuestion;
  const completed = !running && !failed && !canceled;
  const titleTiming = (
    <>
      {timing ? (
        <>
          <span className={styles.processTitle} aria-label="本轮运行时间">
            {completed ? '，' : running ? '\u00a0' : ' · '}
            用时{' '}
            <RunElapsedTime
              timing={timing}
              running={running}
              nativeFormat={completed}
            />
          </span>
        </>
      ) : null}
    </>
  );
  const expandable = Boolean(
    (process.steps.length && !onlyLiveThinking(process.steps, running)) ||
    Children.toArray(children).length ||
    traceStatus === 'failed',
  );
  const final = !running
    ? parts?.findLast(
        (part) =>
          part.kind === 'reply' &&
          (part.finalAnswer || part.id === currentPresentation.finalReplyId),
      )
    : undefined;
  const history = parts?.filter((part) => part.id !== final?.id);
  const questionKeys = questions.flatMap((question) =>
    question.answer
      ? [
          `step:${questionReceiptDisclosureId(question.request.questionId, question.answer.id)}`,
        ]
      : [],
  );
  const previousQuestions = useRef({
    runId: currentPresentation.runId,
    keys: questionKeys,
  });
  // Exact question/answer ownership can arrive with the final reply identity.
  const migratedKeys =
    previousQuestions.current.runId === currentPresentation.runId
      ? questionKeys.filter(
          (key) => !previousQuestions.current.keys.includes(key),
        )
      : [];
  const readingQuestion = useQuestionDisclosureOpen(questionKeys);
  const revealingQuestion = useQuestionDisclosureOpen(migratedKeys);
  useLayoutEffect(() => {
    // Only a committed ownership move invalidates an older closed choice.
    previousQuestions.current = {
      runId: currentPresentation.runId,
      keys: questionKeys,
    };
    if (revealingQuestion)
      setDisclosure({ presentation: currentPresentation, open: true });
  });
  const revealingQuestions = revealingQuestion ? migratedKeys : [];
  const display = workProcessDisplayState({
    policy,
    presentation: currentPresentation,
    running,
    failed,
    canceled,
    hasHistory: parts ? Boolean(history?.length || expandable) : expandable,
    disclosure:
      (revealingQuestion || revealingMaterial || requiringAttention
        ? { presentation: currentPresentation, open: true }
        : disclosure) ??
      (readingQuestion
        ? { presentation: currentPresentation, open: true }
        : undefined),
  });
  const toggle = () =>
    setDisclosure({ presentation: currentPresentation, open: !display.open });
  if (
    !expandable &&
    !failureTitle &&
    !parts?.length &&
    !items.some((item) => item.operations?.length && renderMaterial) &&
    !timing &&
    !microStatus &&
    traceStatus !== 'loading'
  )
    return null;
  const summary = [
    process.failed ? `${process.failed} 次未成功` : undefined,
    traceStatus === 'failed' ? '过程加载失败' : undefined,
    traceStatus === 'loading' && !process.steps.length
      ? '加载过程…'
      : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
  if (parts) {
    // The native policy owns folding; the accepted final answer stays visible.
    const showHistory = display.open;
    const visibleParts = parts.filter(
      (part) =>
        part.kind === 'reply' ||
        !onlyLiveThinking(
          summarizeWorkProcess(part.items).steps,
          running && !part.closed,
        ) ||
        part.items.some((item) => item.operations?.length && renderMaterial),
    );
    const partId = (index: number) => `${processId}-part-${index}`;
    const historyIds = visibleParts.flatMap((part, index) =>
      part.id === final?.id ? [] : [partId(index)],
    );
    const retryId = traceStatus === 'failed' ? `${processId}-retry` : undefined;
    const childrenId = Children.toArray(children).length
      ? `${processId}-children`
      : undefined;
    const directoryId = directoryLink ? `${processId}-subagents` : undefined;
    const ownedIds = [...historyIds, retryId, childrenId, directoryId]
      .filter(Boolean)
      .join(' ');
    const hasVisibleHistory =
      (showHistory &&
        Boolean(historyIds.length || childrenId || directoryId)) ||
      !!retryId;
    const renderPart = (part: WorkProgressPart, index: number) =>
      part.kind === 'reply' ? (
        <div
          key={
            settledOnMount && part.id === final?.id ? 'final-reply' : part.id
          }
          id={partId(index)}
          className={`${styles.processPart} ${styles.processReply}`}
          data-process-member={part.id !== final?.id || undefined}
          data-work-reply={part.id}
          data-process-content={`reply:${part.id}`}
          data-process-append
          hidden={!showHistory && part.id !== final?.id}
        >
          <AssistantMarkdown
            accessibleFiles={accessibleFiles}
            onOpenArtifact={onOpenArtifact}
            text={part.text}
            streaming={streaming && running && part === parts.at(-1)}
            artifacts={artifacts}
          />
        </div>
      ) : (
        <div
          key={part.id}
          id={partId(index)}
          className={styles.processPart}
          data-process-member
          hidden={!showHistory}
        >
          <WorkProcessGroup
            items={processItems(part.items)}
            questions={questions}
            revealingQuestions={revealingQuestions}
            renderMaterial={renderMaterial}
            running={running && !part.closed}
            runActive={running}
            grouped={display.groupSteps}
            policy={policy}
            answerGeneration={currentPresentation.answerGeneration}
          />
        </div>
      );
    // Keep every part in one keyed parent, including a reply that later becomes
    // history or the final answer. ARIA ownership follows only real history.
    return withReadingState([
      <section
        key="process-header"
        className={`${styles.workProcess} ${hasVisibleHistory ? styles.processExpanded : ''}`}
        aria-label={label}
        aria-owns={ownedIds || undefined}
        data-transcript-view={policy.mode}
        data-process-open={display.open}
        data-executing={executingTitle || undefined}
      >
        <DisclosureRow
          icon={<IconThinkOutlineRegular size={14} />}
          title={title}
          open={display.canFold && display.open}
          expandable={display.canFold}
          expandOnRowClick
          keepContentWhenOpen
          onToggle={toggle}
          rowClassName={`${styles.processHeader} ${executingTitle ? `${styles.processExecuting} ${styles.processPulse}` : ''}`}
          titleClassName={styles.processTitle}
          collapsedContent={
            <>
              {titleTiming}
              {summary ? (
                <>
                  <span
                    className={`${reasoning.separator} ${styles.processSeparator}`}
                    aria-hidden
                  />
                  <span
                    className={`${reasoning.summary} ${styles.processSummary}`}
                    title={summary}
                  >
                    {summary}
                  </span>
                </>
              ) : null}
            </>
          }
        />
      </section>,
      ...visibleParts.flatMap((part, index) =>
        part.id === final?.id ? [] : [renderPart(part, index)],
      ),
      retryId ? (
        <div
          key="trace-retry"
          id={retryId}
          className={styles.processPart}
          data-process-member
        >
          <button
            className={styles.nativeTraceRetry}
            type="button"
            onClick={onRetry}
          >
            过程加载失败，点击重试
          </button>
        </div>
      ) : null,
      childrenId ? (
        <div
          key="process-children"
          id={childrenId}
          className={styles.processPart}
          data-process-member
          hidden={!showHistory}
        >
          {children}
        </div>
      ) : null,
      directoryId ? (
        <div
          key="subagent-directory"
          id={directoryId}
          className={styles.processPart}
          data-process-member
          hidden={!showHistory}
        >
          {directoryLink}
        </div>
      ) : null,
      final ? renderPart(final, visibleParts.indexOf(final)) : null,
    ]);
  }
  return withReadingState(
    <section
      className={`${reasoning.root} ${styles.workProcess}`}
      aria-label={label}
      data-transcript-view={policy.mode}
      data-process-open={display.open}
      data-executing={executingTitle || undefined}
    >
      <DisclosureRow
        icon={<IconThinkOutlineRegular size={14} />}
        title={title}
        open={display.canFold && display.open}
        expandable={display.canFold}
        expandOnRowClick
        keepContentWhenOpen
        className={
          display.open && expandable ? styles.processExpanded : undefined
        }
        rowClassName={`${reasoning.row} ${styles.processHeader} ${executingTitle ? `${styles.processExecuting} ${styles.processPulse}` : ''}`}
        leadingClassName={reasoning.leading}
        titleClassName={`${reasoning.title} ${styles.processTitle} ${microStatus ? styles.processStatus : ''}`}
        onToggle={toggle}
        collapsedContent={
          <>
            {titleTiming}
            {summary ? (
              <>
                <span
                  className={`${reasoning.separator} ${styles.processSeparator}`}
                  aria-hidden
                />
                <span
                  className={`${reasoning.summary} ${styles.processSummary}`}
                  title={summary}
                >
                  {summary}
                </span>
              </>
            ) : null}
          </>
        }
      />
      <div hidden={!display.open || !expandable}>
        <div className={styles.processReceipts}>
          <NativeStepsGroup
            key={currentPresentation.answerGeneration}
            items={processItems(items)}
            questions={questions}
            revealingQuestions={revealingQuestions}
            running={running}
            renderMaterial={renderMaterial}
            grouped={display.groupSteps}
            policy={policy}
          />
          {traceStatus === 'failed' ? (
            <button
              className={styles.nativeTraceRetry}
              onClick={onRetry}
              type="button"
            >
              过程加载失败，点击重试
            </button>
          ) : null}
        </div>
        {children}
        {directoryLink}
      </div>
    </section>,
  );
}

/** Native disclosure for concrete step history; only the owning turn announces
 * the current phase. Do not recursively render another turn-status header.
 */
function WorkProcessGroup({
  items,
  questions,
  revealingQuestions,
  running,
  runActive,
  renderMaterial,
  grouped,
  policy,
  answerGeneration,
}: {
  items: NativeExperienceItem[];
  questions: readonly WorkProcessQuestion[];
  revealingQuestions: readonly string[];
  running: boolean;
  runActive: boolean;
  renderMaterial?: (reference: WorkProcessReference) => ReactNode;
  grouped: boolean;
  policy: ChatPresentationPolicy;
  answerGeneration: string;
}) {
  // Authorized materials belong to the original native step, never a second card.
  return (
    <div className={styles.processReceipts}>
      <NativeStepsGroup
        key={answerGeneration}
        items={items}
        questions={questions}
        revealingQuestions={revealingQuestions}
        running={running}
        runActive={runActive}
        renderMaterial={renderMaterial}
        grouped={grouped}
        policy={policy}
      />
    </div>
  );
}

function NativeStepsGroup({
  items,
  questions,
  revealingQuestions,
  running,
  runActive = running,
  renderMaterial,
  grouped,
  policy,
}: {
  items: NativeExperienceItem[];
  questions: readonly WorkProcessQuestion[];
  revealingQuestions: readonly string[];
  running: boolean;
  runActive?: boolean;
  renderMaterial?: (reference: WorkProcessReference) => ReactNode;
  grouped: boolean;
  policy: ChatPresentationPolicy;
}) {
  const aliases = items.flatMap(
    (item) =>
      item.operations?.map(
        (ref) => `operation:${workProcessReferenceKey(ref)}`,
      ) ?? [],
  );
  const keys = [...new Set([...items.map((item) => item.id), ...aliases])].map(
    (id) => `group:${id}`,
  );
  const [manual, setOpen] = useProcessDisclosure<boolean | undefined>(
    keys,
    undefined,
    false,
    aliases.length > 0,
  );
  const [materialReveal] = useProcessMaterialReveal();
  const revealingMaterial = aliases.includes(`operation:${materialReveal}`);
  const questionKeys = questions.flatMap((question) =>
    question.answer &&
    items.some((item) => item.id === `tool:${question.callId}`)
      ? [
          `step:${questionReceiptDisclosureId(question.request.questionId, question.answer.id)}`,
        ]
      : [],
  );
  const readingQuestion = useQuestionDisclosureOpen(questionKeys);
  const revealingQuestion = useQuestionDisclosureOpen(
    questionKeys.filter((key) => revealingQuestions.includes(key)),
  );
  const open =
    items.some((item) =>
      item.operations?.some((ref) => ref.requiresAttention),
    ) ||
    revealingMaterial ||
    revealingQuestion ||
    (manual ?? readingQuestion);
  useLayoutEffect(() => {
    if ((revealingMaterial || revealingQuestion) && manual !== true)
      setOpen(true);
  });
  const { steps } = summarizeWorkProcess(items);
  if (!steps.length || onlyLiveThinking(steps, running)) return null;
  // The approved default process already has its turn disclosure. Show its
  // concrete steps directly; saved compact/standard grouping stays native.
  if (policy.mode === 'detailed')
    return (
      <section
        aria-label="工作步骤"
        className={styles.processDetails}
        data-process-scrollport
      >
        <WorkProcessSteps
          items={items}
          questions={questions}
          running={running}
          runActive={runActive}
          renderMaterial={renderMaterial}
          policy={policy}
        />
      </section>
    );
  if (!grouped || steps.every((step) => step.category === 'question'))
    return (
      <WorkProcessSteps
        items={items}
        questions={questions}
        running={running}
        runActive={runActive}
        renderMaterial={renderMaterial}
        policy={policy}
      />
    );
  const live = [...steps]
    .reverse()
    .find(
      (step) =>
        !step.historicalQuestion &&
        ['started', 'updated'].includes(step.status),
    );
  const preview =
    running && policy.liveProcessDetail
      ? live?.description
      : policy.settledReasoningPreview &&
          steps.every((step) => step.category === 'think')
        ? steps[0]?.description
        : undefined;
  return (
    <section aria-label="工作步骤">
      <DisclosureRow
        icon={stepIcons[steps[0]!.category]}
        title={workProcessTitle(items, running)}
        open={open}
        expandable
        expandOnRowClick
        keepContentWhenOpen
        onToggle={() => setOpen(!open)}
        rowClassName={styles.processHeader}
        titleClassName={styles.processTitle}
        collapsedContent={
          <>
            {keys.map((key) => (
              <span key={key} data-process-control={key} />
            ))}
            {!open && preview ? (
              <>
                <span className={reasoning.separator} aria-hidden />
                <span className={styles.processStepDescription}>{preview}</span>
              </>
            ) : null}
          </>
        }
      >
        <div className={styles.processDetails} data-process-scrollport>
          <WorkProcessSteps
            items={items}
            questions={questions}
            running={running}
            runActive={runActive}
            renderMaterial={renderMaterial}
            policy={policy}
          />
        </div>
      </DisclosureRow>
    </section>
  );
}

function WorkProcessSteps({
  items,
  questions,
  running,
  runActive,
  renderMaterial,
  policy,
}: {
  items: NativeExperienceItem[];
  questions: readonly WorkProcessQuestion[];
  running: boolean;
  runActive: boolean;
  renderMaterial?: (reference: WorkProcessReference) => ReactNode;
  policy: ChatPresentationPolicy;
}) {
  const [materialReveal] = useProcessMaterialReveal();
  const { steps } = summarizeWorkProcess(items);
  if (!steps.length) return null;
  const latestActive = steps.findLast(
    (step) =>
      !step.historicalQuestion && ['started', 'updated'].includes(step.status),
  );
  return (
    <ul className={styles.processSteps} aria-label="工作步骤">
      {steps.map((step) => {
        const subagentCallKind = nativeSubagentCallKind(
          items.find((item) => item.id === step.id && item.kind === 'tool')
            ?.toolName,
        );
        const item = items.find((item) => item.id === step.id);
        const operations = item?.operations ?? [];
        const stepRunning =
          item &&
          (item.kind === 'tool' || item.kind === 'search') &&
          item.id.startsWith('tool:')
            ? runActive && !item.historicalQuestion
            : running && !item?.historicalQuestion;
        const materialized = !!renderMaterial && operations.length > 0;
        const unassigned = step.id.startsWith('operation:')
          ? operations[0]
          : undefined;
        const question = questions.find(
          (question) => step.id === `tool:${question.callId}`,
        );
        const active =
          !step.historicalQuestion &&
          ['started', 'updated'].includes(step.status);
        const pending = active && step.category !== 'plan';
        const status =
          unassigned?.status ??
          (item?.stopped
            ? '已停止'
            : step.status === 'failed'
              ? '未成功'
              : stepRunning && question?.pending && !question.answer
                ? '等待回答'
                : question?.answered
                  ? '已回答'
                  : step.status === 'info'
                    ? '结果未确认'
                    : step.status === 'completed'
                      ? '已完成'
                      : active && !stepRunning
                        ? '结果未确认'
                        : active
                          ? '运行中'
                          : '结果未确认');
        return (
          <li
            key={step.id}
            data-category={step.category}
            data-failed={step.status === 'failed' || undefined}
          >
            {question?.answer ? (
              <UserQuestionReceipt
                elapsedMs={step.elapsedMs}
                messageId={question.answer.id}
                answer={question.answer.answer}
                text={question.answer.text}
                createdAt={question.answer.createdAt}
                status={question.answer.status}
                questions={question.request.questions}
              />
            ) : (
              <WorkProcessStepView
                id={step.id}
                disclosureIds={operations.map(
                  (ref) => `operation:${workProcessReferenceKey(ref)}`,
                )}
                reveal={operations.some(
                  (ref) =>
                    ref.requiresAttention ||
                    workProcessReferenceKey(ref) === materialReveal,
                )}
                icon={
                  <span className={styles.processStepIcon} aria-hidden>
                    {stepIcons[step.category]}
                  </span>
                }
                title={
                  item?.stopped
                    ? `${step.title.split(' · ')[0]} · 已停止`
                    : step.error
                      ? `${step.title.split(' · ')[0]} · ${step.error}`
                      : question
                        ? `提问 · ${question.request.questions[0]?.question ?? step.title}`
                        : subagentCallKind === 'create'
                          ? `创建子智能体${step.input ? ` · ${step.input}` : ''}`
                          : subagentCallKind === 'directory'
                            ? '查看子智能体'
                            : (unassigned?.title ?? step.title)
                }
                status={status}
                elapsedMs={unassigned ? unassigned.elapsedMs : step.elapsedMs}
                running={pending && stepRunning}
                pulse={pending && stepRunning && step.id === latestActive?.id}
                failed={step.status === 'failed' && !item?.stopped}
                stopped={item?.stopped}
                initialOpen={
                  policy.mode === 'verbose' || step.status === 'failed'
                }
                details={
                  question
                    ? question.request.questions.map((item) => ({
                        label: '问题',
                        value: item.question,
                      }))
                    : materialized ||
                        (subagentCallKind === 'create' &&
                          step.status === 'completed')
                      ? []
                      : [
                          ...(step.input
                            ? [{ label: '输入', value: step.input }]
                            : []),
                          ...(step.result
                            ? [
                                {
                                  label:
                                    step.status === 'failed' ? '原因' : '结果',
                                  value: step.result,
                                },
                              ]
                            : []),
                        ]
                }
              >
                {materialized && step.result && (
                  <p data-process-content={`step:${step.id}:receipt`}>
                    {step.status === 'failed' && <strong>原因：</strong>}
                    {step.result}
                  </p>
                )}
                {renderMaterial &&
                  operations.map((reference) => (
                    <WorkProcessDisclosureScope
                      key={workProcessReferenceKey(reference)}
                      id={workProcessReferenceKey(reference)}
                    >
                      {renderMaterial(reference)}
                    </WorkProcessDisclosureScope>
                  ))}
              </WorkProcessStepView>
            )}
          </li>
        );
      })}
    </ul>
  );
}
