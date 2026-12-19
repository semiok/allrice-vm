import { readDshToolResult } from '@allrice/contracts/native-runtime';
/** Persist only quiescent user-question boundaries. This does not serialize a
 * JavaScript continuation or restart the original task prompt. */
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session';
import { structuredUserQuestionAnswer } from './allrice-dsh-runtime-compatibility.mjs';
import { deliverDshInput } from './allrice-dsh-inputs.mjs';
import { programQuestionProgress } from './allrice-program-questions.mjs';

for (const type of ['allrice/wait/checkpoint', 'allrice/wait/continued'])
  KNOWN_SESSION_EVENT_TYPES.add(type);

export const applicationConnectedLabel = '已连接，继续任务';
export const applicationCancelLabel = '取消连接';

/** One reading of the app-connect card, for the live tool result and a parked
 * resume alike. Only an explicit "已连接" continues with the connection; a
 * skipped item ({ selected: [] }) or free text confirms nothing (MET-210). */
export function applicationConnectionInstruction(answer) {
  const selected = answer.answers.flatMap((item) => item.selected);
  // r1-exempt(own-text): 提问卡上系统给的“取消连接”选项，不是用户原话
  const canceled = selected.includes(applicationCancelLabel);
  // r1-exempt(own-text): 提问卡上系统给的“已连接，继续任务”选项，不是用户原话
  const connected = selected.includes(applicationConnectedLabel);
  return canceled
    ? '用户取消本次连接。停止等待和重试此连接，继续处理不依赖它的工作。'
    : connected
      ? '先使用 action=status 检查连接状态；只有发现完成后才能调用工具。这不是远程操作批准。'
      : '用户没有确认已完成连接（跳过或另有说明，见 answer）。不要假定连接可用，停止等待此连接，继续处理不依赖它的工作；需要时再请用户连接。';
}

export function pendingNativeWait(agent) {
  const checkpoint = agent.session
    .snapshotEvents()
    .findLast((e) => e.type === 'allrice/wait/checkpoint');
  if (!checkpoint) return null;
  if (
    agent.session
      .snapshotEvents()
      .some(
        (e) => e.seq > checkpoint.seq && e.type === 'allrice/wait/continued',
      )
  )
    return null;
  return { ...checkpoint.data, sequence: checkpoint.seq };
}

export async function checkpointNativeQuestion(server, sessionId, questionId) {
  const record = server.requireRoot(sessionId);
  const question = server.pendingUserQuestions.get(sessionId);
  if (!record || !question || question.questionId !== questionId) return null;
  const agent = record.agent;
  const runId = server.runAdmission?.attribute({
    nativeSessionId: sessionId,
  }).runId;
  const current = () => {
    if (
      server.detaching !== undefined ||
      !server.isRootCurrent(record, sessionId) ||
      server.pendingUserQuestions.get(sessionId) !== question ||
      question.inputDeliveries?.size
    )
      return false;
    server.runAdmission?.accepting(runId);
    return true;
  };
  const canPark = () => {
    if (!current()) return false;
    // Native dispose clears inbox. Keep the live question when this Run has
    // admitted a child, or a recovered root still owns unconsumed child input.
    if (server.runAdmission?.hasAdmittedChild(runId)) return false;
    if (
      [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(
        ({ source }) =>
          (source?.kind === 'subagent-settled' ||
            source?.kind === 'agent-message') &&
          source.senderSessionId !== agent.id,
      )
    )
      return false;
    // Another agent/tool may still be doing real work. Never interrupt it just
    // because the root is asking a question.
    if (server.ctx.agents.list().some((a) => a !== agent)) return false;
    const open = new Map();
    for (const e of agent.session.snapshotEvents()) {
      if (e.type === 'tool/call') open.set(e.data.callId, e.data.name);
      if (e.type === 'tool/result') {
        const b = readDshToolResult(e.data.message);
        open.delete(
          b?.toolCallId ?? e.data.message?.toolCallId ?? e.data.message?.callId,
        );
      }
    }
    if (
      open.size > 1 ||
      [...open.values()].some(
        (name) =>
          name !== 'ask_user_question' &&
          !(
            name === 'cloud_mcp_call' &&
            server.managedConnectionWaits?.has(sessionId) &&
            question.questions.length === 1 &&
            /^app-connect:[a-f0-9-]{36}$/.test(question.questions[0].id)
          ),
      )
    )
      return false;
    return true;
  };
  if (!canPark()) return null;
  // Registry absence is only a fast rejection check. Public DSH wait also
  // joins creation, disposal and delivery already in flight, never the blocked root.
  await server.ctx.subagents?.waitForTreeWork(agent);
  if (!canPark()) return null;
  await server.taskProgress?.flush();
  await Promise.allSettled(question.inputDeliveries ?? []);
  await server.runAdmission?.authorizeInput(runId);
  // A user answer can race the preceding flush.
  if (!canPark()) return null;
  const turn = agent.session
    .snapshotEvents()
    .findLast((e) => e.type === 'turn/start')?.data.turn;
  if (turn === undefined) return null;
  const data = {
    sessionId,
    questionId,
    turnId: `${sessionId}:turn:${turn}`,
    questions: question.questions,
  };
  agent.session.append('allrice/wait/checkpoint', data);
  await server.ctx.sessions.flush(agent.session);
  await server.runAdmission?.authorizeInput(runId);
  // No await between the final identity check and cancel. The only interrupted
  // callback is this non-executing question; its answer is stored on recovery.
  if (!canPark()) return null;
  agent.cancel({ kind: 'user' }, { keepInbox: true });
  await agent.whenIdle();
  await server.taskProgress?.flush();
  // A program question can suspend the root's accounting iterator. Its full
  // receipt drain is finite only after cancel/idle, never before that boundary.
  await server.nativeAccounting?.flush();
  await server.runAdmission?.authorizeInput(runId);
  await server.ctx.sessions.flush(agent.session);
  return pendingNativeWait(agent);
}

function progressWaitCaller(server, agent, progress) {
  const caller = server.runAdmission?.attribute({
    nativeSessionId: agent.id,
  }) ?? {
    nativeSessionId: agent.id,
  };
  if (progress.runId !== caller.runId) throw Error('task_progress_stale_pause');
  return caller;
}

export async function answerNativeWait(server, params) {
  const record = await server.ensureRoot(params.sessionId, {
    resumeOnly: true,
  });
  const agent = record.agent;
  const wait = pendingNativeWait(agent);
  if (
    !wait ||
    agent.status !== 'idle' ||
    wait.questionId !== params.questionId ||
    wait.turnId !== params.turnId
  )
    throw Error('NATIVE_WAIT_CHANGED');
  const answer = structuredUserQuestionAnswer(wait, params.text);
  if (!answer) throw Error('QUESTION_ANSWER_REQUIRED');
  const progress = programQuestionProgress(wait.questionId);
  if (progress) {
    if (!server.progressBridge) throw Error('task_progress_disabled');
    const status = await server.progressBridge({
      action: 'check',
      ...progressWaitCaller(server, agent, progress),
    });
    server.assertRoot(record, params.sessionId);
    if (!status.paused || status.pauseId !== progress.pauseId)
      throw Error('task_progress_stale_pause');
  }
  // Use the existing persisted typed-input proof and digest. It resolves this
  // checkpoint, without dispatching a model or treating an answer as approval.
  let resolved;
  const proof = await deliverDshInput(
    {
      agent,
      sessionId: params.sessionId,
      pendingQuestion: {
        ...wait,
        resolve: (value) => {
          resolved = value;
        },
      },
      isCurrent: () =>
        server.detaching === undefined &&
        server.isRootCurrent(record, params.sessionId) &&
        pendingNativeWait(agent)?.questionId === wait.questionId &&
        agent.status === 'idle',
      flush: () => server.ctx.sessions.flush(agent.session),
      notify: () =>
        server.userQuestionNotify({
          sessionId: params.sessionId,
          questionId: wait.questionId,
          answered: true,
        }),
      suspended: true,
    },
    { ...params, kind: 'ask_user' },
  );
  if (proof.status !== 'adopted') throw Error('INPUT_OUTCOME_UNKNOWN');
  return {
    proof,
    // A new native turn continues its persisted conversation, never the task's
    // original prompt. No pending side-effect callback is reconstructed.
    prompt: `Continue the existing task after this persisted user question. Prior completed operations remain completed. This answer is not action approval.\nQuestion: ${JSON.stringify(wait.questions)}\nAnswer: ${JSON.stringify(resolved ?? answer)}${wait.questions.some((q) => q.id.startsWith('app-connect:')) ? `\nInstruction: ${applicationConnectionInstruction(resolved ?? answer)}` : ''}`,
  };
}

export async function continueNativeWait(server, params) {
  const record = await server.ensureRoot(params.sessionId, {
    resumeOnly: true,
  });
  const agent = record.agent;
  const wait = pendingNativeWait(agent);
  if (
    !wait ||
    wait.questionId !== params.questionId ||
    wait.turnId !== params.turnId ||
    agent.status !== 'idle'
  )
    throw Error('NATIVE_WAIT_CHANGED');
  const answered = await answerNativeWait(server, params);
  server.assertRoot(record, params.sessionId);
  const progress = programQuestionProgress(wait.questionId);
  if (progress) {
    const chosen = structuredUserQuestionAnswer(wait, params.text).answers.find(
      (a) => a.id === 'runtime-progress',
    );
    // A skipped item ({ selected: [] }) does not agree to continue.
    const cancel =
      (!chosen?.selected?.length && !chosen?.custom?.trim()) ||
      chosen?.selected?.includes('取消任务');
    if (
      !cancel &&
      !chosen?.selected?.includes('重新检查后继续') &&
      !chosen?.custom?.trim()
    )
      throw Error('task_progress_answer_required');
    await server.progressBridge({
      action: 'decide',
      ...progressWaitCaller(server, agent, progress),
      pauseId: progress.pauseId,
      decision: cancel ? 'cancel' : 'continue',
    });
    server.assertRoot(record, params.sessionId);
    if (cancel) throw Error('task_progress_canceled');
  }
  // Persist dispatch intent first. Losing its ACK is outcome unknown; a later
  // Worker must not resend this continuation and execute its tools twice.
  server.assertRoot(record, params.sessionId);
  agent.session.append('allrice/wait/continued', {
    questionId: wait.questionId,
    inputId: params.inputId,
  });
  await server.ctx.sessions.flush(agent.session);
  server.assertRoot(record, params.sessionId);
  return server.prompt({
    sessionId: params.sessionId,
    contentBlocks: [{ type: 'text', text: answered.prompt }],
  });
}
