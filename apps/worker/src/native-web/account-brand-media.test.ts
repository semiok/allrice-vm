import { URL } from 'node:url';
import {
  brandMediaTools,
  PersonalSkillDefinitionSchema,
} from '@allrice/contracts';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { CompactionId } from '@deepseek-ai/dsh-compaction';
import { GoalId } from '@deepseek-ai/dsh-goal';
import {
  createAssistantMessage,
  createToolResultMessage,
  createUserMessage,
  type GenerateOptions,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm';
import { createScope } from '@deepseek-ai/dsh-scope';
import SessionStore, {
  appendPluginRecord,
  SessionId,
  type SessionSeq,
} from '@deepseek-ai/dsh-session';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt, {
  joinContextSections,
} from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { accountBrandMediaDescriptor } from './account-guest-artifacts.js';
import {
  accountDisclosurePolicy,
  accountHistoryRecord,
  projectedBrandRequests,
  readAccountToolDisclosure,
} from './account-capabilities/tool-disclosure.js';
import {
  createAccountBrandMedia,
  projectAccountBrandMediaRequest,
} from './account-brand-media.js';

const wire = brandMediaTools[0].dshWireName;
const { skillName } = accountBrandMediaDescriptor;
const vocationalWire = 'mcp__allrice__vocational_wechat_article_search';

it('recognizes the first claimed native prompt before its journal receipt and excludes mixed schedule input', async () => {
  const url = new URL(
    '../../dsh/allrice-native-web-owner.mjs',
    import.meta.url,
  );
  const { observeDelegatedInputs } = (await import(url.href)) as {
    observeDelegatedInputs(scope: object): {
      brandMediaOrigin(id: string, phase: 'assembly' | 'dispatch'): unknown;
    };
  };
  const session = { id: 'current-native-root', header: {}, seq: 1 };
  const agent = { id: session.id, status: 'running', session };
  const events = new Map<string, (...input: unknown[]) => void>();
  const proof = observeDelegatedInputs({
    agents: new Map([[session.id, agent]]),
    sessions: new Map([[session.id, session]]),
    on: (name: string, callback: (...input: unknown[]) => void) =>
      events.set(name, callback),
  });
  const message = {
    id: 'accepted-prompt',
    source: {
      kind: 'user',
      rpcId: 'native-prompt',
      principal: { kind: 'allrice-d-entry', scopeId: 'current-scope' },
    },
  };
  events.get('session/event')!(session, {
    type: 'turn/start',
    data: { turn: 1 },
  });
  events.get('agent/inbox/claimed')!({ agent, message, turn: 1 });
  expect(proof.brandMediaOrigin(session.id, 'assembly')).toBeInstanceOf(
    AbortSignal,
  );
  expect(proof.brandMediaOrigin(session.id, 'dispatch')).toBeNull();
  session.seq++;
  events.get('session/event')!(session, {
    type: 'user/message',
    data: message,
  });
  expect(proof.brandMediaOrigin(session.id, 'dispatch')).toMatchObject({
    requestId: message.source.rpcId,
    messageId: message.id,
    cursor: 1,
  });
  events.get('agent/inbox/claimed')!({
    agent,
    message: {
      id: 'scheduled-message',
      source: { kind: 'schedule' },
      content: [
        {
          type: 'text',
          text: 'schedule\n1\nreminders_json: [{"schedule_id":"s"}]',
        },
      ],
    },
    turn: 1,
  });
  expect(proof.brandMediaOrigin(session.id, 'assembly')).toBeNull();
  expect(proof.brandMediaOrigin(session.id, 'dispatch')).toBeNull();
});

it('registers the original rc.2 tool and Skill only in the authorized employee scope', async () => {
  const ctx = new Context();
  await ctx.plugin(ToolRuntime, {});
  await ctx.plugin(SkillRegistry, {});
  await ctx.plugin(SystemPrompt, {});
  const lifetime = new AbortController();
  function employee(name: string) {
    const agent = { id: SessionId(name) } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    return agent;
  }
  const a = employee('brand-a');
  const b = employee('brand-b');
  const resumed = employee('resumed-brand-a');
  const cold = employee('cold-brand-a');
  Object.defineProperty(cold, 'session', {
    value: {
      requestHeader: () => ({ tools: [accountBrandMediaDescriptor.readTool] }),
    },
  });
  a.ctx.get('skills')!.register({
    name: 'brand-media',
    description: 'Personal ZIP Skill',
    content: 'Personal instructions',
    source: 'custom',
  });
  let grant: string | null = 'sha256:' + 'a'.repeat(64);
  let finishGrantRead: ((signal: AbortSignal) => Promise<never>) | undefined;
  let human = createUserMessage({
    source: { kind: 'user' },
    content: [{ type: 'text', text: '看看品牌自媒体发布记录' }],
  });
  const read = vi.fn(async () => ({
    view: 'topics',
    items: [],
    nextCursor: null,
  }));
  const brand = createAccountBrandMedia(
    ctx,
    {
      input: () => human.id,
      grant: async (agent, signal, phase) =>
        phase === 'dispatch' && finishGrantRead
          ? finishGrantRead(signal)
          : agent === b
            ? null
            : grant,
      read,
    },
    lifetime.signal,
    accountBrandMediaDescriptor,
  );
  const signal = new AbortController().signal;
  const options = {
    provider: 'openai',
    model: 'placeholder',
    sessionId: a.id,
    signal,
    messages: [human],
    tools: [{ name: vocationalWire, description: 'Search', parameters: {} }],
  } satisfies GenerateOptions;
  try {
    expect(await brand.observe(b, signal)).toBe(false);
    expect(ctx.tools.get(wire, b)).toBeUndefined();
    expect(await ctx.skills.list({ scope: b })).toEqual([]);
    expect(await brand.observe(a, signal)).toBe(true);
    expect(ctx.tools.get(wire, a)).toBe(brand.definition(a, wire));
    expect(await ctx.skills.list({ scope: a })).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: skillName,
          provider: 'allrice-brand-media',
        }),
        expect.objectContaining({ name: 'brand-media', source: 'custom' }),
      ]),
    );
    expect(
      PersonalSkillDefinitionSchema.shape.name.safeParse(skillName).success,
    ).toBe(false);
    expect(brand.requiresGrant('skill', { name: skillName })).toBe(true);
    expect(brand.requiresGrant('skill', { name: 'brand-media' })).toBe(false);
    const owner = new AbortController();
    const retired = Error('model owner retired during BrandMedia disclosure');
    finishGrantRead = (active) =>
      new Promise<never>((_, reject) =>
        active.addEventListener('abort', () => reject(active.reason), {
          once: true,
        }),
      );
    const disclosure = brand.prepare(
      options,
      joinContextSections,
      undefined,
      owner.signal,
    );
    owner.abort(retired);
    await expect(disclosure).rejects.toBe(retired);
    expect(signal.aborted).toBe(false);
    finishGrantRead = undefined;
    expect((await brand.prepare(options, joinContextSections)).grant).toBe(
      grant,
    );
    expect(() => brand.assertVocationalAllowed(a, signal)).not.toThrow();
    const received = await brand.execute(a, signal, signal, () =>
      ctx.tools.execute({
        agent: a,
        signal,
        name: wire,
        arguments: { view: 'topics' },
        callId: 'read-brand-media' as ToolCallId,
      }),
    );
    expect(received.isError).toBe(false);
    expect(read).toHaveBeenCalledOnce();
    expect(() => brand.assertVocationalAllowed(a, signal)).toThrow(
      'D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE',
    );
    expect(await brand.observe(a, signal, false)).toBe(false);
    expect(brand.definition(a, wire, true)).toBeDefined();
    expect(brand.definition(a, wire)).toBeUndefined();
    expect(await brand.observe(cold, signal, false)).toBe(true);
    expect(brand.definition(cold, wire, true)).toBeDefined();
    expect(brand.definition(cold, wire)).toBeUndefined();
    grant = null;
    await expect(
      brand.execute(a, signal, signal, async () => read()),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE');
    expect(await brand.observe(a, signal)).toBe(false);
    expect(await ctx.skills.list({ scope: a })).toEqual([
      expect.objectContaining({ name: 'brand-media', source: 'custom' }),
    ]);
    const revoked = await brand.prepare(options, joinContextSections);
    expect(revoked.grant).toBeUndefined();
    expect(revoked.request.tools).toEqual([]);
    expect(() => brand.assertVocationalAllowed(a, signal)).toThrow(
      'D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE',
    );
    expect(() => brand.assertVocationalAllowed(b, signal)).not.toThrow();
    expect(read).toHaveBeenCalledOnce();
    expect(await brand.observe(a, signal, false)).toBe(false);
    expect(brand.definition(a, wire, true)).toBeUndefined();
    const originalGrant = 'sha256:' + 'a'.repeat(64);
    const newGrant = 'sha256:' + 'b'.repeat(64);
    const priorCall = createAssistantMessage({
      content: [
        {
          type: 'tool-call',
          id: 'earlier-brand-read' as ToolCallId,
          name: wire,
          arguments: '{}',
        },
      ],
      source: { provider: 'openai', model: 'placeholder' },
    });
    const priorResult = createToolResultMessage({
      callId: 'earlier-brand-read' as ToolCallId,
      isError: false,
      content: [{ type: 'text', text: 'Old installation private result' }],
    });
    const priorReply = createAssistantMessage({
      content: [
        { type: 'text', text: 'I found the old installation private result.' },
      ],
      source: { provider: 'openai', model: 'placeholder' },
    });
    const inspect = vi.fn(async () => ({ events: [] }));
    ctx.provide('sessionController', {
      inspect,
    } as unknown as Context['sessionController']);
    grant = newGrant;
    await brand.observe(a, signal);
    const replay = await brand.prepare(
      { ...options, messages: [human, priorCall, priorResult, priorReply] },
      joinContextSections,
    );
    expect(replay.grant).toBeUndefined();
    expect(replay.request.messages).toEqual([human]);
    expect(brand.searchGrant(a, human.id)).toBe(originalGrant);

    await brand.observe(resumed, signal);
    const recovered = await brand.prepare(
      {
        ...options,
        sessionId: resumed.id,
        messages: [human, priorCall, priorResult, priorReply],
      },
      joinContextSections,
    );
    expect(recovered.grant).toBeUndefined();
    expect(recovered.request.messages).toEqual([human]);
    expect(() => brand.searchGrant(resumed, human.id)).toThrow(
      'D_ENTRY_ACCOUNT_BRAND_MEDIA_UNAVAILABLE',
    );

    human = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Read from the new installation' }],
    });
    await brand.observe(a, signal);
    const fresh = await brand.prepare(
      { ...options, messages: [priorCall, priorResult, priorReply, human] },
      joinContextSections,
    );
    expect(fresh.grant).toBe(newGrant);
    expect(fresh.request.messages).toEqual([human]);
    expect(fresh.request.tools).toEqual(options.tools);
    expect(projectedBrandRequests.has(fresh.request)).toBe(true);
    expect(() => brand.assertVocationalAllowed(a, signal)).not.toThrow();
    expect(brand.searchGrant(a, human.id)).toBeUndefined();
    await brand.observe(resumed, signal);
    expect(
      (
        await brand.prepare(
          { ...options, sessionId: resumed.id, messages: [human] },
          joinContextSections,
        )
      ).grant,
    ).toBe(newGrant);
    grant = null;
    await brand.observe(a, signal);
    const projectedByTeam = { ...options, messages: [human] };
    brand.noteTeamProjection(
      { ...options, messages: [priorCall, priorResult, priorReply, human] },
      projectedByTeam,
    );
    const afterRevocation = await brand.prepare(
      projectedByTeam,
      joinContextSections,
    );
    expect(afterRevocation.grant).toBeUndefined();
    expect(afterRevocation.request.messages).toEqual([human]);
    expect(projectedBrandRequests.has(afterRevocation.request)).toBe(true);
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it('withholds later calls and results derived from a revoked brand read', () => {
  const privateTopic = 'Private brand topic passes through the search query';
  const callId = 'reused-call' as ToolCallId;
  const assistant = (name: string, argumentsValue: string) =>
    createAssistantMessage({
      content: [
        { type: 'tool-call', id: callId, name, arguments: argumentsValue },
      ],
      source: { provider: 'openai', model: 'placeholder' },
    });
  const result = (text: string) =>
    createToolResultMessage({
      callId,
      isError: false,
      content: [{ type: 'text', text }],
    });
  const human = () =>
    createUserMessage({ source: { kind: 'user' }, content: [] });
  const initial = human();
  const next = human();
  const ordinary = assistant(vocationalWire, '{"query":"ordinary"}');
  const ordinaryResult = result('ordinary result');
  const request = {
    provider: 'openai',
    model: 'placeholder',
    messages: [
      initial,
      assistant(wire, '{}'),
      result(privateTopic),
      assistant(vocationalWire, JSON.stringify({ query: privateTopic })),
      result('downstream search: ' + privateTopic),
      assistant('todo_write', JSON.stringify({ content: privateTopic })),
      result('downstream task: ' + privateTopic),
      next,
      ordinary,
      ordinaryResult,
    ],
  } satisfies GenerateOptions;
  const output = projectAccountBrandMediaRequest(
    request,
    false,
    joinContextSections,
    accountBrandMediaDescriptor,
  );
  expect(output.messages).toEqual([initial, next, ordinary, ordinaryResult]);
});

it('withholds BrandMedia-derived history through native compaction and pruning', async () => {
  function assistant(name: string, text: string) {
    return createAssistantMessage({
      source: { provider: 'openai', model: 'placeholder' },
      content: [
        {
          type: 'tool-call',
          name,
          id: name as ToolCallId,
          arguments: JSON.stringify({ text }),
        },
      ],
    });
  }
  function reminder(name: string, text: string) {
    return createUserMessage({
      content: [{ type: 'text', text }],
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: name + ' × 5',
      },
    });
  }
  const secret = 'Private brand topic passed to a todo';
  const priorRead = assistant(wire, 'Prior authorized lookup');
  const priorTodo = assistant('todo_write', secret);
  const priorReply = createAssistantMessage({
    source: { provider: 'openai', model: 'placeholder' },
    content: [{ type: 'text', text: secret }],
  });
  const checkpoint = createUserMessage({
    content: [{ type: 'text', text: secret }],
    source: { kind: 'compact-checkpoint', compactionId: CompactionId('brand') },
  });
  const ordinaryCheckpoint = createUserMessage({
    content: [{ type: 'text', text: 'Older independent notes' }],
    source: {
      kind: 'compact-checkpoint',
      compactionId: CompactionId('ordinary'),
    },
  });
  const goal = createUserMessage({
    content: [{ type: 'text', text: 'Current Goal' }],
    source: {
      kind: 'goal',
      goalId: GoalId('test-goal'),
      round: 1,
      revision: 1,
    },
  });
  const currentCall = assistant('get_goal', 'Current round result');
  const currentReminder = reminder('get_goal', 'Current round reminder');
  const priorReminder = reminder('todo_write', secret);
  const request = {
    provider: 'openai',
    model: 'placeholder',
    messages: [
      priorRead,
      priorTodo,
      goal,
      priorReminder,
      currentCall,
      currentReminder,
    ],
  } satisfies GenerateOptions;
  const output = projectAccountBrandMediaRequest(
    request,
    false,
    joinContextSections,
    accountBrandMediaDescriptor,
    -1,
    false,
    { automationInputId: goal.id },
  );
  expect(output.messages).toEqual([goal, currentCall, currentReminder]);

  const ctx = new Context();
  await ctx.plugin(SessionStore);
  try {
    const session = ctx.sessions.create(
      SessionId('protected-tool-history'),
      {},
    );
    const append = { surfaceOp: 'append' } as const;
    const addAssistant = (
      message: ReturnType<typeof createAssistantMessage>,
      turn: number,
      step: number,
    ) =>
      session.append(
        'assistant/message',
        { message, turn, step, stream: [] },
        append,
      );
    const addResult = (
      name: string,
      text: string,
      turn: number,
      step: number,
    ) =>
      session.append(
        'tool/result',
        {
          turn,
          step,
          message: createToolResultMessage({
            callId: name as ToolCallId,
            isError: false,
            content: [{ type: 'text', text }],
          }),
        },
        append,
      );
    function compact(
      message: ReturnType<typeof createUserMessage>,
      compactionId: ReturnType<typeof CompactionId>,
      turn: number,
      shadowedSeqs: SessionSeq[],
      source: 'model' | 'static',
    ) {
      const start = shadowedSeqs[0]!;
      const end = shadowedSeqs.at(-1)!;
      const opened = session.append('compaction/start', { compactionId, turn });
      appendPluginRecord(session, accountHistoryRecord, {
        phase: 'compaction',
        anchor: opened.seq,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        protectedKinds: ['brand-media'],
      });
      const data = {
        compactionId,
        summary: [...message.content],
        rawOutput: [...message.content],
        shadowedRange: { start, end },
        shadowedSeqs,
        shadowedTokenCount: 1,
        provider: 'openai',
        model: 'placeholder',
      };
      const summary =
        source === 'model'
          ? session.append('compaction/summary', {
              ...data,
              llmStreamCall: true,
            })
          : session.append('compaction/summary', data);
      session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: start, endSeq: end },
        sourceEventSeqs: [opened.seq, summary.seq, ...shadowedSeqs],
      });
      session.append('compaction/end', { compactionId, turn });
    }

    session.append('turn/start', { turn: 1 });
    const human = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'Please describe the memory index.' }],
    });
    session.append('user/message', human, append);
    const memorySummary = createAssistantMessage({
      source: { provider: 'openai', model: 'placeholder' },
      content: [
        { type: 'text', text: 'Private summary from the supplied index' },
      ],
    });
    addAssistant(memorySummary, 1, 1);
    const publicCall = assistant('public_tool', 'Public material');
    addAssistant(publicCall, 1, 1);
    const publicResult = addResult('public_tool', 'Long public result', 1, 1);
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    const brand = addAssistant(priorRead, 2, 1);
    const read = addResult(wire, secret, 2, 1);
    addAssistant(priorTodo, 2, 2);
    addResult('todo_write', secret, 2, 2);
    addAssistant(priorReply, 2, 3);
    compact(
      checkpoint,
      CompactionId('brand'),
      2,
      [brand.seq, read.seq],
      'static',
    );
    session.append('compaction/prune', {
      shadowedRange: { start: publicResult.seq, end: publicResult.seq },
      shadowedSeqs: [publicResult.seq],
      shadowedTokenCount: 1,
    });
    const pruned = {
      ...publicResult.data.message,
      content: [{ type: 'text' as const, text: 'Pruned public result' }],
    };
    session.append(
      'tool/result',
      { ...publicResult.data, message: pruned },
      {
        surfaceOp: {
          op: 'replace',
          startSeq: publicResult.seq,
          endSeq: publicResult.seq,
        },
        sourceEventSeqs: [publicResult.seq],
      },
    );
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 3 });
    session.append('user/message', goal, append);
    const reminderEvent = session.append('user/message', priorReminder, append);
    const legacyBrandReply = createAssistantMessage({
      source: { provider: 'openai', model: 'placeholder' },
      content: [{ type: 'text', text: secret }],
    });
    const legacy = addAssistant(legacyBrandReply, 3, 1);
    const step = session.append('step/start', { turn: 3, step: 2 });
    appendPluginRecord(session, accountHistoryRecord, {
      phase: 'assistant',
      anchor: step.seq,
      claims: {},
      disclosurePolicy: accountDisclosurePolicy,
      protectedKinds: ['brand-media'],
    });
    const current = addAssistant(currentCall, 3, 2);
    const currentResult = addResult('get_goal', 'Current outcome', 3, 2);
    session.append('user/message', currentReminder, append);
    session.append('step/end', { turn: 3, step: 2 });
    compact(
      ordinaryCheckpoint,
      CompactionId('ordinary'),
      3,
      [reminderEvent.seq, legacy.seq, current.seq, currentResult.seq],
      'model',
    );
    expect(
      readAccountToolDisclosure(
        session.snapshotEvents(),
        () => false,
        'goal',
      ).hidden.has(memorySummary.id),
    ).toBe(true);
    const disclosure = readAccountToolDisclosure(
      session.snapshotEvents(),
      (name) => name === wire,
    );
    expect(
      projectAccountBrandMediaRequest(
        {
          ...request,
          messages: [
            publicCall,
            pruned,
            checkpoint,
            priorReply,
            goal,
            priorReminder,
            legacyBrandReply,
            ordinaryCheckpoint,
            currentReminder,
          ],
        },
        false,
        joinContextSections,
        accountBrandMediaDescriptor,
        -1,
        false,
        { disclosure },
      ).messages,
    ).toEqual([publicCall, pruned, goal, ordinaryCheckpoint, currentReminder]);
  } finally {
    await ctx.fiber.dispose();
  }
});

it('keeps ordinary history and other skills while stripping native BrandMedia replay', () => {
  const content = [{ type: 'text', text: 'ordinary user sentence' }] as const;
  const tools = [
    { name: 'skill', description: 'Choose a Skill', parameters: {} },
    { name: wire, description: 'BrandMedia read', parameters: {} },
  ];
  const ordinary = {
    type: 'tool-call',
    id: 'ordinary-call' as ToolCallId,
    name: 'get_date',
    arguments: '{}',
  } as const;
  const brandCall = {
    type: 'tool-call',
    id: 'call-0' as ToolCallId,
    name: wire,
    arguments: '{}',
  } as const;
  const ordinaryResult = createToolResultMessage({
    callId: ordinary.id,
    isError: false,
    content: [{ type: 'text', text: 'current date' }],
  });
  const options = {
    provider: 'openai',
    model: 'placeholder',
    tools,
    messages: [
      createUserMessage({ content, source: { kind: 'user' } }),
      createUserMessage({
        content: [{ type: 'text', text: 'old BrandMedia runtime context' }],
        source: {
          kind: 'runtime-context',
          form: 'snapshot',
          sections: [
            { name: 'allrice:brand-media', text: 'private BrandMedia context' },
            { name: 'ordinary', text: 'ordinary runtime context' },
          ],
        },
      }),
      createUserMessage({
        content: [{ type: 'text', text: 'old BrandMedia catalog' }],
        source: {
          kind: 'skill-catalog',
          form: 'catalog',
          entries: [
            { name: skillName, description: 'removed guide' },
            { name: 'brand-media', description: 'personal ZIP guide' },
            { name: 'ordinary', description: 'retain' },
          ],
        },
      }),
      createAssistantMessage({
        content: [
          { type: 'text', text: 'this BrandMedia turn includes an old read' },
          brandCall,
          ordinary,
        ],
        source: {
          provider: 'openai',
          model: 'placeholder',
          replayState: 'old opaque BrandMedia arguments',
        },
      }),
      createToolResultMessage({
        callId: brandCall.id,
        isError: false,
        content: [{ type: 'text', text: 'private BrandMedia records' }],
      }),
      ordinaryResult,
    ],
  } satisfies GenerateOptions;
  const output = projectAccountBrandMediaRequest(
    options,
    false,
    joinContextSections,
    accountBrandMediaDescriptor,
  );
  expect(output.tools).toEqual([tools[0]]);
  expect(output.messages[0]?.content).toEqual(content);
  expect(output.messages).toHaveLength(5);
  expect(output.messages[3]?.content).toEqual([ordinary]);
  expect(output.messages[4]).toBe(ordinaryResult);
  const ordinaryContext = [
    { name: 'ordinary', text: 'ordinary runtime context' },
  ];
  expect(output.messages[1]?.source).toEqual({
    kind: 'runtime-context',
    form: 'snapshot',
    sections: ordinaryContext,
  });
  expect(output.messages[1]?.content).toEqual([
    { type: 'text', text: joinContextSections(ordinaryContext) },
  ]);
  expect(JSON.stringify(output)).toContain('ordinary: retain');
  expect(JSON.stringify(output)).toContain('brand-media: personal ZIP guide');
  expect(JSON.stringify(output)).not.toContain(skillName);
  expect(JSON.stringify(output)).not.toContain('BrandMedia');
  const current = createUserMessage({
    content: [{ type: 'text', text: 'new ordinary request' }],
    source: { kind: 'user' },
  });
  const freshResult = createToolResultMessage({
    callId: brandCall.id,
    isError: false,
    content: [{ type: 'text', text: 'fresh authorized result' }],
  });
  const reinstalled = projectAccountBrandMediaRequest(
    {
      ...options,
      messages: [
        ...options.messages,
        current,
        createAssistantMessage({
          content: [brandCall],
          source: { provider: 'openai', model: 'placeholder' },
        }),
        freshResult,
      ],
    },
    true,
    joinContextSections,
    accountBrandMediaDescriptor,
    options.messages.length,
  );
  expect(reinstalled.tools).toEqual(tools);
  expect(reinstalled.messages).toContain(current);
  expect(reinstalled.messages.at(-1)).toBe(freshResult);
  expect(JSON.stringify(reinstalled)).not.toContain(
    'private BrandMedia records',
  );
  expect(JSON.stringify(reinstalled)).not.toContain(
    'old opaque BrandMedia arguments',
  );
});
