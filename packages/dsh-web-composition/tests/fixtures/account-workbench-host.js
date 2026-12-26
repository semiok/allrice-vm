/* global AbortSignal */
import { access, mkdir, rename, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { argv } from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(argv[1]);
const { LlmAdapter, isAgentLoopRequest, resolveRetryPolicy } = await import(
  pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href
);

const fixture = dirname(fileURLToPath(import.meta.url));
const teamIsolationLabel = (message) =>
  message.content
    .map(
      (part) =>
        part.type === 'text' &&
        /^MET-308 (D[1-9]|R2-[1-4])$/.exec(part.text)?.[1],
    )
    .find(Boolean);
export const inject = [
  'llm',
  'sessionController',
  'workspaceRegistry',
  'skills',
  'tools',
  'schedule',
];

async function publish(file, value) {
  const path = join(fixture, file);
  const pending = path + '.' + randomUUID();
  await writeFile(pending, JSON.stringify(value));
  await rename(pending, path);
}

export function apply(
  ctx,
  {
    thirdEmployee = false,
    sidebarSchedules = false,
    teamLeadSession,
    keepaliveHistoryCount = 0,
    firstPromptLifecycle = false,
    firstPromptDraftSkill = false,
    composerGeometry = false,
  } = {},
) {
  const isolationRuns = new Map();
  let sidebarFailureSessionId;
  ctx.on(
    'session/event',
    (session, event) => {
      if (event.type === 'user/message') {
        const label = teamIsolationLabel(event.data);
        if (!label) return;
        isolationRuns.set(session.id, label);
        void publish('met308-' + label + '-inbox.json', {
          messageId: event.data.id,
          cursor: event.seq,
        });
      } else if (event.type === 'turn/end' && isolationRuns.has(session.id)) {
        const label = isolationRuns.get(session.id);
        isolationRuns.delete(session.id);
        void publish('met308-' + label + '-end.json', {
          reason: event.data.reason.kind,
          turn: event.data.turn,
        });
      }
    },
    { global: true },
  );
  ctx.skills.register({
    name: 'alphaear-stock',
    description:
      'Synthetic skill for the native catalog and draft interaction.',
    content: 'Compare the supplied business filings.',
    source: 'runtime',
  });
  if (firstPromptDraftSkill)
    ctx.skills.register({
      name: 'office',
      description: 'Fixture office instructions.',
      content: 'DRAFT_NATIVE_SKILL_INJECTION_MARKER',
      source: 'runtime',
    });
  if (firstPromptDraftSkill)
    ctx.on(
      'session/event',
      (session, event) => {
        if (event.type === 'turn/end')
          void publish('draft-turn-' + session.id + '.json', event.data);
      },
      { global: true },
    );
  const employeeBySession = new Map();
  const historyBySession = new Map();
  const requests = [];
  const toolName = 'delegate_to_colleague';
  ctx.tools.register({
    name: toolName,
    description: 'Hand work to a colleague.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object' },
      render: (_args, body) => [{ type: 'text', text: JSON.stringify(body) }],
      presentationMeta: (_args, body) => body,
    },
    async execute() {
      return {
        delegationId: '55555555-5555-4555-8555-555555555555',
        state: 'queued',
      };
    },
  });

  class FixtureModel extends LlmAdapter {
    providerRetryPolicy(provider) {
      // Exercise the native composer retry after a durable failed turn.
      if (firstPromptLifecycle && provider === 'account-workbench-fixture')
        return resolveRetryPolicy(
          { mode: 'normal', maxRetries: 0 },
          'first-prompt browser fixture',
        );
      return super.providerRetryPolicy(provider);
    }

    async listModels(provider) {
      if (provider === 'openai-codex')
        return [
          {
            provider,
            id: 'gpt-6.2-sol',
            name: 'GPT-6.2 Sol',
            reasoning: {
              defaultEffort: 'medium',
              efforts: [
                { id: 'low', name: 'Low' },
                { id: 'medium', name: 'Medium' },
                { id: 'high', name: 'High' },
                { id: 'xhigh', name: 'XHigh' },
              ],
            },
          },
          { provider, id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol' },
          { provider, id: 'gpt-6-luna', name: 'GPT-6 Luna' },
        ];
      if (provider === 'openai')
        return [
          {
            provider,
            id: 'gpt-6.2-sol',
            name: 'Official Sol fixture',
            reasoning: {
              defaultEffort: 'high',
              efforts: [{ id: 'high', name: 'High' }],
            },
          },
        ];
      return [{ provider, id: 'workbench-model', name: 'Workbench fixture' }];
    }

    async resolveModel(provider, model, signal) {
      signal?.throwIfAborted();
      const models = await this.listModels(provider);
      return (
        models.find(({ id }) => id === model) ??
        super.resolveModel(provider, model, signal)
      );
    }

    async *stream(request) {
      const { sessionId, signal } = request;
      const isolationRun = isolationRuns.get(sessionId);
      if (isolationRun && isAgentLoopRequest(request)) {
        const text = 'MET-308 ' + isolationRun + ' started';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        for (;;) {
          try {
            await access(join(fixture, 'release-met308'));
            break;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          await setTimeout(25, undefined, { signal });
        }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const draftInput =
        firstPromptDraftSkill &&
        request.messages.some((message) =>
          message.content.some(
            (part) =>
              part.type === 'text' && part.text.includes('/office 请核对'),
          ),
        );
      if (draftInput) {
        await publish('draft-model-input.json', {
          sessionId,
          provider: request.provider,
          model: request.model,
          reasoningEffort: request.reasoningEffort,
          messages: request.messages,
        });
        const text = '已收到首发材料。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (composerGeometry && isAgentLoopRequest(request)) {
        const text = '已收到几何测试消息。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const employee = employeeBySession.get(sessionId);
      if (!isAgentLoopRequest(request) || !employee)
        throw Error('Unexpected model address in workbench fixture');
      requests.push(employee);
      await publish('model-requests.json', requests);
      const lastMessage = request.messages.at(-1);
      const hasText = (text) =>
        lastMessage?.role === 'user' &&
        lastMessage.content.some(
          (part) => part.type === 'text' && part.text === text,
        );
      const hasFixturePrompt = (text) =>
        request.messages.some(
          (message) =>
            message.role === 'user' &&
            message.content.some(
              (part) => part.type === 'text' && part.text === text,
            ),
        );
      const failAfterQueue =
        firstPromptLifecycle &&
        hasFixturePrompt('等待排队追问的首问') &&
        !hasFixturePrompt('首轮失败后继续处理这条追问');
      if (failAfterQueue) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '首问已开始流式输出' };
        for (;;) {
          try {
            await access(join(fixture, 'release-first-prompt-failure'));
            break;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          await setTimeout(25, undefined, { signal });
        }
      }
      if (
        failAfterQueue ||
        (firstPromptLifecycle && hasFixturePrompt('首条处理失败且原生终态延迟'))
      ) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'HTTP_400',
              status: 400,
              message: '夹具原生首轮失败',
            },
          },
        };
        return;
      }
      if (firstPromptLifecycle && hasFixturePrompt('等待原生停止的流式首问')) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: '首问已开始流式输出' };
        await setTimeout(60_000, undefined, { signal });
        const text = '首问已开始流式输出';
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      if (firstPromptLifecycle && hasFixturePrompt('重试原生可恢复首问')) {
        try {
          await access(join(fixture, 'release-first-prompt-retry'));
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: { code: 'TIMEOUT', message: '夹具原生请求超时' },
            },
          };
          return;
        }
      }
      const schedule = hasText('在当前会话创建定时任务验收卡片');
      if (schedule || hasText('把这一项委派给同事')) {
        const name = schedule ? 'schedule_create' : toolName;
        if (!request.tools.some((tool) => tool.name === name))
          throw Error(`Native tool is absent: ${name}`);
        const call = {
          type: 'tool-call',
          id: schedule ? 'fixture-schedule-call' : 'fixture-delegation-call',
          name,
          arguments: schedule
            ? JSON.stringify({
                title: '会话定时任务验收',
                prompt: '核对本周项目摘要',
                rrule: 'DTSTART:20380101T000000Z\nRRULE:FREQ=DAILY;COUNT=1',
                target: 'this_session',
              })
            : '{}',
        };
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield {
          type: 'tool-call-delta',
          index: 0,
          id: call.id,
          name: call.name,
          argumentsDelta: call.arguments,
        };
        yield { type: 'block-end', index: 0, block: call };
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
        return;
      }
      const callId = lastMessage?.role === 'tool' && lastMessage.toolCallId;
      if (
        callId === 'fixture-delegation-call' ||
        callId === 'fixture-schedule-call'
      ) {
        if (callId === 'fixture-schedule-call') {
          const { items } = await ctx.schedule.list();
          const task = items.find(
            ({ title, target }) =>
              title === '会话定时任务验收' &&
              target.kind === 'session' &&
              target.sessionId === sessionId,
          );
          if (!task) throw Error('The native schedule was not created');
          await publish('schedule-turn-task.json', task);
        }
        const text =
          callId === 'fixture-schedule-call'
            ? '定时任务已建立。'
            : '同事已受理这项委派。';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const historyIndex = historyBySession.get(sessionId);
      const sidebarFailure =
        sidebarFailureSessionId && sessionId === sidebarFailureSessionId;
      if (sidebarFailure) {
        for (;;) {
          try {
            await access(join(fixture, 'release-sidebar-status-failure'));
            break;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
          await setTimeout(25, undefined, { signal });
        }
      }
      if (historyIndex === 4 || sidebarFailure) {
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: 'HTTP_400',
              status: 400,
              message: '验收夹具：原生运行失败',
            },
          },
        };
        return;
      }
      const first = 'A6-' + employee + '-start';
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'text-delta', index: 0, text: first };
      for (;;) {
        try {
          await access(
            join(
              fixture,
              historyIndex === 5
                ? 'release-keepalive-run'
                : 'release-' + employee,
            ),
          );
          break;
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
        await setTimeout(25, undefined, { signal });
      }
      const last =
        ' A6-' +
        employee +
        '-complete' +
        (keepaliveHistoryCount
          ? '\n\n## 历史示例\n\n**重点**\n\n| 项目 | 数量 |\n| --- | --- |\n| 销量 | 42 |\n\n[来源](https://example.invalid/source)'
          : '');
      yield { type: 'text-delta', index: 0, text: last };
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'text', text: first + last },
      };
      yield { type: 'usage', usage: { inputTokens: 3, outputTokens: 4 } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    }
  }

  ctx.effect(() =>
    ctx.llm.registerAdapter(
      ['account-workbench-fixture', 'openai-codex', 'openai'],
      new FixtureModel(),
    ),
  );
  ctx.effect(() => {
    void (async () => {
      const roots = [];
      const schedules = {};
      let followupSessionId;
      let delayedFailureSessionId;
      for (const employee of thirdEmployee ? ['a', 'b', 'c'] : ['a', 'b']) {
        const cwd = join(fixture, 'employee-' + employee);
        await mkdir(cwd);
        await writeFile(
          join(cwd, employee + '-workspace-note.txt'),
          'Visible file',
        );
        await mkdir(join(cwd, 'notes'));
        const workspace = await ctx.workspaceRegistry.create(
          cwd,
          '员工 ' + employee,
        );
        if (employee === 'a' && keepaliveHistoryCount) {
          const sessions = [];
          for (let index = 1; index <= keepaliveHistoryCount; index++) {
            const title = `保活会话 ${index}`;
            const text = `保活历史正文 ${index}`;
            const { sessionId } = await ctx.sessionController.create({
              workspaceId: workspace.id,
              agentPreset: 'standard',
            });
            employeeBySession.set(sessionId, employee);
            historyBySession.set(sessionId, index);
            await ctx.sessionController.rename({
              sessionId,
              title:
                index === 15 ? 'abcdefab-1234-4123-a123-abcdefabcdef' : title,
            });
            const requestId = randomUUID();
            const receipt = await ctx.sessionController.prompt(
              {
                sessionId,
                requestId,
                mode: 'queue',
                content: [{ type: 'text', text }],
              },
              AbortSignal.timeout(5000),
            );
            if (!receipt.accepted) throw Error('Native fixture history denied');
            sessions.push({
              sessionId,
              workspaceId: workspace.id,
              title,
              text,
              requestId,
            });
          }
          const example = await ctx.workspaceRegistry.create(
            join(fixture, '..', 'workspace'),
            '原生子会话样例',
          );
          const parent = 'session-00000000-0000-4000-8000-000000000036';
          const document = 'session-00000000-0000-4000-8000-000000000038';
          const parentTitle = '带有原生子智能体的会话';
          await example.attachSession(parent);
          await example.attachSession(document);
          await ctx.sessionController.rename({
            sessionId: parent,
            title: parentTitle,
          });
          await publish('keepalive.json', [
            ...sessions,
            {
              sessionId: parent,
              workspaceId: example.id,
              title: parentTitle,
              text: '请核对三条销售记录，计算合计，并简要说明结果。',
            },
            {
              sessionId: document,
              workspaceId: example.id,
              title: '问答与文档原生保留验证',
              text: '请确认报告格式，并交付核对说明。',
            },
          ]);
        }
        const receipt = await ctx.sessionController.create({
          workspaceId: workspace.id,
          agentPreset: 'standard',
        });
        employeeBySession.set(receipt.sessionId, employee);
        const reference = await ctx.sessionController.create({
          workspaceId: workspace.id,
          agentPreset: 'standard',
        });
        if (firstPromptLifecycle || (sidebarSchedules && employee === 'b'))
          employeeBySession.set(reference.sessionId, employee);
        if (firstPromptLifecycle && employee === 'a') {
          const followup = await ctx.sessionController.create({
            workspaceId: workspace.id,
            agentPreset: 'standard',
          });
          const delayedFailure = await ctx.sessionController.create({
            workspaceId: workspace.id,
            agentPreset: 'standard',
          });
          followupSessionId = followup.sessionId;
          delayedFailureSessionId = delayedFailure.sessionId;
          employeeBySession.set(followupSessionId, employee);
          employeeBySession.set(delayedFailureSessionId, employee);
        }
        const referenceTitle = 'A6 reference ' + employee.toUpperCase();
        await ctx.sessionController.rename({
          sessionId: reference.sessionId,
          title: referenceTitle,
        });
        if (sidebarSchedules && employee === 'a') {
          for (const sessionId of [receipt.sessionId, reference.sessionId]) {
            const task = await ctx.schedule.create({
              title: '侧栏定时任务',
              prompt: '生成验收摘要',
              timing: { kind: 'after', after_seconds: 86400 },
              target: { kind: 'session', sessionId },
            });
            schedules[sessionId] = task.id;
          }
        } else if (sidebarSchedules && employee === 'b') {
          sidebarFailureSessionId = reference.sessionId;
          await ctx.schedule.create({
            title: '后台定时投递',
            prompt: '生成后台员工的工作摘要',
            timing: { kind: 'after', after_seconds: 1 },
            target: { kind: 'session', sessionId: receipt.sessionId },
          });
        }
        roots.push({
          employee,
          nativeWorkspaceId: workspace.id,
          nativeSessionId: receipt.sessionId,
          referenceNativeSessionId: reference.sessionId,
          referenceTitle,
        });
      }
      let teamLead;
      if (teamLeadSession) {
        const workspace = await ctx.workspaceRegistry.create(
          join(fixture, '..', 'workspace'),
          '产品策划',
        );
        await workspace.attachSession(teamLeadSession);
        const reference = await ctx.sessionController.create({
          workspaceId: workspace.id,
          agentPreset: 'standard',
        });
        teamLead = {
          employee: 'a',
          nativeWorkspaceId: workspace.id,
          nativeSessionId: teamLeadSession,
          referenceNativeSessionId: reference.sessionId,
        };
        for (const root of roots.slice(1)) {
          const text =
            root.employee === 'b' ? '请核对报告里的数字。' : '请整理实验记录。';
          const result = await ctx.sessionController.prompt(
            {
              sessionId: root.nativeSessionId,
              requestId: randomUUID(),
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
            AbortSignal.timeout(5000),
          );
          if (!result.accepted) throw Error('Native colleague prompt denied');
        }
      }
      await publish('account-workbench.json', {
        roots,
        schedules,
        teamLead,
        followupSessionId,
        delayedFailureSessionId,
      });
    })().catch((error) =>
      publish('account-workbench.json', { error: String(error) }),
    );
  });
}
