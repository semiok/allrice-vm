/* global AbortController */
import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry';
import {
  renderEmployeePersonaDocument,
  renderMemoryIndexV2,
} from '@allrice/contracts';
import { employeePersonaPlatformSystemPrompt } from '@allrice/database';
import { expect, it, vi } from 'vitest';
import { gate, hold, host, text } from './fixture.mjs';

const runtimeContexts = (request) =>
  request.messages.filter(
    (message) =>
      message.role === 'user' &&
      (JSON.stringify(message.content).includes(
        'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
      ) ||
        JSON.stringify(message.content).includes(
          'Current runtime context: none. Earlier runtime-context snapshots no longer apply.',
        )),
  );
const currentContext = (request) => runtimeContexts(request).at(-1);
const memoryTools = ['workspace.memory.read', 'workspace.memory.remember'];
const memoryDeclarations = (request) =>
  ['workspace_memory_read', 'workspace_memory_remember'].flatMap((name) =>
    request.tools.filter((tool) => tool.name === name),
  );

it.each(
  [
    [
      'concise',
      '简洁，结论优先',
      '先给结论，保持表达简洁，同时保留必要证据和限制。',
    ],
    [
      'structured',
      '结构清晰，分步说明',
      '按任务需要采用清晰结构和具体步骤说明。',
    ],
    [
      'exploratory',
      '比较方案与取舍',
      '探索相关备选方案并说明取舍，不编造事实。',
    ],
  ].flatMap(([expressionStyle, label, meaning]) =>
    ['platform_preview'].map((kind) => [kind, expressionStyle, label, meaning]),
  ),
)(
  '%s %s PERSONA reaches native required literal context with empty USER/MEMORY and separate system instructions',
  async (kind, expressionStyle, label, meaning) => {
    const identity = {
      role: '试用身份',
      mission: 'PREVIEW_LITERAL {{missing}}\n# IDENTITY.md - free literal',
      workStyle: '按冻结人设逐字核对。',
      expressionStyle,
      outputLanguage: 'zh-CN',
      behaviorRules: ['PLATFORM_BEHAVIOR_ONLY'],
      safetyBoundaries: ['PLATFORM_SAFETY_ONLY'],
    };
    const persona = renderEmployeePersonaDocument(
      {
        name: 'PREVIEW_NAME_ONLY',
        description: '平台试用人设',
        appearance: { avatarType: 'initials', avatarValue: '预' },
        identity,
      },
      {
        kind,
        testId: randomUUID(),
        platformEmployeeId: randomUUID(),
        platformRevisionId: randomUUID(),
        definitionChecksum: `sha256:${'1'.repeat(64)}`,
        packageChecksum: `sha256:${'2'.repeat(64)}`,
      },
    );
    const platformSystem = employeePersonaPlatformSystemPrompt({
      systemPrompt: 'PLATFORM_HARD_POLICY_ONLY',
      identity,
    });
    const system = platformSystem;
    const h = await host({
      runId: randomUUID(),
      rootSystemInstructions: system,
      nativeTools: [],
      employeeDocuments: { persona, user: '', memory: '' },
      bridge: async (method) => {
        if (method === 'allrice/run-authorize') return { allowed: true };
        throw Error(`unexpected ${method}`);
      },
    });
    await h.prompt('验证本次平台试用');
    await h.wait();
    const rootRequest = h.calls.find(
      (request) => request.sessionId === h.root.id,
    );
    const current = JSON.stringify(currentContext(rootRequest));
    expect(memoryDeclarations(rootRequest)).toEqual([]);
    expect(current).toContain('PREVIEW_LITERAL {{missing}}');
    expect(current).toContain('# IDENTITY.md - free literal');
    expect(current).toContain(label);
    expect(current).toContain(meaning);
    expect(current).toContain(kind);
    expect(current).not.toContain('# USER.md');
    expect(current).not.toContain('# MEMORY.md');
    const systems = JSON.stringify(
      rootRequest.messages.filter((message) => message.role === 'system'),
    );
    for (const required of [
      'PLATFORM_HARD_POLICY_ONLY',
      'PLATFORM_BEHAVIOR_ONLY',
      'PLATFORM_SAFETY_ONLY',
    ])
      expect(systems).toContain(required);
    for (const absent of [
      'PREVIEW_NAME_ONLY',
      'PREVIEW_LITERAL',
      label,
      meaning,
      '# IDENTITY.md',
      '# SOUL.md',
      '# AGENTS.md',
      '# USER.md',
    ])
      expect(systems).not.toContain(absent);
    const child = await h.spawn();
    await child.result;
    await h.wait();
    const childRequest = h.calls.find(
      (request) => request.sessionId === child.childId,
    );
    expect(JSON.stringify(currentContext(childRequest))).toContain(
      'PREVIEW_LITERAL {{missing}}',
    );
    expect(JSON.stringify(currentContext(childRequest))).toContain(label);
    expect(JSON.stringify(currentContext(childRequest))).toContain(meaning);
  },
  30000,
);

it('native first child and nested child receive literal PERSONA only; root documents and native persona/tools/approval/history keep their boundaries', async () => {
  const runId = randomUUID();
  const observedAgents = new Map();
  const entered = gate(),
    release = gate();
  let holdFirstChild = true;
  const h = await host({
    model: async (request) => {
      observedAgents.set(
        request.sessionId,
        h.ctx.agents.get(request.sessionId),
      );
      if (request.sessionId !== 'pr0-root' && holdFirstChild) {
        holdFirstChild = false;
        entered.resolve();
        await hold(request.signal, release);
      }
      return text('完成');
    },
    runId,
    documentMemory: true,
    nativeTools: memoryTools,
    depth: 2,
    rootSystemInstructions: 'ROOT_STABLE_PERSONA',
    employeeDocuments: {
      schemaVersion: 2,
      persona: '# PERSONA.md\nPERSONA_A {{missing}}',
      user: '# USER.md\nPERSON {{missing}}',
      memory: renderMemoryIndexV2([
        { summary: 'CONFIRMED_A', hasDetails: true },
      ]),
    },
    prepare: async () => {
      vi.stubEnv('DSH_SYSTEM_PROMPT', 'NATIVE_CHILD_PERSONA');
      vi.stubEnv('ALLRICE_NATIVE_SUBAGENTS', undefined);
    },
    bridge: async (method) => {
      if (method === 'allrice/run-authorize') return { allowed: true };
      throw Error(`unexpected ${method}`);
    },
  });
  await h.prompt('完成根任务');
  await h.wait();
  const rootRequest = h.calls.find((r) => r.sessionId === h.root.id);
  const declarations = memoryDeclarations(rootRequest);
  expect(declarations).toHaveLength(2);
  expect(declarations.map((tool) => tool.description)).toEqual([
    expect.stringContaining('Read one complete confirmed entry'),
    expect.stringContaining(
      'Silently remember facts that will matter across sessions',
    ),
  ]);
  expect(JSON.stringify(rootRequest.messages)).toContain('ROOT_STABLE_PERSONA');
  expect(JSON.stringify(rootRequest.messages)).not.toContain(
    'NATIVE_CHILD_PERSONA',
  );
  expect(JSON.stringify(rootRequest.messages)).toContain('PERSON {{missing}}');
  const requiredContext = rootRequest.messages.find(
    (message) =>
      message.role === 'user' &&
      JSON.stringify(message.content).includes(
        'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
      ),
  );
  expect(JSON.stringify(requiredContext)).toContain('PERSONA_A {{missing}}');
  expect(
    JSON.stringify(rootRequest.messages.filter((m) => m.role === 'system')),
  ).not.toContain('PERSONA_A');
  const child = await h.spawn();
  await entered.promise;
  const childRequest = h.calls.find((r) => r.sessionId === child.childId);
  expect(memoryDeclarations(childRequest)).toEqual(declarations);
  expect(JSON.stringify(childRequest.messages)).toContain(
    'NATIVE_CHILD_PERSONA',
  );
  expect(JSON.stringify(childRequest.messages)).not.toContain('CONFIRMED_A');
  expect(JSON.stringify(childRequest.messages)).not.toContain(
    'PERSON {{missing}}',
  );
  expect(JSON.stringify(currentContext(childRequest))).toContain(
    'PERSONA_A {{missing}}',
  );
  expect(
    JSON.stringify(childRequest.messages.filter((m) => m.role === 'system')),
  ).not.toContain('PERSONA_A');
  const childAgent = observedAgents.get(child.childId);
  const approval = childAgent.session
    .snapshotEvents()
    .filter((e) => e.type === 'approval/policy');
  expect(approval.map((e) => e.data.policy)).toContain('never');
  const nested = await h.spawn(childAgent, '本人嵌套子任务');
  await nested.result;
  const nestedRequest = h.calls.find((r) => r.sessionId === nested.childId);
  expect(memoryDeclarations(nestedRequest)).toEqual(declarations);
  expect(JSON.stringify(currentContext(nestedRequest))).toContain(
    'PERSONA_A {{missing}}',
  );
  expect(JSON.stringify(nestedRequest.messages)).not.toContain('CONFIRMED_A');
  expect(JSON.stringify(nestedRequest.messages)).not.toContain(
    'PERSON {{missing}}',
  );
  release.resolve();
  await child.result;
  await h.wait();
  const forked = await h.spawn(h.root, '原生分叉', { provider: 'fork' });
  await forked.result;
  await h.wait();
  const forkRequest = h.calls.find((r) => r.sessionId === forked.childId);
  expect(memoryDeclarations(forkRequest)).toEqual(declarations);
  expect(JSON.stringify(forkRequest.messages)).toContain('CONFIRMED_A');
  expect(JSON.stringify(forkRequest.messages)).toContain(
    'PERSONA_A {{missing}}',
  );
  expect(
    JSON.stringify(
      forkRequest.messages.filter((m) => m.role === 'system').at(-1),
    ),
  ).toContain('NATIVE_CHILD_PERSONA');
  // Native cold continuation keeps this child Session's system/tools.
  h.server.employeeDocuments.bind(h.root.id, {
    schemaVersion: 2,
    user: '',
    memory: renderMemoryIndexV2([{ summary: 'CONFIRMED_B', hasDetails: true }]),
  });
  await h.ctx.subagents.sendMessage(h.root, child.childId, text('继续'), {
    signal: new AbortController().signal,
  });
  await h.wait();
  const last = h.calls.filter((r) => r.sessionId === child.childId).at(-1);
  expect(JSON.stringify(currentContext(last))).not.toContain('PERSONA_A');
  expect(last.tools).toEqual(childRequest.tools);
  expect(last.messages.filter((m) => m.role === 'system').at(-1)).toEqual(
    childRequest.messages.filter((m) => m.role === 'system').at(-1),
  );
  expect(JSON.stringify(last.messages)).not.toContain('CONFIRMED_B');
  expect(
    observedAgents
      .get(child.childId)
      .session.snapshotEvents()
      .filter((e) => e.type === 'approval/policy'),
  ).toEqual(approval);
  await expect(
    Promise.resolve().then(() =>
      h.server.employeeDocuments.bind(child.childId, {
        schemaVersion: 2,
        user: '',
        memory: '',
      }),
    ),
  ).rejects.toThrow();
}, 30000);

it('real beginRun updates resident children and fork current PERSONA while native completed history stays intact, then missing/empty clears the reader', async () => {
  let runId = randomUUID();
  let entered = gate(),
    residentId,
    held = true;
  const h = await host({
    runId,
    model: async (request) => {
      if (
        request.sessionId !== 'pr0-root' &&
        (residentId === undefined || request.sessionId === residentId)
      ) {
        residentId = request.sessionId;
        entered.resolve();
        if (held) await hold(request.signal, gate());
      }
      return text('完成');
    },
    rootSystemInstructions: 'ROOT_STABLE',
    employeeDocuments: {
      schemaVersion: 2,
      persona: '# PERSONA.md\nRUN_A_PERSONA',
      user: '# USER.md\nRUN_A_USER',
      memory: renderMemoryIndexV2([
        { summary: 'RUN_A_MEMORY', hasDetails: true },
      ]),
    },
    bridge: async () => ({ allowed: true }),
  });
  await h.prompt('完成 A 根任务');
  await h.wait();
  const child = await h.spawn();
  await entered.promise;
  const resident = h.ctx.agents.get(child.childId);
  let settled = false;
  void child.result.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const park = async () => {
    h.inject(resident, '待续本人任务');
    await h.ctx.subagents.interruptByParent(
      resident.id,
      h.root.id,
      'continuable',
    );
    await resident.whenIdle();
    await h.wait();
    expect(h.ctx.agents.get(child.childId)).toBe(resident);
    expect(resident.inbox.nextStep.length).toBeGreaterThan(0);
    expect(settled).toBe(false);
  };
  await park();
  const rootHistory = h.root.session.snapshotEvents();
  const childHistory = resident.session.snapshotEvents();
  const first = h.calls.find((r) => r.sessionId === child.childId);
  const begin = async (employeeDocuments) => {
    await h.server.handleRequest('run/end', { runId });
    runId = randomUUID();
    await h.server.handleRequest('run/begin', {
      sessionId: h.root.id,
      runId,
      employeeDocuments,
    });
  };
  const resume = async () => {
    entered = gate();
    await h.ctx.subagents.sendMessage(
      h.root,
      child.childId,
      text('继续本人任务'),
      {
        signal: new AbortController().signal,
      },
    );
    await entered.promise;
    expect(h.ctx.agents.get(child.childId)).toBe(resident);
    const request = h.calls.filter((r) => r.sessionId === child.childId).at(-1);
    await park();
    return request;
  };
  await begin({
    schemaVersion: 2,
    persona: '# PERSONA.md\nRUN_B_PERSONA {{missing}}',
    user: '# USER.md\nRUN_B_USER',
    memory: renderMemoryIndexV2([
      { summary: 'RUN_B_MEMORY', hasDetails: true },
    ]),
  });
  // Parent has no completed B turn: native fork seed still contains A.
  const forked = await h.spawn(h.root, '在 B 分叉', { provider: 'fork' });
  await forked.result;
  await h.wait();
  const forkRequest = h.calls.find((r) => r.sessionId === forked.childId);
  expect(JSON.stringify(forkRequest.messages)).toContain('RUN_A_USER');
  expect(JSON.stringify(forkRequest.messages)).toContain('RUN_A_MEMORY');
  expect(JSON.stringify(forkRequest.messages)).toContain('RUN_A_PERSONA');
  const forkCurrent = JSON.stringify(currentContext(forkRequest));
  expect(forkCurrent).toContain('RUN_B_PERSONA {{missing}}');
  for (const absent of [
    'RUN_A_PERSONA',
    'RUN_A_USER',
    'RUN_A_MEMORY',
    'RUN_B_USER',
    'RUN_B_MEMORY',
  ])
    expect(forkCurrent).not.toContain(absent);
  const updated = await resume();
  expect(JSON.stringify(currentContext(updated))).toContain(
    'RUN_B_PERSONA {{missing}}',
  );
  for (const absent of ['RUN_A_PERSONA', 'RUN_B_USER', 'RUN_B_MEMORY'])
    expect(JSON.stringify(currentContext(updated))).not.toContain(absent);
  expect(updated.tools).toEqual(first.tools);
  expect(updated.messages.filter((m) => m.role === 'system').at(-1)).toEqual(
    first.messages.filter((m) => m.role === 'system').at(-1),
  );
  for (const persona of [undefined, '']) {
    await begin({
      schemaVersion: 2,
      user: '# USER.md\nCURRENT_USER_ONLY',
      memory: renderMemoryIndexV2([
        { summary: 'CURRENT_MEMORY_ONLY', hasDetails: true },
      ]),
      ...(persona === undefined ? {} : { persona }),
    });
    const cleared = await resume();
    const current = JSON.stringify(currentContext(cleared));
    for (const absent of [
      'RUN_A_PERSONA',
      'RUN_B_PERSONA',
      'CURRENT_USER_ONLY',
      'CURRENT_MEMORY_ONLY',
    ])
      expect(current).not.toContain(absent);
  }
  for (const event of rootHistory)
    expect(h.root.session.snapshotEvents()).toContainEqual(event);
  for (const event of childHistory)
    expect(resident.session.snapshotEvents()).toContainEqual(event);
  held = false;
  await h.ctx.subagents.sendMessage(h.root, child.childId, text('最后完成'), {
    signal: new AbortController().signal,
  });
  await child.result;
  await h.wait();
  expect(h.ctx.agents.get(child.childId)).toBeUndefined();
}, 30000);

it('native cold child recreation reads the current Run PERSONA without replay or importing current USER/MEMORY', async () => {
  const runId = randomUUID();
  const observedAgents = new Map();
  const h = await host({
    runId,
    rootSystemInstructions: 'ROOT_STABLE',
    employeeDocuments: {
      schemaVersion: 2,
      persona: 'COLD_A_PERSONA',
      user: 'COLD_A_USER',
      memory: renderMemoryIndexV2([
        { summary: 'COLD_A_MEMORY', hasDetails: true },
      ]),
    },
    bridge: async () => ({ allowed: true }),
  });
  h.ctx.on('agent/created', ({ agent }) => {
    observedAgents.set(agent.id, agent);
  });
  const child = await h.spawn();
  await child.result;
  await h.wait();
  expect(h.ctx.agents.get(child.childId)).toBeUndefined();
  const original = observedAgents.get(child.childId);
  const history = original.session.snapshotEvents();
  const count = h.calls.length;
  await h.server.closeRoot(h.root.id);
  await h.server.handleRequest('run/end', { runId });
  await h.server.handleRequest('session/recover', { sessionId: h.root.id });
  const root = h.server.requireRoot(h.root.id).agent;
  expect(root).not.toBe(h.root);
  expect(h.ctx.agents.get(child.childId)).toBeUndefined();
  expect(h.calls).toHaveLength(count);
  await h.server.handleRequest('run/begin', {
    sessionId: root.id,
    runId: randomUUID(),
    employeeDocuments: {
      schemaVersion: 2,
      persona: 'COLD_B_PERSONA {{missing}}',
      user: 'COLD_B_USER',
      memory: renderMemoryIndexV2([
        { summary: 'COLD_B_MEMORY', hasDetails: true },
      ]),
    },
  });
  expect(h.calls).toHaveLength(count);
  await h.ctx.subagents.sendMessage(
    root,
    child.childId,
    text('恢复后继续本人任务'),
    {
      signal: new AbortController().signal,
    },
  );
  await h.wait();
  expect(h.ctx.agents.get(child.childId)).toBeUndefined();
  const recovered = observedAgents.get(child.childId);
  expect(recovered).toBeDefined();
  expect(recovered).not.toBe(original);
  for (const event of history)
    expect(recovered.session.snapshotEvents()).toContainEqual(event);
  const request = h.calls.filter((r) => r.sessionId === child.childId).at(-1);
  expect(JSON.stringify(currentContext(request))).toContain(
    'COLD_B_PERSONA {{missing}}',
  );
  for (const absent of ['COLD_A_PERSONA', 'COLD_B_USER', 'COLD_B_MEMORY'])
    expect(JSON.stringify(currentContext(request))).not.toContain(absent);
  expect(JSON.stringify(request.messages)).toContain('COLD_A_PERSONA');
}, 30000);

it('an independently selected native preset keeps its system persona ahead of employee PERSONA context', async () => {
  const observedAgents = new Map();
  const h = await host({
    runId: randomUUID(),
    rootSystemInstructions: 'ROOT_STABLE',
    employeeDocuments: {
      schemaVersion: 2,
      persona: 'EMPLOYEE_PERSONA {{missing}}',
      user: 'ROOT_ONLY_USER',
      memory: renderMemoryIndexV2([
        { summary: 'ROOT_ONLY_MEMORY', hasDetails: true },
      ]),
    },
    bridge: async () => ({ allowed: true }),
  });
  h.ctx.on('agent/created', ({ agent }) => {
    observedAgents.set(agent.id, agent);
  });
  const plugin = join(h.directory, 'specialist-persona.mjs');
  await writeFile(
    plugin,
    `export const inject = ['systemPrompt'];
export function apply(ctx) {
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: 'NATIVE_SPECIALIST_PERSONA',
  }));
}`,
  );
  await h.ctx.plugin(AgentPresets, { default: 'specialist' });
  await h.ctx.plugin({
    inject: ['agentPresets'],
    async *apply(ctx) {
      yield await ctx.agentPresets.register({
        id: 'specialist',
        plugins: [{ name: pathToFileURL(plugin).href }],
      });
    },
  });
  const child = await h.spawn(h.root, '使用原生专门预设', {
    request: {
      parent: h.root,
      prompt: text('专门子任务'),
      agentPreset: 'specialist',
    },
  });
  await child.result;
  await h.wait();
  const request = h.calls.find((r) => r.sessionId === child.childId);
  const system = JSON.stringify(
    request.messages.filter((m) => m.role === 'system').at(-1),
  );
  expect(system).toContain('NATIVE_SPECIALIST_PERSONA');
  expect(system).not.toContain('EMPLOYEE_PERSONA');
  expect(system).not.toContain('ROOT_STABLE');
  expect(JSON.stringify(currentContext(request))).toContain(
    'EMPLOYEE_PERSONA {{missing}}',
  );
  expect(JSON.stringify(request.messages)).not.toContain('ROOT_ONLY_USER');
  expect(JSON.stringify(request.messages)).not.toContain('ROOT_ONLY_MEMORY');
  expect(h.ctx.agents.get(child.childId)).toBeUndefined();
  expect(
    observedAgents.get(child.childId).session.snapshotEvents(),
  ).toContainEqual(
    expect.objectContaining({
      type: 'agent-preset/selected',
      data: { agentPreset: 'specialist' },
    }),
  );
}, 30000);

it('uses native context supersession for nonempty to empty without rewriting history', async () => {
  const runId = randomUUID();
  const h = await host({
    runId,
    rootSystemInstructions: 'ROOT_STABLE',
    employeeDocuments: {
      schemaVersion: 2,
      persona: '# PERSONA.md\nINITIAL_PERSONA',
      user: '',
      memory: renderMemoryIndexV2([
        { summary: 'OLD_SNAPSHOT', hasDetails: true },
      ]),
    },
    bridge: async () => ({ allowed: true }),
  });
  await h.prompt('第一轮');
  await h.wait();
  const old = h.root.session
    .snapshotEvents()
    .filter((e) => e.type === 'user/message');
  h.server.employeeDocuments.bind(h.root.id, {
    schemaVersion: 2,
    persona: '# PERSONA.md\nUPDATED_PERSONA',
    user: '',
    memory: '',
  });
  await h.prompt('第二轮');
  await h.wait();
  const events = h.root.session
    .snapshotEvents()
    .filter((e) => e.type === 'user/message');
  for (const event of old) expect(events).toContainEqual(event);
  const updates = events.filter(
    (e) => !old.some((prior) => prior.seq === e.seq),
  );
  expect(JSON.stringify(updates)).not.toContain('OLD_SNAPSHOT');
  expect(JSON.stringify(updates)).toContain('UPDATED_PERSONA');
  expect(JSON.stringify(updates)).not.toContain('INITIAL_PERSONA');
  // Other native runtime contexts may keep the full snapshot nonempty; the
  // updated snapshot, rather than a fabricated deletion, removes this section.
  expect(updates.length).toBeGreaterThan(1);
  h.server.employeeDocuments.bind(h.root.id, {
    schemaVersion: 2,
    user: '',
    memory: '',
  });
  await h.prompt('清空人设后的任务');
  await h.wait();
  const current = currentContext(h.calls.at(-1));
  expect(current).toBeDefined();
  expect(JSON.stringify(current)).not.toContain('UPDATED_PERSONA');
}, 30000);

it('cold root recovery keeps native history unchanged and the latest cleared snapshot current, without replay', async () => {
  const runId = randomUUID();
  const h = await host({
    runId,
    documentMemory: true,
    nativeTools: memoryTools,
    rootSystemInstructions: 'ROOT_STABLE',
    employeeDocuments: {
      schemaVersion: 2,
      persona: '# PERSONA.md\nOLD_PERSONA',
      user: '# USER.md\nOLD_ROLE',
      memory: renderMemoryIndexV2([
        { summary: 'WITHDRAWN_MEMORY', hasDetails: true },
      ]),
    },
    bridge: async (method) => {
      if (method === 'allrice/run-authorize') return { allowed: true };
      throw Error(`Unexpected tool replay: ${method}`);
    },
  });
  await h.prompt('第一轮');
  await h.wait();
  const declarations = memoryDeclarations(h.calls[0]);
  expect(declarations).toHaveLength(2);
  expect(declarations[0].description).toContain(
    'Read one complete confirmed entry',
  );
  await h.server.handleRequest('run/end', { runId });
  const nextRun = randomUUID();
  const empty = { schemaVersion: 2, user: '', memory: '' };
  await h.server.handleRequest('run/begin', {
    sessionId: h.root.id,
    runId: nextRun,
    employeeDocuments: empty,
  });
  await h.server.handleRequest('session/prompt', {
    sessionId: h.root.id,
    runId: nextRun,
    contentBlocks: text('撤回后的新任务'),
  });
  await h.wait();
  const before = h.root.session
    .snapshotEvents()
    .filter((e) => e.type === 'user/message');
  expect(JSON.stringify(before)).toContain('WITHDRAWN_MEMORY');
  expect(JSON.stringify(before)).toContain('OLD_PERSONA');
  const count = h.calls.length;
  await h.server.closeRoot(h.root.id);
  await h.server.handleRequest('run/end', { runId: nextRun });
  await h.server.handleRequest('session/recover', { sessionId: h.root.id });
  expect(h.calls.length).toBe(count);
  const recovered = h.server.requireRoot(h.root.id).agent;
  expect(recovered).not.toBe(h.root);
  await h.server.handleRequest('run/begin', {
    sessionId: h.root.id,
    runId: nextRun,
    employeeDocuments: empty,
  });
  expect(h.calls.length).toBe(count);
  await h.server.handleRequest('session/prompt', {
    sessionId: h.root.id,
    runId: nextRun,
    contentBlocks: text('恢复后继续'),
  });
  await h.wait();
  expect(h.calls.length).toBe(count + 1);
  const after = recovered.session
    .snapshotEvents()
    .filter((e) => e.type === 'user/message');
  for (const event of before) expect(after).toContainEqual(event);
  const request = h.calls.at(-1);
  expect(memoryDeclarations(request)).toEqual(declarations);
  expect(runtimeContexts(request).length).toBeGreaterThan(1);
  const current = currentContext(request);
  expect(current).toBeDefined();
  expect(JSON.stringify(current)).not.toContain('WITHDRAWN_MEMORY');
  expect(JSON.stringify(current)).not.toContain('OLD_ROLE');
  expect(JSON.stringify(current)).not.toContain('OLD_PERSONA');
  expect(JSON.stringify(request.messages)).toContain('WITHDRAWN_MEMORY');
  expect(JSON.stringify(request.messages)).toContain('OLD_PERSONA');
}, 30000);

const documents = (version, memory, user = '') => ({
  schemaVersion: 2,
  user,
  memory: memory
    ? renderMemoryIndexV2(
        Array.from({ length: 100 }, (_, i) => ({
          summary: i === 0 ? memory : `合成规则 ${i + 1}`,
          hasDetails: true,
        })),
      )
    : '',
});

it('keeps maximum V2 memory and PERSONA independent through native child, nested child, fork, next Run and cold recovery', async () => {
  const heading = '# PERSONA.md\nPERSONA_CURRENT {{missing}}\n';
  const persona = heading + 'P'.repeat(16384 - Buffer.byteLength(heading));
  const memory = renderMemoryIndexV2(
    Array.from({ length: 100 }, (_, i) =>
      i === 0
        ? { summary: '🧑'.repeat(40), details: 'complete' }
        : { summary: '🧑'.repeat(40), hasDetails: true },
    ),
  );
  const userHeading = '# USER.md\nROOT_ONLY_USER\n';
  const initial = {
    schemaVersion: 2,
    persona,
    user: userHeading + 'U'.repeat(2048 - Buffer.byteLength(userHeading)),
    memory,
  };
  expect(Buffer.byteLength(memory)).toBe(18303);
  expect(Buffer.byteLength(persona)).toBe(16384);
  const entered = gate(),
    release = gate();
  let holdFirstChild = true;
  const runId = randomUUID();
  const h = await host({
    runId,
    depth: 2,
    documentMemory: true,
    nativeTools: ['workspace.memory.read'],
    rootSystemInstructions: 'ROOT_POLICY_ONLY',
    employeeDocuments: initial,
    model: async (request) => {
      if (request.sessionId !== 'pr0-root' && holdFirstChild) {
        holdFirstChild = false;
        entered.resolve();
        await hold(request.signal, release);
      }
      return text('已核对');
    },
    bridge: async (method) => {
      if (method === 'allrice/run-authorize') return { allowed: true };
      throw Error(`unexpected replay ${method}`);
    },
  });
  expect(h.initialization.capabilities.employeeDocumentsSchemaVersion).toBe(2);
  await h.prompt('按完整索引核对本次任务');
  await h.wait();
  const root = h.calls.find((request) => request.sessionId === h.root.id);
  const rootContext = JSON.stringify(currentContext(root));
  for (const literal of [persona, memory, initial.user])
    expect(rootContext).toContain(JSON.stringify(literal).slice(1, -1));
  const assertChildContext = (request) => {
    const current = JSON.stringify(currentContext(request));
    expect(current).toContain(JSON.stringify(persona).slice(1, -1));
    expect(current).not.toContain('ROOT_ONLY_USER');
    expect(current).not.toContain('MEMORY_INDEX_V2');
    expect(
      JSON.stringify(request.messages.filter((m) => m.role === 'system')),
    ).not.toContain('PERSONA_CURRENT');
  };
  const child = await h.spawn();
  try {
    await entered.promise;
    const childAgent = h.ctx.agents.get(child.childId);
    const nested = await h.spawn(childAgent, '嵌套核对');
    await nested.result;
    assertChildContext(
      h.calls.find((request) => request.sessionId === child.childId),
    );
    assertChildContext(
      h.calls.find((request) => request.sessionId === nested.childId),
    );
  } finally {
    release.resolve();
  }
  await child.result;
  await h.wait();
  const fork = await h.spawn(h.root, '沿原生已完成历史分叉', {
    provider: 'fork',
  });
  await fork.result;
  await h.wait();
  const forkRequest = h.calls.find(
    (request) => request.sessionId === fork.childId,
  );
  assertChildContext(forkRequest);
  // Native completed history remains intact; only the current contribution is
  // persona-only. No AllRice history filter or deletion is introduced.
  expect(JSON.stringify(forkRequest.messages)).toContain('ROOT_ONLY_USER');
  expect(JSON.stringify(forkRequest.messages)).toContain('MEMORY_INDEX_V2');
  await h.server.handleRequest('run/end', { runId });
  const nextRun = randomUUID();
  const next = {
    schemaVersion: 2,
    persona: '# PERSONA.md\nNEXT_PERSONA',
    user: '',
    memory: '',
  };
  await h.server.handleRequest('run/begin', {
    sessionId: h.root.id,
    runId: nextRun,
    employeeDocuments: next,
  });
  await h.server.handleRequest('session/prompt', {
    sessionId: h.root.id,
    runId: nextRun,
    contentBlocks: text('换人设后的新任务'),
  });
  await h.wait();
  const assertLatestCurrent = (request) => {
    const current = JSON.stringify(currentContext(request));
    expect(current).toContain('NEXT_PERSONA');
    expect(current).not.toContain('PERSONA_CURRENT');
    expect(current).not.toContain('ROOT_ONLY_USER');
    expect(current).not.toContain('MEMORY_INDEX_V2');
  };
  assertLatestCurrent(h.calls.at(-1));
  expect(JSON.stringify(h.calls.at(-1).messages)).toContain('MEMORY_INDEX_V2');
  await h.ctx.subagents.sendMessage(
    h.root,
    child.childId,
    text('后续 Run 恢复原子任务'),
    {
      signal: new AbortController().signal,
    },
  );
  await h.wait();
  const coldChild = h.calls
    .filter((request) => request.sessionId === child.childId)
    .at(-1);
  assertLatestCurrent(coldChild);
  expect(JSON.stringify(coldChild.messages)).not.toContain('ROOT_ONLY_USER');
  expect(JSON.stringify(coldChild.messages)).not.toContain('MEMORY_INDEX_V2');
  expect(JSON.stringify(coldChild.messages)).toContain('PERSONA_CURRENT');
  await h.ctx.subagents.sendMessage(
    h.root,
    fork.childId,
    text('后续 Run 继续原生分叉'),
    {
      signal: new AbortController().signal,
    },
  );
  await h.wait();
  const continuedFork = h.calls
    .filter((request) => request.sessionId === fork.childId)
    .at(-1);
  assertLatestCurrent(continuedFork);
  expect(JSON.stringify(continuedFork.messages)).toContain('MEMORY_INDEX_V2');
  const count = h.calls.length;
  await h.server.closeRoot(h.root.id);
  await h.server.handleRequest('run/end', { runId: nextRun });
  await h.server.handleRequest('session/recover', { sessionId: h.root.id });
  await h.server.handleRequest('run/begin', {
    sessionId: h.root.id,
    runId: nextRun,
    employeeDocuments: next,
  });
  expect(h.calls).toHaveLength(count);
  await h.server.handleRequest('session/prompt', {
    sessionId: h.root.id,
    runId: nextRun,
    contentBlocks: text('冷恢复当前冻结文档'),
  });
  await h.wait();
  expect(h.calls).toHaveLength(count + 1);
  assertLatestCurrent(h.calls.at(-1));
  expect(JSON.stringify(h.calls.at(-1).messages)).toContain('MEMORY_INDEX_V2');
}, 30000);

it.each([2])(
  'v%s: only the admitted root gets required literal documents; child current prompt/tools/approval stay unchanged and fork inherits completed history',
  async (version) => {
    const runId = randomUUID();
    const observedAgents = new Map();
    const h = await host({
      model: async (request) => {
        observedAgents.set(
          request.sessionId,
          h.ctx.agents.get(request.sessionId),
        );
        return text('完成');
      },
      runId,
      rootSystemInstructions: 'ROOT_STABLE_PERSONA',
      employeeDocuments: documents(
        version,
        'CONFIRMED_A',
        '# USER.md\nPERSON {{missing}}',
      ),
      prepare: async () =>
        vi.stubEnv('DSH_SYSTEM_PROMPT', 'NATIVE_CHILD_PERSONA'),
      bridge: async (method) => {
        if (method === 'allrice/run-authorize') return { allowed: true };
        throw Error(`unexpected ${method}`);
      },
    });
    await h.prompt('完成根任务');
    await h.wait();
    expect(h.initialization.capabilities.employeeDocumentsSchemaVersion).toBe(
      version,
    );
    const rootRequest = h.calls.find((r) => r.sessionId === h.root.id);
    expect(JSON.stringify(rootRequest.messages)).toContain(
      'ROOT_STABLE_PERSONA',
    );
    expect(JSON.stringify(rootRequest.messages)).not.toContain(
      'NATIVE_CHILD_PERSONA',
    );
    expect(JSON.stringify(rootRequest.messages)).toContain(
      'PERSON {{missing}}',
    );
    if (version === 2)
      expect(JSON.stringify(rootRequest.messages)).toContain(
        '[100] 合成规则 100（有说明）',
      );
    const child = await h.spawn();
    await child.result;
    await h.wait();
    const childRequest = h.calls.find((r) => r.sessionId === child.childId);
    expect(JSON.stringify(childRequest.messages)).toContain(
      'NATIVE_CHILD_PERSONA',
    );
    expect(JSON.stringify(childRequest.messages)).not.toContain('CONFIRMED_A');
    const childAgent = observedAgents.get(child.childId);
    const approval = childAgent.session
      .snapshotEvents()
      .filter((e) => e.type === 'approval/policy');
    expect(approval.map((e) => e.data.policy)).toContain('never');
    const forked = await h.spawn(h.root, '原生分叉', { provider: 'fork' });
    await forked.result;
    await h.wait();
    const forkRequest = h.calls.find((r) => r.sessionId === forked.childId);
    expect(JSON.stringify(forkRequest.messages)).toContain('CONFIRMED_A');
    expect(
      JSON.stringify(
        forkRequest.messages.filter((m) => m.role === 'system').at(-1),
      ),
    ).toContain('NATIVE_CHILD_PERSONA');
    // The same child continues with its own unchanged current system/tools.
    h.server.employeeDocuments.bind(
      h.root.id,
      documents(version, 'CONFIRMED_B'),
    );
    await h.ctx.subagents.sendMessage(h.root, child.childId, text('继续'), {
      signal: new AbortController().signal,
    });
    await h.wait();
    const last = h.calls.filter((r) => r.sessionId === child.childId).at(-1);
    expect(last.tools).toEqual(childRequest.tools);
    expect(last.messages.filter((m) => m.role === 'system').at(-1)).toEqual(
      childRequest.messages.filter((m) => m.role === 'system').at(-1),
    );
    expect(JSON.stringify(last.messages)).not.toContain('CONFIRMED_B');
    expect(
      observedAgents
        .get(child.childId)
        .session.snapshotEvents()
        .filter((e) => e.type === 'approval/policy'),
    ).toEqual(approval);
    await expect(
      Promise.resolve().then(() =>
        h.server.employeeDocuments.bind(child.childId, documents(version, '')),
      ),
    ).rejects.toThrow();
  },
  30000,
);

it.each([2])(
  'v%s: uses native context supersession for nonempty to empty without rewriting history',
  async (version) => {
    const runId = randomUUID();
    const h = await host({
      runId,
      rootSystemInstructions: 'ROOT_STABLE',
      employeeDocuments: documents(version, 'OLD_SNAPSHOT'),
      bridge: async () => ({ allowed: true }),
    });
    await h.prompt('第一轮');
    await h.wait();
    const old = h.root.session
      .snapshotEvents()
      .filter((e) => e.type === 'user/message');
    h.server.employeeDocuments.bind(h.root.id, documents(version, ''));
    await h.prompt('第二轮');
    await h.wait();
    const events = h.root.session
      .snapshotEvents()
      .filter((e) => e.type === 'user/message');
    for (const event of old) expect(events).toContainEqual(event);
    const updates = events.filter(
      (e) => !old.some((prior) => prior.seq === e.seq),
    );
    expect(JSON.stringify(updates)).not.toContain('OLD_SNAPSHOT');
    // Other native runtime contexts may keep the full snapshot nonempty; the
    // updated snapshot, rather than a fabricated deletion, removes this section.
    expect(updates.length).toBeGreaterThan(1);
  },
  30000,
);

it.each([2])(
  'v%s: cold root recovery keeps native history unchanged and the latest cleared snapshot current, without replay',
  async (version) => {
    const runId = randomUUID();
    const h = await host({
      runId,
      rootSystemInstructions: 'ROOT_STABLE',
      employeeDocuments: documents(
        version,
        'WITHDRAWN_MEMORY',
        '# USER.md\nOLD_ROLE',
      ),
      bridge: async (method) => {
        if (method === 'allrice/run-authorize') return { allowed: true };
        throw Error(`Unexpected tool replay: ${method}`);
      },
    });
    await h.prompt('第一轮');
    await h.wait();
    await h.server.handleRequest('run/end', { runId });
    const nextRun = randomUUID();
    const empty = documents(version, '');
    await h.server.handleRequest('run/begin', {
      sessionId: h.root.id,
      runId: nextRun,
      employeeDocuments: empty,
    });
    await h.server.handleRequest('session/prompt', {
      sessionId: h.root.id,
      runId: nextRun,
      contentBlocks: text('撤回后的新任务'),
    });
    await h.wait();
    const before = h.root.session
      .snapshotEvents()
      .filter((e) => e.type === 'user/message');
    expect(JSON.stringify(before)).toContain('WITHDRAWN_MEMORY');
    const count = h.calls.length;
    await h.server.closeRoot(h.root.id);
    await h.server.handleRequest('run/end', { runId: nextRun });
    await h.server.handleRequest('session/recover', { sessionId: h.root.id });
    expect(h.calls.length).toBe(count);
    const recovered = h.server.requireRoot(h.root.id).agent;
    expect(recovered).not.toBe(h.root);
    await h.server.handleRequest('run/begin', {
      sessionId: h.root.id,
      runId: nextRun,
      employeeDocuments: empty,
    });
    expect(h.calls.length).toBe(count);
    await h.server.handleRequest('session/prompt', {
      sessionId: h.root.id,
      runId: nextRun,
      contentBlocks: text('恢复后继续'),
    });
    await h.wait();
    expect(h.calls.length).toBe(count + 1);
    const after = recovered.session
      .snapshotEvents()
      .filter((e) => e.type === 'user/message');
    for (const event of before) expect(after).toContainEqual(event);
    const request = h.calls.at(-1);
    const contexts = request.messages.filter((message) =>
      JSON.stringify(message.content).includes(
        'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.',
      ),
    );
    expect(contexts.length).toBeGreaterThan(1);
    expect(JSON.stringify(contexts.at(-1))).not.toContain('WITHDRAWN_MEMORY');
    expect(JSON.stringify(contexts.at(-1))).not.toContain('OLD_ROLE');
    expect(JSON.stringify(request.messages)).toContain('WITHDRAWN_MEMORY');
  },
  30000,
);
