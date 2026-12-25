import process from 'node:process';
import { createInterface } from 'node:readline';
import { setImmediate } from 'node:timers';
import { DSH_INSTALLED_DISTRIBUTION } from '../../../../../packages/contracts/src/dsh-distribution.generated.ts';

let seq = 0;
let initializedProvider = '';
let initializedSkills = [];
let runIdentity;
const turns = new Map();
const pendingToolRequests = new Map();

function write(value) {
  if (value.method === 'allrice/tool-call' && runIdentity)
    value.params = { ...value.params, ...runIdentity };
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function respond(id, result) {
  write({ jsonrpc: '2.0', id, result });
}

function notify(method, params) {
  write({ jsonrpc: '2.0', method, params });
}

function event(sessionId, type, data) {
  notify('session.event', {
    sessionId,
    event: { type, seq: seq++, time: Date.now(), data },
  });
}

function assistant(sessionId, turn, text, usageMode = '') {
  const midpoint = Math.max(1, Math.floor(text.length / 2));
  for (const delta of [text.slice(0, midpoint), text.slice(midpoint)]) {
    if (!delta) continue;
    event(sessionId, 'assistant/chunk', {
      turn,
      step: 0,
      chunk: { type: 'text-delta', index: 0, text: delta },
    });
  }
  event(sessionId, 'assistant/message', {
    turn,
    step: 0,
    message: {
      id: `assistant-${seq}`,
      role: 'assistant',
      content:
        usageMode === 'usage-zero-after-delta' ? [] : [{ type: 'text', text }],
      source: { kind: 'model', provider: initializedProvider, model: 'fake' },
    },
    ...(usageMode === 'usage-missing'
      ? {}
      : {
          usage:
            usageMode === 'usage-synthetic-zero'
              ? {
                  inputTokens: 0,
                  cacheReadTokens: 0,
                  cacheWriteTokens: 0,
                  outputTokens: 0,
                }
              : usageMode === 'usage-complete'
                ? {
                    inputTokens: 11,
                    cacheReadTokens: 3,
                    cacheWriteTokens: 2,
                    outputTokens: 5,
                  }
                : usageMode === 'usage-zero-after-delta'
                  ? {
                      inputTokens: 11,
                      cacheReadTokens: 0,
                      cacheWriteTokens: 0,
                      outputTokens: 0,
                    }
                  : { inputTokens: 11, cacheReadTokens: 3, outputTokens: 5 },
        }),
  });
  event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
}

function reasoning(sessionId, turn, step = 0) {
  event(sessionId, 'assistant/chunk', {
    turn,
    step,
    chunk: { type: 'block-start', index: 0, blockType: 'reasoning' },
  });
  event(sessionId, 'assistant/chunk', {
    turn,
    step,
    chunk: { type: 'reasoning-delta', index: 0, text: 'private reasoning' },
  });
  event(sessionId, 'assistant/chunk', {
    turn,
    step,
    chunk: {
      type: 'block-end',
      index: 0,
      block: { kind: 'reasoning', text: 'private reasoning' },
    },
  });
}

const lines = createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (
    typeof frame.id === 'string' &&
    !frame.method &&
    pendingToolRequests.has(frame.id)
  ) {
    const pending = pendingToolRequests.get(frame.id);
    pendingToolRequests.delete(frame.id);
    event(pending.sessionId, 'tool/result', {
      turn: pending.turn,
      step: 1,
      ...(frame.error ? { error: frame.error } : {}),
      message: {
        content: [
          {
            type: 'tool-result',
            toolCallId: pending.callId,
            content: [
              {
                type: 'text',
                text:
                  frame.result?.modelContent ??
                  frame.error?.message ??
                  'tool failed',
              },
            ],
          },
        ],
      },
    });
    assistant(
      pending.sessionId,
      pending.turn,
      frame.error ? pending.failureAnswer : pending.successAnswer,
    );
    notify('session.status', {
      sessionId: pending.sessionId,
      status: 'idle',
    });
    return;
  }
  if (frame.method === 'initialize') {
    initializedProvider = frame.params.provider;
    initializedSkills = frame.params.nativeSkills ?? [];
    respond(frame.id, {
      serverInfo: {
        name: 'deepseek-harness-sdk-runtime',
        version: `${process.env.DSH_DISTRIBUTION_VERSION ?? DSH_INSTALLED_DISTRIBUTION.version}-fake`,
      },
      capabilities: {
        employeeDocumentsSchemaVersion:
          frame.params.employeeDocumentsSchemaVersion ?? 1,
        runAdmission: true,
        mcpModelProjection: frame.params.model !== 'legacy-mcp-projection',
        nativeAccounting: frame.params.model === 'legacy-accounting' ? 0 : 1,
        taskProgress:
          process.env.ALLRICE_PROGRESS_GUARD_ENABLED === '1' &&
          frame.params.model !== 'legacy-progress',
      },
    });
    return;
  }
  // Protocol stub only; real wait/lineage/authority are tested with the native Host.
  if (frame.method === 'run/begin') {
    runIdentity = {
      runId: frame.params.runId,
      nativeSessionId: frame.params.sessionId,
      rootSessionId: frame.params.sessionId,
      parentSessionId: null,
      delegationDepth: 0,
    };
    notify('allrice.run-session', runIdentity);
    respond(frame.id, { bound: true });
    return;
  }
  if (frame.method === 'run/end' || frame.method === 'session/wait') {
    if (frame.method === 'run/end') runIdentity = undefined;
    respond(frame.id, {});
    return;
  }
  if (frame.method === 'shutdown') {
    // Synthetic protocol fixture only: this exercises Worker parsing/ownership,
    // never proves actual SDK shutdown or storage durability.
    process.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: frame.id,
        result: {
          allriceClose: {
            version: 1,
            sdkShutdown: true,
            rootDisposed: true,
            priorFramesFlushed: true,
          },
        },
      })}\n`,
      () => process.exit(0),
    );
    return;
  }
  if (frame.method === 'session/interrupt') {
    respond(frame.id, { interrupted: true });
    notify('session.status', {
      sessionId: frame.params.sessionId,
      status: 'idle',
    });
    return;
  }
  if (frame.method === 'session/compact') {
    respond(frame.id, { compacted: true, compactionId: `compact-${seq++}` });
    return;
  }
  if (frame.method === 'session/projection') {
    respond(frame.id, {
      asOfSeq: seq - 1,
      contextPressure: {
        pressureTokens: 12000,
        projectedTokens: 13516,
        contextWindow: 200000,
      },
    });
    return;
  }
  if (frame.method === 'session/recover') {
    respond(frame.id, { recovered: true, sequence: seq });
    return;
  }
  if (frame.method === 'session/steer') {
    respond(frame.id, { messageId: `steer-${seq++}` });
    return;
  }
  if (frame.method === 'session/close') {
    turns.delete(frame.params.sessionId);
    respond(frame.id, { closed: true });
    return;
  }
  if (frame.method !== 'session/prompt') return;
  const { sessionId, contentBlocks, images = [] } = frame.params;
  const prompt = contentBlocks.map((block) => block.text ?? '').join('');
  const turn = (turns.get(sessionId) ?? 0) + 1;
  turns.set(sessionId, turn);
  const messageId = `user-${seq}`;
  respond(frame.id, { messageId });
  event(sessionId, 'agent/inbox/spliced', {
    target: 'next-turn',
    start: 0,
    inserted: [{ id: messageId, role: 'user', content: [] }],
  });
  notify('session.status', { sessionId, status: 'running' });
  event(sessionId, 'turn/start', { turn });
  event(sessionId, 'request/header', {
    reason: 'initial',
    header: {
      system: 'system-secret-that-must-not-reach-chatflow',
      tools: [{ name: 'secret-tool', inputSchema: { token: 'secret-token' } }],
      config: { provider: initializedProvider, model: 'fake' },
    },
  });
  event(sessionId, 'request/context', {
    provider: initializedProvider,
    model: 'fake',
    contextWindow: 128000,
  });
  if (prompt.includes('progress-proof:')) {
    const mode = prompt.split('progress-proof:')[1].split(/\s/)[0];
    if (mode !== 'before-card')
      notify('session.user-question', {
        sessionId,
        questionId: 'progress-proof',
        ...(mode !== 'connection' ? { progressPauseId: 'trusted-pause' } : {}),
        questions: [
          {
            id: mode === 'connection' ? 'app-connect:test' : 'runtime-progress',
            question: '等我确认后再继续',
            options: [{ label: '继续' }],
          },
        ],
      });
    if (['pending', 'wrong-id', 'connection'].includes(mode))
      notify('session.user-question-pending', {
        sessionId,
        questionId: mode === 'wrong-id' ? 'another-question' : 'progress-proof',
      });
    if (mode === 'new-card')
      notify('session.user-question', {
        sessionId,
        questionId: 'next-progress-proof',
        progressPauseId: 'next-trusted-pause',
        questions: [
          {
            id: 'runtime-progress',
            question: '继续吗？',
            options: [{ label: '继续' }],
          },
        ],
      });
    if (mode === 'answered')
      notify('session.user-question-answered', {
        sessionId,
        questionId: 'progress-proof',
      });
    if (mode === 'new-card' || mode === 'answered') {
      // A delayed old pending receipt cannot resurrect an answered/replaced card.
      notify('session.user-question-pending', {
        sessionId,
        questionId: 'progress-proof',
      });
      event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
      notify('session.status', { sessionId, status: 'idle' });
      return;
    }
    if (mode === 'crash') {
      setImmediate(() => process.kill(process.pid, 'SIGKILL'));
      return;
    }
    event(sessionId, 'turn/end', {
      turn,
      reason: {
        kind: 'error',
        error: {
          code: mode === 'no-provider' ? 'NO_PROVIDER' : 'UNKNOWN',
          message:
            mode === 'pending'
              ? 'opaque error: do not parse'
              : 'task_progress_pending',
        },
      },
    });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (prompt.includes('long-native-question-id')) {
    const callId = 'native:call:'.repeat(40);
    notify('session.user-question', {
      sessionId,
      questionId: `${sessionId}:${callId}`,
      callId,
      durable: true,
      nativeSessionId: sessionId,
      questions: [
        { id: 'q', question: '继续？', options: [{ label: '继续' }] },
      ],
    });
  }
  if (prompt.includes('long-method-confirmation-question')) {
    notify('session.user-question', {
      sessionId,
      questionId: 'long-confirmation',
      questions: [
        {
          id: 'method-preview',
          header: '启用工作方法',
          question: '完整确认内容'.repeat(300),
          multiSelect: false,
          options: [{ label: '确认启用' }, { label: '暂不启用' }],
        },
      ],
    });
  }
  if (prompt.includes('model-wait-progress')) {
    const callId = '00000000-0000-4000-8000-000000000099';
    notify('allrice.modelWait', {
      sessionId: 'other-session',
      callId,
      status: 'started',
    });
    notify('allrice.modelWait', { sessionId, callId, status: 'invalid' });
    notify('allrice.modelWait', { sessionId, callId, status: 'started' });
    notify('allrice.modelWait', { sessionId, callId, status: 'completed' });
  }
  if (prompt.includes('live-attempt-retirement')) {
    let revision = 0;
    const live = (attempt, frame) => {
      const params = {
        sessionId,
        frame: {
          attemptId: `${sessionId}:${attempt}`,
          revision: ++revision,
          ...frame,
        },
      };
      notify('session.assistant-stream', params);
      // Duplicate delivery must not append twice.
      if (frame.type === 'chunk') notify('session.assistant-stream', params);
    };
    for (const [attempt, text] of [
      [1, '失败的半段'],
      [2, '已放弃的半段'],
      [3, '最终回复'],
    ]) {
      live(attempt, { type: 'start', turn, step: 0 });
      live(attempt, {
        type: 'chunk',
        index: 0,
        time: Date.now(),
        chunk: { type: 'text-delta', index: 0, text },
      });
      if (attempt === 3) {
        event(sessionId, 'assistant/message', {
          turn,
          step: 0,
          message: { role: 'assistant', content: [{ type: 'text', text }] },
          usage: { inputTokens: 11, cacheReadTokens: 3, outputTokens: 5 },
        });
      }
      live(attempt, {
        type: 'end',
        index: 1,
        outcome:
          attempt === 2
            ? { kind: 'abandoned' }
            : {
                kind: 'committed',
                eventType:
                  attempt === 1 ? 'assistant/attempt' : 'assistant/message',
                seq,
              },
      });
      live(attempt, {
        type: 'chunk',
        index: 1,
        time: Date.now(),
        chunk: { type: 'text-delta', index: 0, text: '不应出现的迟到片段' },
      });
    }
    event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (prompt.includes('interleaved-progress')) {
    const delta = (step, text) =>
      event(sessionId, 'assistant/chunk', {
        turn,
        step,
        chunk: { type: 'text-delta', index: 0, text },
      });
    const message = (step, text) =>
      event(sessionId, 'assistant/message', {
        turn,
        step,
        message: { role: 'assistant', content: [{ type: 'text', text }] },
        usage: { inputTokens: 11, cacheReadTokens: 3, outputTokens: 5 },
      });
    reasoning(sessionId, turn, 0);
    delta(0, '先检查');
    delta(0, '目录');
    message(0, '先检查目录');
    event(sessionId, 'tool/call', {
      turn,
      step: 0,
      callId: 'progress-tool',
      name: 'read',
      arguments: { path: 'README.md' },
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 0,
      callId: 'progress-tool',
      message: {
        content: [
          { type: 'tool-result', callId: 'progress-tool', content: 'safe' },
        ],
      },
    });
    event(sessionId, 'llm/retry', { turn, step: 1 });
    message(1, '确认入口文件');
    delta(2, '应被替换的半段文字');
    event(sessionId, 'llm/retry', { turn, step: 2 });
    delta(2, '最终');
    delta(2, '总结');
    message(2, '最终总结');
    event(sessionId, 'turn/end', { turn, reason: { kind: 'completed' } });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (prompt.includes('native-file-read-aborted')) {
    event(sessionId, 'turn/end', {
      turn,
      reason: {
        kind: 'aborted',
        reason: { kind: 'hook', reason: 'ALLRICE_FILE_READ_ABORTED' },
      },
    });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (prompt.includes('terminal-model-error:')) {
    const code = prompt.match(/terminal-model-error:([A-Z_]+)/)[1];
    event(sessionId, 'tool/call', {
      turn,
      step: 0,
      callId: 'read-once',
      name: 'read',
      arguments: {},
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 0,
      callId: 'read-once',
      message: { toolCallId: 'read-once', content: [] },
    });
    event(sessionId, 'turn/end', {
      turn,
      reason: {
        kind: 'error',
        error: { code, message: 'synthetic model failure' },
      },
    });
    notify('session.status', { sessionId, status: 'idle' });
    return;
  }
  if (prompt.includes('crash after acknowledgement')) {
    event(sessionId, 'assistant/chunk', {
      turn,
      step: 0,
      chunk: { type: 'text-delta', index: 0, text: 'retained partial output' },
    });
    event(sessionId, 'assistant/message', {
      turn,
      step: 0,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'retained partial output' }],
      },
      usage: { inputTokens: 11, cacheReadTokens: 3, outputTokens: 5 },
    });
    setImmediate(() => process.kill(process.pid, 'SIGKILL'));
    return;
  }
  if (prompt.includes('hang forever')) return;
  let text;
  if (prompt.includes('inspect-skill-directory')) {
    text = JSON.stringify(
      initializedSkills.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
      })),
    );
  } else if (prompt.includes('inspect-images')) {
    text = JSON.stringify({
      count: images.length,
      names: images.map((image) => image.name),
      mediaTypes: images.map((image) => image.mediaType),
    });
  } else if (prompt.trimStart().startsWith('<allrice_tool_result>')) {
    // The continuation must not assume the user received the draft that
    // accompanied a legacy envelope (including a full comparison/report).
    text =
      prompt.includes('was not delivered to the user') &&
      prompt.includes('complete, self-contained answer')
        ? 'tool-finished'
        : 'Only an addendum to the unseen draft.';
  } else if (prompt.includes('use-tool-with-preamble')) {
    text =
      'I will check that now.\n<allrice_tool_call>{"id":"call-1","name":"workspace.file.read","arguments":{"objectId":"00000000-0000-4000-8000-000000000001"}}</allrice_tool_call>';
  } else if (prompt.includes('use-tool-with-postamble')) {
    text =
      '<allrice_tool_call>{"id":"call-1","name":"workspace.file.read","arguments":{"objectId":"00000000-0000-4000-8000-000000000001"}}</allrice_tool_call>I will summarize after the tool returns.';
  } else if (prompt.includes('use-tool')) {
    text =
      '<allrice_tool_call>{"id":"call-1","name":"workspace.file.read","arguments":{"objectId":"00000000-0000-4000-8000-000000000001"}}</allrice_tool_call>';
  } else if (prompt.includes('show-env')) {
    text = JSON.stringify({
      provider: initializedProvider,
      keys: Object.keys(process.env).sort(),
      hasDeepSeek: Boolean(process.env.DEEPSEEK_API_KEY),
      hasOpenAiCompatible: Boolean(process.env.OPENAI_COMPATIBLE_API_KEY),
    });
  } else if (prompt.includes('inspect-mixed-tool-instructions')) {
    text = JSON.stringify({
      nativeLocalAdvertised: prompt.includes(
        'DSH native tools available for this turn: local.fs.list.',
      ),
      bridgedToolsAdvertised: prompt.includes(
        'additional non-native AllRice tools are available',
      ),
      incorrectlyClaimsOnlyBridgedTools: prompt.includes(
        'The only available tools are the AllRice tenant-scoped tools below.',
      ),
    });
  } else if (prompt.includes('think-first')) {
    reasoning(sessionId, turn, 0);
    text = 'visible answer';
  } else if (prompt.includes('native-skill-receipt')) {
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId: 'skill-1',
      name: 'skill',
      arguments: JSON.stringify({ name: 'synthetic-skill' }),
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 1,
      message: {
        content: [
          {
            type: 'tool-result',
            toolCallId: 'skill-1',
            isError: prompt.includes('failed'),
            content: [{ type: 'text', text: 'private skill text' }],
          },
        ],
      },
    });
    text = 'skill task complete';
  } else if (prompt.includes('native-reference-failure:')) {
    const scenario = JSON.parse(
      prompt.split('native-reference-failure:')[1].split('\n')[0],
    );
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId: 'reference-failure-1',
      name: scenario.name,
      arguments: JSON.stringify({ secret: 'private-reference-arguments' }),
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 1,
      error: { name: 'HarnessError', code: scenario.nativeCode },
      message: {
        content: [
          {
            type: 'tool-result',
            toolCallId: 'reference-failure-1',
            isError: scenario.isError,
            content: [{ type: 'text', text: scenario.text }],
          },
        ],
      },
    });
    text = 'reference-failure-finished';
  } else if (prompt.includes('native-result-outcome:')) {
    const outcome = prompt.match(/native-result-outcome:([a-z-]+)/)?.[1];
    reasoning(sessionId, turn, 0);
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId: 'native-result-outcome-1',
      name: 'local_fs_list',
      arguments: JSON.stringify({ secret: 'private-tool-arguments' }),
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 1,
      ...(outcome === 'legacy-error'
        ? {
            error: {
              name: 'TestError',
              code: 'SYNTHETIC_FAILURE',
              message: 'private-error-text',
            },
          }
        : {}),
      message: {
        content: [
          {
            type: 'tool-result',
            toolCallId: 'native-result-outcome-1',
            ...(['failed', 'dns', 'assistant'].includes(outcome)
              ? { isError: true }
              : outcome === 'succeeded'
                ? { isError: false }
                : outcome === 'truthy-string'
                  ? { isError: 'false' }
                  : {}),
            content: [
              {
                type: 'text',
                text:
                  outcome === 'dns'
                    ? 'Error: 域名解析到了非公开网络地址 secret-token'
                    : outcome === 'assistant'
                      ? 'Error: 当前任务没有这个子智能体 secret-token'
                      : 'private-tool-result',
              },
            ],
          },
        ],
      },
    });
    text = 'native-result-outcome-finished';
  } else if (prompt.includes('native-search')) {
    reasoning(sessionId, turn, 0);
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId: 'native-search-1',
      name: 'web_search',
      arguments: JSON.stringify({ queries: ['NVIDIA price'] }),
    });
    event(sessionId, 'tool/result', {
      turn,
      step: 1,
      message: {
        content: [
          {
            type: 'tool-result',
            toolCallId: 'native-search-1',
            content: [{ type: 'text', text: 'search evidence' }],
          },
        ],
      },
    });
    reasoning(sessionId, turn, 2);
    text = 'native-search-finished';
  } else if (prompt.includes('native-local')) {
    reasoning(sessionId, turn, 0);
    const callId = 'native-local-1';
    const requestId = 'broker-native-local-1';
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId,
      name: 'local_fs_list',
      arguments: JSON.stringify({ path: '.', limit: 20 }),
    });
    pendingToolRequests.set(requestId, {
      sessionId,
      turn,
      callId,
      successAnswer: 'native-local-finished',
      failureAnswer: 'native-local-failed',
    });
    write({
      jsonrpc: '2.0',
      id: requestId,
      method: 'allrice/tool-call',
      params: {
        toolCallId: callId,
        name: 'local.fs.list',
        arguments: { path: '.', limit: 20 },
      },
    });
    return;
  } else if (prompt.includes('native-wechat')) {
    reasoning(sessionId, turn, 0);
    const callId = 'native-wechat-1';
    const requestId = 'broker-native-wechat-1';
    event(sessionId, 'tool/call', {
      turn,
      step: 1,
      callId,
      name: 'wechat_article_search',
      arguments: JSON.stringify({ query: 'AllRice', limit: 3 }),
    });
    pendingToolRequests.set(requestId, {
      sessionId,
      turn,
      callId,
      successAnswer: 'native-wechat-finished',
      failureAnswer: 'native-wechat-failed',
    });
    write({
      jsonrpc: '2.0',
      id: requestId,
      method: 'allrice/tool-call',
      params: {
        toolCallId: callId,
        name: 'wechat.article.search',
        arguments: { query: 'AllRice', limit: 3 },
      },
    });
    return;
  } else {
    text = `turn-${turn}`;
  }
  const multiReceipts = prompt.includes('multi-receipts');
  if (multiReceipts)
    assistant(
      sessionId,
      turn,
      text,
      prompt.includes('missing-then') ? 'usage-missing' : 'usage-complete',
    );
  const usageMode = multiReceipts
    ? 'usage-complete'
    : [
        'usage-missing',
        'usage-synthetic-zero',
        'usage-complete',
        'usage-zero-after-delta',
      ].find((mode) => prompt.includes(mode));
  assistant(sessionId, turn, text, usageMode);
  notify('session.status', { sessionId, status: 'idle' });
});
