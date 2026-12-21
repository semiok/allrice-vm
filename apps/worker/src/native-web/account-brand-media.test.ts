import { createBrandMediaPolicy } from './account-capabilities/brand-media/policy.js';
import {
  createAccountGuestBrandMedia,
  type BrandMediaOrigin,
} from './account-capabilities/guest-control.js';
import { emptyMemoryDigest } from './account-capabilities/memory-frames.js';
import {
  executeNativeTool,
  loadFixtureToolRuntime,
} from '../../test/native-tool-call.fixture.js';
import {
  createFixtureSession,
  provideFixtureSessionQuery,
} from '../../test/native-session.fixture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { URL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  brandMediaTools,
  encodeEmployeeFileMention,
  encodeReferenceShortId,
  PersonalSkillDefinitionSchema,
  projectDEntryModelHistory,
  type BrandMediaHistoryProof,
  type DEntryEmployeeSessionBinding,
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
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import {
  createEveryScheduleRecord,
  renderRecurringReminderBatchFraming,
  ScheduleId,
} from '@deepseek-ai/dsh-schedule';
import { createScope } from '@deepseek-ai/dsh-scope';
import SessionStore, {
  appendPluginRecord,
  pluginRecordOf,
} from '@deepseek-ai/dsh-session-store';
import { SessionId, type SessionSeq } from '@deepseek-ai/dsh-session';
import SessionData from '@deepseek-ai/dsh-session-data-persisted';
import SessionProjections from '@deepseek-ai/dsh-session-projection';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import { joinContextSections } from '@deepseek-ai/dsh-system-prompt';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installModelDisclosureHistory } from './account-capabilities/model-disclosure.js';
import { DEntryDelegationToolName } from './account-delegation-wire.js';
import { installAccountEmployeeToolGuard } from './account-employee-tool-guard.js';
import { accountBrandMediaDescriptor } from './account-brand-media-descriptor.js';
import {
  accountDisclosurePolicy,
  brandMediaCompactionPolicy,
  accountHistoryRecord,
  brandMediaHistoryGrants,
  projectedBrandRequests,
  readAccountToolDisclosure,
} from './account-capabilities/tool-disclosure.js';
import {
  BrandMediaAuthorityUnconfirmed,
  createAccountBrandMedia,
  projectAccountBrandMediaRequest,
} from './account-brand-media.js';

async function loadFixtureSessionServices(ctx: Context) {
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionData);
  await ctx.plugin(SessionProjections);
}

const wire = brandMediaTools[0].dshWireName;
const { skillName } = accountBrandMediaDescriptor;
const vocationalWire = 'mcp__allrice__vocational_wechat_article_search';

it('carries BrandMedia source proof through the sealed journal and withholds legacy derivatives without proof', async () => {
  const ctx = new Context();
  try {
    await loadFixtureSessionServices(ctx);
    provideFixtureSessionQuery(ctx);
    const session = await createFixtureSession(ctx, SessionId(randomUUID()));
    const publication = installModelDisclosureHistory(ctx, z, {
      appendPluginRecord,
      pluginRecordOf,
    });
    const signal = AbortSignal.timeout(5_000);
    const grant = 'sha256:' + 'a'.repeat(64);
    const sources = [{ kind: 'topic' as const, id: randomUUID(), revision: 2 }];
    session.append('turn/start', { turn: 1 });
    const opening = session.append('step/start', { turn: 1, step: 1 });
    publication.record(
      session.id,
      { brandMediaGrant: grant, brandMediaHistory: sources },
      'assistant',
      { id: randomUUID(), cursor: opening.seq },
    );
    const model = { provider: 'fixture', model: 'model' };
    const current = session.append(
      'assistant/message',
      {
        message: createAssistantMessage({
          source: model,
          content: [{ type: 'text', text: 'current brand source' }],
        }),
        stream: [],
        turn: 1,
        step: 1,
      },
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn: 1, step: 1 });
    const compactionId = CompactionId('protected-brand-compact');
    const compacting = session.append('compaction/start', {
      compactionId,
      turn: 1,
    });
    publication.record(
      session.id,
      { brandMediaGrant: grant, brandMediaHistory: sources },
      'compaction',
    );
    const compactMessage = createUserMessage({
      source: { kind: 'compact-checkpoint', compactionId },
      content: [{ type: 'text', text: 'protected brand checkpoint' }],
    });
    const range = { start: current.seq, end: current.seq };
    const summary = session.append('compaction/summary', {
      compactionId,
      summary: [...compactMessage.content],
      rawOutput: [...compactMessage.content],
      shadowedRange: range,
      shadowedSeqs: [current.seq],
      shadowedTokenCount: 1,
      provider: model.provider,
      model: model.model,
      llmStreamCall: true,
    });
    const checkpoint = session.append('user/message', compactMessage, {
      sourceEventSeqs: [compacting.seq, summary.seq, current.seq],
      surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
    });
    session.append('compaction/end', { compactionId, turn: 1 });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    session.append('step/start', { turn: 2, step: 1 });
    const unstamped = session.append(
      'assistant/message',
      {
        message: createAssistantMessage({
          source: model,
          content: [
            {
              type: 'tool-call',
              id: 'retained-call' as ToolCallId,
              name: wire,
              arguments: '{"view":"topics"}',
            },
          ],
        }),
        stream: [],
        turn: 2,
        step: 1,
      },
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn: 2, step: 1 });
    session.append('step/start', { turn: 2, step: 2 });
    const derived = session.append(
      'assistant/message',
      {
        message: createAssistantMessage({
          source: model,
          content: [{ type: 'text', text: 'legacy paraphrase' }],
        }),
        stream: [],
        turn: 2,
        step: 2,
      },
      { surfaceOp: 'append' },
    );
    const materialPin = {
      kind: 'quote' as const,
      encoded: encodeEmployeeFileMention({
        threadId: randomUUID(),
        label: 'Fixed material',
        pin: {
          kind: 'material',
          sourceId: randomUUID(),
          revisionId: randomUUID(),
          revision: 1,
          checksum: 'sha256:' + 'e'.repeat(64),
        },
      }),
    };
    publication.record(
      session.id,
      { materialHistory: [materialPin] },
      'assistant',
      { id: randomUUID(), cursor: derived.seq },
    );
    appendPluginRecord(session, accountHistoryRecord, {
      phase: 'relay',
      anchor: derived.seq,
      messageId: randomUUID(),
      claims: {},
      modelDisclosure: {
        brandMedia: { rootNativeSessionId: session.id, grant, sources },
        materialHistory: [materialPin],
      },
    });
    const events = await session.readEvents();
    const rawPage = {
      cursor: events.at(-1)!.seq,
      hasMore: false,
      records: events.map((event) => ({ type: 'event', event })),
    };
    const page = await publication.read(session.id, rawPage, signal);
    expect(page).toBeDefined();
    const internal = events.filter(({ type }) =>
      [
        'plugin:allrice/model-disclosure',
        'plugin:allrice/account-history-proof',
      ].includes(type),
    );
    expect(internal).toHaveLength(4);
    const visibility = page!.proofs.map(({ unconfirmed }) => !unconfirmed);
    const projected = projectDEntryModelHistory(rawPage, page!, visibility);
    const publicBytes = JSON.stringify(projected);
    expect(publicBytes).not.toContain(grant);
    expect(publicBytes).not.toContain(sources[0]!.id);
    expect(publicBytes).not.toContain(materialPin.encoded);
    expect(publicBytes).not.toContain('plugin:allrice/model-disclosure');
    expect(publicBytes).not.toContain('plugin:allrice/account-history-proof');
    for (const event of internal) {
      const frame = { type: 'event', event };
      const disclosure = await publication.read(session.id, frame, signal);
      expect(disclosure?.proofs).toEqual([{ unconfirmed: true }]);
      expect(projectDEntryModelHistory(frame, disclosure!, [false])).toEqual({
        type: 'event',
        event: {
          seq: event.seq,
          type: 'plugin:allrice/history-unavailable',
          time: 0,
          ignorable: true,
          data: null,
        },
      });
    }
    expect(page?.sourceNativeSessionId).toBe(session.id);
    const bySequence = new Map(page?.records);
    for (const { seq } of [current, summary, checkpoint])
      expect(page?.proofs[bySequence.get(seq)!]).toMatchObject({
        brandMedia: { rootNativeSessionId: session.id, grant, sources },
      });
    for (const { seq } of [unstamped, derived])
      expect(page?.proofs[bySequence.get(seq)!]).toEqual({ unconfirmed: true });
  } finally {
    await ctx.fiber.dispose();
  }
});

it('keeps the committed memory input across native steers while BrandMedia requires one claim', async () => {
  const url = new URL(
    '../../dsh/allrice-native-web-owner.mjs',
    import.meta.url,
  );
  const { observeDelegatedInputs } = (await import(url.href)) as {
    observeDelegatedInputs(scope: object): {
      brandMediaOrigin(id: string, phase: 'assembly' | 'dispatch'): unknown;
      personalMemoryInput(id: string): string | undefined;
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
  expect(proof.personalMemoryInput(session.id)).toBeUndefined();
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
  const steer = {
    id: 'steered-prompt',
    source: { ...message.source, rpcId: 'native-steer' },
  };
  events.get('agent/inbox/claimed')!({ agent, message: steer, turn: 1 });
  events.get('session/event')!(session, { type: 'user/message', data: steer });
  expect(proof.brandMediaOrigin(session.id, 'assembly')).toBeNull();
  expect(proof.brandMediaOrigin(session.id, 'dispatch')).toBeNull();
  expect(proof.personalMemoryInput(session.id)).toBe(message.id);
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
  expect(proof.personalMemoryInput(session.id)).toBeUndefined();
});

it('distinguishes unconfirmed grant reads, definitive denial, and cancellation at skill load and dispatch', async () => {
  const ctx = new Context();
  const lifetime = new AbortController();
  const fetchGrant = vi.spyOn(globalThis, 'fetch');
  try {
    await loadFixtureSessionServices(ctx);
    await loadFixtureToolRuntime(ctx);
    await ctx.plugin(SkillRegistry, {}).await();
    const session = await createFixtureSession(ctx, SessionId(randomUUID()));
    const agent = { id: session.id, session } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    const message = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '@brand-media' }],
    });
    const brandGrant = 'sha256:' + 'a'.repeat(64);
    const scope = new AbortController().signal;
    const origin = ((_id: string, phase: 'assembly' | 'dispatch') =>
      phase === 'assembly'
        ? scope
        : {
            signal: scope,
            rootSessionId: session.id,
            requestId: randomUUID(),
            messageId: message.id,
            cursor: 2,
          }) as BrandMediaOrigin;
    const brand = await createAccountGuestBrandMedia(
      ctx,
      {
        host: {
          personId: randomUUID(),
          organizationId: randomUUID(),
          vmId: randomUUID(),
          instanceId: randomUUID(),
          generation: randomUUID(),
          leaseEpoch: 1,
        },
        secret: 'control-fixture',
        reverseOrigin: 'https://account-control.invalid',
        egressCapability: 'fixture',
        brandMedia: accountBrandMediaDescriptor,
      },
      lifetime.signal,
      () => origin,
      z,
    );
    await brand.observe(agent, scope, true, { grant: brandGrant });
    fetchGrant
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ grant: brandGrant }));
    const options = { scope: agent };
    expect(await ctx.skills.list(options)).toContainEqual(
      expect.objectContaining({ name: skillName }),
    );
    expect(fetchGrant).toHaveBeenCalledTimes(2);
    fetchGrant.mockClear();
    fetchGrant
      .mockRejectedValueOnce(new TypeError('temporary transport failure'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(ctx.skills.get(skillName, options)).rejects.toBeInstanceOf(
      BrandMediaAuthorityUnconfirmed,
    );
    expect(fetchGrant).toHaveBeenCalledTimes(2);
    fetchGrant.mockClear();
    fetchGrant.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(ctx.skills.get(skillName, options)).resolves.toBeUndefined();
    expect(fetchGrant).toHaveBeenCalledOnce();

    const request = {
      provider: 'fixture',
      model: 'model',
      sessionId: session.id,
      signal: scope,
      messages: [message],
      tools: [accountBrandMediaDescriptor.readTool],
    } satisfies GenerateOptions;
    fetchGrant.mockResolvedValueOnce(Response.json({ grant: brandGrant }));
    expect((await brand.prepare(request, joinContextSections)).grant).toBe(
      brandGrant,
    );
    const execute = vi.fn(async () => 'released');
    const denied = vi.fn();
    const check = (signal = scope) =>
      brand.execute(agent, scope, signal, execute, denied);
    fetchGrant.mockClear();
    fetchGrant
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new TypeError('temporary transport failure'));
    await expect(check()).rejects.toBeInstanceOf(
      BrandMediaAuthorityUnconfirmed,
    );
    expect(fetchGrant).toHaveBeenCalledTimes(2);
    expect(denied).not.toHaveBeenCalled();

    fetchGrant.mockClear();
    fetchGrant.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(check()).rejects.toThrow();
    expect(fetchGrant).toHaveBeenCalledOnce();
    expect(denied).toHaveBeenCalledOnce();

    fetchGrant.mockClear();
    const cancelled = new AbortController();
    const reason = new DOMException('Stopped by the caller', 'AbortError');
    fetchGrant.mockImplementationOnce(async () => {
      cancelled.abort(reason);
      throw new TypeError('transport closed');
    });
    await expect(check(cancelled.signal)).rejects.toBe(reason);
    expect(fetchGrant).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  } finally {
    fetchGrant.mockRestore();
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it.for(['context pressure', 'model switch'])(
  'checks protected Brand history before user/message on %s compaction',
  async (reason) => {
    const ctx = new Context();
    const lifetime = new AbortController();
    const fetchControl = vi.spyOn(globalThis, 'fetch');
    try {
      await loadFixtureSessionServices(ctx);
      const session = await createFixtureSession(ctx, SessionId(randomUUID()));
      const agent = { id: session.id, session, status: 'running' } as Agent;
      const signal = lifetime.signal;
      const source = { provider: 'fixture', model: 'historical' };
      const summaryRoute = {
        provider: 'fixture',
        model: reason === 'model switch' ? 'selected' : 'historical',
      };
      const grant = 'sha256:' + '7'.repeat(64);
      const article = {
        kind: 'article' as const,
        id: randomUUID(),
        revision: 3,
      };
      const root = { sessionId: session.id };
      const handlers = new Map<string, (...args: unknown[]) => unknown>();
      const scope = {
        agents: new Map([[session.id, agent]]),
        sessions: new Map([[session.id, session]]),
        on(event: string, handle: (...args: unknown[]) => unknown) {
          handlers.set(event, handle);
        },
        sessionQuery: {
          async observeSession() {
            return {
              source: 'live',
              cursor: session.seq - 1,
              header: session.header,
              events: session.snapshotEvents(),
              inheritedEventCount: session.inheritedEventCount,
              [Symbol.dispose]() {},
            };
          },
        },
      };
      const native = await import(
        new URL('../../dsh/native-input-origin.mjs', import.meta.url).href
      );
      const proofs = native.observeDelegatedInputs(scope);
      const brand = await createAccountGuestBrandMedia(
        ctx,
        {
          host: {
            personId: randomUUID(),
            organizationId: randomUUID(),
            vmId: randomUUID(),
            instanceId: randomUUID(),
            generation: randomUUID(),
            leaseEpoch: 1,
          },
          secret: 'control-fixture',
          reverseOrigin: 'https://account-control.invalid',
          egressCapability: 'fixture',
          brandMedia: accountBrandMediaDescriptor,
        },
        signal,
        () => proofs.brandMediaOrigin,
        z,
      );
      const policy = createBrandMediaPolicy(brand, () => undefined);

      session.append('turn/start', { turn: 1 });
      const step = session.append('step/start', { turn: 1, step: 1 });
      const history = {
        phase: 'assistant',
        anchor: step.seq,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        modelMemoryDigest: emptyMemoryDigest,
        brandMediaGrant: {
          sessionId: session.id,
          grant,
          version: 1,
          human: true,
          replayed: false,
          history: [article],
        },
      } as const;
      appendPluginRecord(session, accountHistoryRecord, history);
      const reply = createAssistantMessage({
        source,
        content: [{ type: 'text', text: '压缩应保留的品牌稿件' }],
      });
      session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: reply,
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      session.append('step/end', { turn: 1, step: 1 });
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });

      const opened = session.append('turn/start', { turn: 2 });
      handlers.get('session/event')!(session, opened);
      const requestId = randomUUID();
      const pending = createUserMessage({
        source: {
          kind: 'user',
          rpcId: requestId,
          principal: { kind: 'allrice-d-entry', scopeId: randomUUID() },
        } as UserMessage['source'],
        content: [{ type: 'text', text: '1' }],
      });
      handlers.get('agent/inbox/claimed')!({
        agent,
        message: pending,
        turn: 2,
      });
      const { seq: cursor } = session.append('compaction/start', {
        compactionId: CompactionId('before-input'),
        turn: 2,
      });
      expect(
        session
          .snapshotEvents()
          .some(
            (event) =>
              event.type === 'user/message' && event.data.id === pending.id,
          ),
      ).toBe(false);
      expect(proofs.brandMediaOrigin(session.id, 'dispatch')).toBeNull();
      const admitted = await native.observePromptOrigins(
        scope,
        session,
        cursor,
        2,
        'compaction',
        proofs,
        signal,
        (occurrence: { messageId: string }) =>
          occurrence.messageId === pending.id,
      );
      expect(admitted).toMatchObject({
        rootSessionId: session.id,
        prompts: [{ ...root, messageId: pending.id, requestId }],
        delegated: false,
      });
      const request = {
        ...summaryRoute,
        ...root,
        signal,
        purpose: 'compaction',
        messages: [reply],
        tools: [accountBrandMediaDescriptor.readTool],
      } satisfies GenerateOptions;
      const args = {
        original: request,
        request,
        agent,
        events: session.snapshotEvents(),
        human: true,
        join: joinContextSections,
        signal,
      };
      expect(await policy.projectHistory(args)).toBeUndefined();
      expect(fetchControl).not.toHaveBeenCalled();

      const reads: string[] = [];
      fetchControl.mockImplementation(async (_url, config) => {
        const body = JSON.parse(String(config?.body));
        reads.push(body.command);
        switch (body.command) {
          case 'read-brand-media-grant':
            expect(body.args).toEqual({ id: session.id });
            return Response.json({ grant });
          case 'brand-media':
            expect(body.args).toEqual({
              id: session.id,
              requestId,
              messageId: pending.id,
              cursor,
              read: { grant, input: { history: [article] } },
            });
            return Response.json({ result: [article] });
          default:
            throw Error('Unexpected account control command');
        }
      });
      const restored = await policy.projectHistory({
        ...args,
        compactionInput: { ...admitted.prompts[0], cursor },
      });
      expect(restored).toMatchObject({
        request: { purpose: 'compaction', tools: [], messages: [reply] },
        grant,
        history: [article],
      });
      expect(reads).toEqual(['read-brand-media-grant', 'brand-media']);
      expect(policy.permitsExecution(agent, signal, wire)).toBe(false);
    } finally {
      fetchControl.mockRestore();
      lifetime.abort();
      await ctx.fiber.dispose();
    }
  },
);

it('restores current Brand history for an unselected human input and native compaction without restoring its tools', async () => {
  const ctx = new Context();
  const lifetime = new AbortController();
  try {
    await loadFixtureSessionServices(ctx);
    const session = await createFixtureSession(ctx, SessionId(randomUUID()));
    const agent = { id: session.id, session } as Agent;
    const continued = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: '1' }],
    });
    const grant = 'sha256:' + 'a'.repeat(64);
    let liveGrant: string | null = grant;
    const article = { kind: 'article', id: randomUUID(), revision: 1 } as const;
    const readGrant = vi.fn(async () => liveGrant);
    let readable: readonly BrandMediaHistoryProof[] = [article];
    const read = vi.fn(async () => readable);
    const brand = createAccountBrandMedia(
      ctx,
      { input: () => continued.id, grant: readGrant, read },
      lifetime.signal,
      accountBrandMediaDescriptor,
    );
    const policy = createBrandMediaPolicy(brand, () => undefined);
    const signal = lifetime.signal;
    const model = { provider: 'fixture', model: 'model' };
    const reply = createAssistantMessage({
      source: model,
      content: [{ type: 'text', text: 'Protected earlier article' }],
    });
    session.append('turn/start', { turn: 1 });
    const step = session.append('step/start', { turn: 1, step: 1 });
    const assistantProof = {
      phase: 'assistant',
      anchor: step.seq,
      claims: {},
      disclosurePolicy: accountDisclosurePolicy,
      modelMemoryDigest: emptyMemoryDigest,
      brandMediaGrant: {
        sessionId: session.id,
        grant,
        version: 1,
        human: true,
        replayed: false,
        history: [article],
      },
    } as const;
    appendPluginRecord(session, accountHistoryRecord, assistantProof);
    const previous = session.append(
      'assistant/message',
      {
        turn: 1,
        step: 1,
        message: reply,
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    session.append('step/end', { turn: 1, step: 1 });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    session.append('user/message', continued, { surfaceOp: 'append' });
    const base = {
      ...model,
      signal,
      sessionId: session.id,
      messages: [reply, continued],
      tools: [accountBrandMediaDescriptor.readTool],
    } satisfies GenerateOptions;
    const project = (request: GenerateOptions) =>
      policy.projectHistory({
        original: request,
        request,
        agent,
        events: session.snapshotEvents(),
        human: true,
        join: joinContextSections,
        signal,
      });
    expect(
      await policy.observeTools({
        agent,
        context: { scope: agent, agent, signal },
        human: true,
        memory: true,
        retain: false,
      }),
    ).toBe(false);
    expect(readGrant).not.toHaveBeenCalled();
    const next = await project(base);
    expect(next).toMatchObject({
      request: { messages: [reply, continued], tools: [] },
      grant,
      history: [article],
    });
    expect(policy.permitsExecution(agent, signal, wire)).toBe(false);

    const compactionId = CompactionId('native-brand-history');
    const opening = session.append('compaction/start', {
      compactionId,
      turn: 2,
    });
    const compaction = await project({
      ...base,
      purpose: 'compaction',
      messages: [reply],
      tools: undefined,
    });
    expect(compaction).toMatchObject({
      request: { messages: [reply] },
      grant,
      history: [article],
    });
    expect(compaction?.request.tools).toBeUndefined();
    expect(compaction?.memoryFrames).toBeUndefined();
    expect(readGrant).toHaveBeenLastCalledWith(
      agent,
      expect.any(AbortSignal),
      'dispatch',
    );

    function commitCheckpoint(
      compactionId: CompactionId,
      anchor: SessionSeq,
      source: SessionSeq,
      title: string,
      receipt: ReturnType<typeof brandMediaHistoryGrants.get>,
    ) {
      const compactionProof = {
        phase: 'compaction',
        anchor,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        protectedKinds: ['personal-memory'],
        brandMediaGrant: receipt,
      } as const;
      appendPluginRecord(session, accountHistoryRecord, compactionProof);
      const checkpoint = createUserMessage({
        source: { kind: 'compact-checkpoint', compactionId },
        content: [{ type: 'text', text: title }],
      });
      const range = { start: source, end: source };
      const summary = session.append('compaction/summary', {
        compactionId,
        summary: checkpoint.content,
        rawOutput: checkpoint.content,
        shadowedRange: range,
        shadowedSeqs: [source],
        shadowedTokenCount: 1,
        provider: model.provider,
        model: model.model,
        llmStreamCall: true,
      });
      session.append('user/message', checkpoint, {
        sourceEventSeqs: [anchor, summary.seq, source],
        surfaceOp: { op: 'replace', startSeq: range.start, endSeq: range.end },
      });
      session.append('compaction/end', { compactionId, turn: 2 });
      return checkpoint;
    }
    const firstReceipt = brandMediaHistoryGrants.get(compaction!.request);
    const checkpoint = commitCheckpoint(
      compactionId,
      opening.seq,
      previous.seq,
      'Protected compacted article',
      firstReceipt,
    );
    const compacted = { ...base, messages: [checkpoint, continued] };
    expect(await project(compacted)).toMatchObject({
      request: { messages: [checkpoint, continued], tools: [] },
      grant,
      history: [article],
    });
    const edited = { kind: 'article', id: randomUUID(), revision: 1 } as const;
    const material = {
      kind: 'quote',
      encoded: encodeEmployeeFileMention({
        threadId: randomUUID(),
        label: '固定参考资料',
        pin: {
          kind: 'material',
          sourceId: randomUUID(),
          revisionId: randomUUID(),
          revision: 1,
          checksum: 'sha256:' + 'c'.repeat(64),
        },
      }),
    } as const;
    const anotherReply = createAssistantMessage({
      source: model,
      content: [{ type: 'text', text: '另一个稿件和固定资料' }],
    });
    const otherStep = session.append('step/start', { turn: 2, step: 1 });
    const other = session.append(
      'assistant/message',
      {
        turn: 2,
        step: 1,
        message: anotherReply,
        stream: [],
      },
      { surfaceOp: 'append' },
    );
    expect(other.seq).toBeGreaterThan(otherStep.seq);
    session.append('step/end', { turn: 2, step: 1 });
    const extra = CompactionId('native-mixed-source-history');
    const started = session.append('compaction/start', {
      compactionId: extra,
      turn: 2,
    });
    const mixed = commitCheckpoint(
      extra,
      started.seq,
      other.seq,
      '不可拆分的组合摘要',
      {
        ...firstReceipt!,
        history: [edited, material],
      },
    );
    const combined = { ...base, messages: [checkpoint, mixed, continued] };
    readable = [article, edited, material];
    expect(await project(combined)).toMatchObject({
      request: { messages: combined.messages },
      grant,
      history: [article, edited, material],
    });
    for (const remaining of [
      [article, { ...edited, revision: 2 }, material],
      [article, edited],
    ]) {
      readable = remaining;
      const projected = await project(combined);
      expect(projected).toMatchObject({
        request: { messages: [checkpoint, continued], tools: [] },
        grant,
        history: [article],
      });
      expect(brandMediaHistoryGrants.get(projected!.request)?.history).toEqual([
        article,
      ]);
    }
    liveGrant = null;
    expect(await project(combined)).toBeUndefined();
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it('withdraws the previous BrandMedia listing on an ordinary turn without reading its grant', async () => {
  const ctx = new Context();
  const lifetime = new AbortController();
  try {
    await loadFixtureSessionServices(ctx);
    await loadFixtureToolRuntime(ctx);
    await ctx.plugin(SkillRegistry, {}).await();
    const session = await createFixtureSession(ctx, SessionId(randomUUID()));
    const agent = { id: session.id, session } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    const grant = vi.fn(async () => 'sha256:' + 'a'.repeat(64));
    const brand = createAccountBrandMedia(
      ctx,
      { input: () => undefined, grant, read: vi.fn() },
      lifetime.signal,
      accountBrandMediaDescriptor,
    );
    const branded = new AbortController().signal;
    const ordinary = new AbortController().signal;
    const receipt = { grant: await grant() };
    const policy = createBrandMediaPolicy(brand, ({ signal }) =>
      signal === branded ? receipt : undefined,
    );
    const observe = (signal: AbortSignal) =>
      policy.observeTools({
        agent,
        context: { scope: agent, agent, signal },
        human: true,
        memory: true,
        retain: false,
      });
    expect(await observe(branded)).toBe(true);
    expect(await ctx.skills.list({ scope: agent })).toEqual([
      expect.objectContaining({ name: skillName }),
    ]);
    grant.mockClear();
    expect(await observe(ordinary)).toBe(false);
    expect(branded.aborted).toBe(false);
    expect(policy.definition(agent, wire)).toBeUndefined();
    expect(await ctx.skills.list({ scope: agent })).toEqual([]);
    expect(grant).not.toHaveBeenCalled();
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it.for([
  'delegation',
  'team return',
  'goal',
  'schedule',
  'mixed',
  'subagent',
  'automation input',
] as const)(
  'separates personal memory verification from BrandMedia authority (%s)',
  async (turnKind) => {
    const ctx = new Context();
    const lifetime = new AbortController();
    await loadFixtureSessionServices(ctx);
    const parent =
      turnKind === 'subagent'
        ? await createFixtureSession(ctx, SessionId('native-parent'))
        : undefined;
    const session = await createFixtureSession(
      ctx,
      SessionId('memory-replay'),
      {
        ...(parent && {
          meta: { parentSession: parent.id, origin: 'subagent' },
        }),
      },
    );
    provideFixtureSessionQuery(ctx);
    if (parent) expect(session.header.parentSession).toBe(parent.id);
    const agent = { id: session.id, session } as Agent;
    const grant = vi.fn(async () => null);
    const read = vi.fn();
    const brand = createAccountBrandMedia(
      ctx,
      { input: () => undefined, grant, read },
      lifetime.signal,
      accountBrandMediaDescriptor,
    );
    const signal = lifetime.signal;
    const memoryDigest = 'sha256:' + 'a'.repeat(64);
    const route = { provider: 'fixture', model: 'model' };
    const append = { surfaceOp: 'append' } as const;
    const input = (text: string) =>
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      });
    const addReply = (
      turn: number,
      step: number,
      skill: string,
      pins?: {
        grant: string | null;
        history: BrandMediaHistoryProof[];
      },
    ) => {
      const { seq } = session.append('step/start', { turn, step });
      appendPluginRecord(session, accountHistoryRecord, {
        phase: 'assistant',
        anchor: seq,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        modelMemoryDigest: memoryDigest,
        ...(pins && {
          brandMediaGrant: {
            ...pins,
            version: 1,
            sessionId: agent.id,
            human: true,
            replayed: false,
          },
        }),
      });
      const callId = `call-${turn}-${step}` as ToolCallId;
      const message = createAssistantMessage({
        source: route,
        content: [
          {
            type: 'tool-call',
            id: callId,
            name: 'skill',
            arguments: JSON.stringify({ name: skill }),
          },
        ],
      });
      const result = createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `Loaded ${skill}` }],
        isError: false,
      });
      session.append(
        'assistant/message',
        { turn, step, message, stream: [] },
        append,
      );
      session.append('tool/result', { turn, step, message: result }, append);
      session.append('step/end', { turn, step });
      return [message, result] as const;
    };
    try {
      session.append('turn/start', { turn: 1 });
      session.append('user/message', input('Earlier human turn'), append);
      const brandReply = addReply(1, 1, 'protected-brand-result', {
        grant: 'sha256:' + 'b'.repeat(64),
        history: [],
      });
      const materialReply = addReply(1, 2, 'protected-material-result', {
        grant: null,
        history: [
          {
            kind: 'link',
            url:
              'https://allricevm.bplabs.xyz/r/' +
              encodeReferenceShortId('a0000000-0000-4000-8000-000000000001'),
          },
        ],
      });
      session.append('turn/start', { turn: 2 });
      const current = input('Complete the current task');
      session.append('user/message', current, append);
      const ordinary = addReply(2, 1, 'campaign-plan');
      const eligible = turnKind === 'delegation' || turnKind === 'team return';
      await brand.observe(
        agent,
        signal,
        !['team return', 'goal', 'schedule', 'mixed'].includes(turnKind),
        undefined,
        undefined,
        false,
        eligible || turnKind === 'subagent' || turnKind === 'automation input',
      );
      const projected = await brand.prepare(
        {
          ...route,
          signal,
          sessionId: agent.id,
          messages: session.deriveMessages(),
        },
        joinContextSections,
        turnKind === 'automation input' ? current.id : undefined,
        undefined,
        current.id,
      );
      expect(projected.grant).toBeUndefined();
      expect(projected.history).toBeUndefined();
      expect(brandMediaHistoryGrants.has(projected.request)).toBe(false);
      expect(brand.hasDispatchGrant(agent, signal, wire)).toBe(false);
      expect(grant).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
      expect(projected.memoryFrames).toEqual(
        eligible
          ? [{ messageId: ordinary[0].id, digest: memoryDigest }]
          : undefined,
      );
      const ids = projected.request.messages.map(({ id }) => id);
      for (const { id } of [...brandReply, ...materialReply])
        expect(ids).not.toContain(id);
      for (const { id } of ordinary) {
        if (eligible) expect(ids).toContain(id);
        else expect(ids).not.toContain(id);
      }
    } finally {
      lifetime.abort();
      await ctx.fiber.dispose();
    }
  },
);

it('registers the original rc.2 tool and Skill only in the authorized employee scope', async () => {
  const ctx = new Context();
  await ctx.plugin(SessionStore).await();
  await loadFixtureToolRuntime(ctx);
  provideFixtureSessionQuery(ctx);
  await ctx.plugin(SkillRegistry, {}).await();
  const lifetime = new AbortController();
  async function employee(name: string) {
    const session = await createFixtureSession(ctx, SessionId(name));
    const agent = { id: session.id, session } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    return agent;
  }
  const a = await employee('brand-a');
  const b = await employee('brand-b');
  const resumed = await employee('resumed-brand-a');
  const cold = await employee('cold-brand-a');
  Object.defineProperty(cold, 'session', {
    value: {
      requestHeader: () => ({ tools: [ctx.tools.get(wire, a)] }),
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
    const invalid = await brand.execute(a, signal, signal, () =>
      executeNativeTool(ctx.tools, {
        agent: a,
        signal,
        name: wire,
        arguments: { view: 'topic', month: null },
        callId: 'invalid-brand-view' as ToolCallId,
      }),
    );
    expect(invalid).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: 'Error: view 必须为 topics | articles | article | calendar。',
        },
      ],
    });
    expect(read).not.toHaveBeenCalled();
    const received = await brand.execute(a, signal, signal, () =>
      executeNativeTool(ctx.tools, {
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

it.for(['empty topics', 'empty calendar', 'records', 'file', 'reference'])(
  'keeps a BrandMedia reply for “1” only with current provenance (%s)',
  async (sourceKind, { task }) => {
    const protectedDeliveries = { checked: 0, count: 0 };
    Object.assign(task.meta, {
      dshGoldenReplay: {
        protectedDeliveriesAfterRevocation: protectedDeliveries,
      },
    });
    const assertCropped = (
      outgoing: GenerateOptions['messages'],
      visible: GenerateOptions['messages'],
      protectedMessages: GenerateOptions['messages'],
    ) => {
      protectedDeliveries.checked += protectedMessages.length;
      protectedDeliveries.count += outgoing.filter(
        (message) =>
          !visible.some((allowed) => isDeepStrictEqual(message, allowed)),
      ).length;
      expect(outgoing).toEqual(visible);
    };
    const ctx = new Context();
    await loadFixtureSessionServices(ctx);
    await loadFixtureToolRuntime(ctx);
    await ctx.plugin(SkillRegistry, {}).await();
    const session = await createFixtureSession(
      ctx,
      SessionId('brand-conversation'),
      {},
    );
    const agent = { id: session.id, session } as Agent;
    Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
    provideFixtureSessionQuery(ctx);
    const lifetime = new AbortController();
    const input = (text: string) =>
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text }],
      });
    const fileId = 'a0000000-0000-4000-8000-000000000001';
    const first = input(
      '/brand-topic 敦煌当代美术馆' +
        (sourceKind === 'file'
          ? '\n' +
            encodeEmployeeFileMention({
              threadId: fileId,
              label: '企业资料',
              pin: {
                kind: 'deliverable',
                objectId: fileId,
                checksum: 'sha256:' + 'a'.repeat(64),
              },
            })
          : sourceKind === 'reference'
            ? ' https://allricevm.bplabs.xyz/r/' +
              encodeReferenceShortId(fileId)
            : ''),
    );
    const view = sourceKind === 'empty calendar' ? 'calendar' : 'topics';
    const next = input('1');
    const oldGrant = 'sha256:' + 'a'.repeat(64);
    let grant: string | null = oldGrant;
    let human = first;
    let readable = true;
    let referenceReadable = true;
    const brand = createAccountBrandMedia(
      ctx,
      {
        input: () => human.id,
        grant: async () => grant,
        read: vi.fn(async (_agent, _grant, args) =>
          readable && args && typeof args === 'object' && 'history' in args
            ? (args.history as BrandMediaHistoryProof[]).filter(
                ({ kind }) => kind !== 'link' || referenceReadable,
              )
            : [],
        ),
      },
      lifetime.signal,
      accountBrandMediaDescriptor,
    );
    const append = { surfaceOp: 'append' } as const;
    try {
      session.append('turn/start', { turn: 1 });
      session.append('user/message', first, append);
      const source = { provider: 'openai-codex', model: 'gpt-6.2-sol' };
      const options = {
        ...source,
        sessionId: agent.id,
        signal: new AbortController().signal,
        messages: [first],
        tools: [
          accountBrandMediaDescriptor.readTool,
          ...[
            'schedule_create',
            'schedule_edit',
            'schedule_list',
            'web_search',
          ].map((name) => ({ name, description: name, parameters: {} })),
        ],
      } satisfies GenerateOptions;
      await brand.observe(agent, options.signal);
      const original = await brand.prepare(options, joinContextSections);
      const brandMediaGrant = brandMediaHistoryGrants.get(original.request);
      expect(original.memoryFrames).toEqual([]);
      expect(brandMediaGrant).toEqual({
        sessionId: agent.id,
        grant: oldGrant,
        version: 1,
        human: true,
        replayed: false,
        history: [],
      });
      const memoryDigest = 'sha256:' + 'b'.repeat(64);
      const record = (step: number, confirmed = true) => {
        const { seq } = session.append('step/start', { turn: 1, step });
        const proof = {
          phase: 'assistant',
          anchor: seq,
          claims: {},
          disclosurePolicy: accountDisclosurePolicy,
          brandMediaGrant,
          ...(confirmed && { modelMemoryDigest: memoryDigest }),
        } as const;
        appendPluginRecord(session, accountHistoryRecord, proof);
      };
      const callId = 'brand-lookup' as ToolCallId;
      const call = createAssistantMessage({
        source,
        content: [
          ...(sourceKind === 'reference'
            ? [{ type: 'text' as const, text: '资料链接的可见正文' }]
            : []),
          {
            type: 'tool-call',
            id: callId,
            name: wire,
            arguments: JSON.stringify({ view }),
          },
        ],
      });
      const result = createToolResultMessage({
        callId,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              view,
              items:
                sourceKind === 'records' || sourceKind === 'reference'
                  ? [
                      {
                        id: fileId,
                        revision: 1,
                        instanceId: fileId,
                        workspaceId: fileId,
                        sourceRunId: fileId,
                        direction: 'Fixture brand topic',
                        references: [],
                        createdAt: '2026-12-01T12:00:00.000Z',
                        updatedAt: '2026-12-01T12:00:00.000Z',
                        candidate: {
                          title: '企业内部选题材料',
                          summary: 'fixture',
                        },
                      },
                    ]
                  : [],
              ...(view === 'topics' && { nextCursor: null }),
            }),
          },
        ],
        isError: false,
      });
      const answer = createAssistantMessage({
        source,
        content: [{ type: 'text', text: '1. 敦煌的一天\n2. 展览背后的团队' }],
      });
      record(1);
      session.append(
        'assistant/message',
        { turn: 1, step: 1, message: call, stream: [] },
        append,
      );
      session.append(
        'tool/result',
        { turn: 1, step: 1, message: result },
        append,
      );
      session.append('step/end', { turn: 1, step: 1 });
      if (sourceKind === 'records' || sourceKind === 'reference') {
        const resumeStep = () =>
          brand.prepare(
            {
              ...options,
              messages: [first, call, result],
            },
            joinContextSections,
          );
        const current = await resumeStep();
        expect(current.request.messages).toContainEqual(result);
        expect(current.history).toEqual(
          expect.arrayContaining([{ kind: 'topic', id: fileId, revision: 1 }]),
        );
        expect(current.request.tools?.map(({ name }) => name)).toEqual([
          wire,
          'schedule_list',
        ]);
        expect(brand.blocksProtectedTransfer(agent, options.signal)).toBe(true);
        if (sourceKind === 'reference') {
          expect(current.history).toContainEqual(
            expect.objectContaining({ kind: 'link' }),
          );
          referenceReadable = false;
          const changed = await resumeStep();
          assertCropped(changed.request.messages, [first], [call, result]);
          expect(changed.history).toBeUndefined();
          referenceReadable = true;
        }
        // The installation stays mounted while the actual record is revoked.
        readable = false;
        const denied = await resumeStep();
        assertCropped(denied.request.messages, [first], [call, result]);
        expect(denied.history).toBeUndefined();
        readable = true;
      }
      const unconfirmed = createAssistantMessage({
        source,
        content: [{ type: 'text', text: '没有经过实际模型首写的旧摘要' }],
      });
      record(2, false);
      session.append(
        'assistant/message',
        { turn: 1, step: 2, message: unconfirmed, stream: [] },
        append,
      );
      session.append('step/end', { turn: 1, step: 2 });
      record(3);
      session.append(
        'assistant/message',
        { turn: 1, step: 3, message: answer, stream: [] },
        append,
      );
      session.append('step/end', { turn: 1, step: 3 });
      session.append('turn/start', { turn: 2 });
      session.append('user/message', next, append);
      human = next;
      const send = async (
        human = true,
        tail: GenerateOptions['messages'] = [],
      ) => {
        const signal = new AbortController().signal;
        await brand.observe(agent, signal, true, undefined, undefined, human);
        return brand.prepare(
          {
            ...options,
            signal,
            messages: [first, call, result, unconfirmed, answer, next, ...tail],
          },
          joinContextSections,
        );
      };
      const live = await send();
      const historical =
        sourceKind === 'reference'
          ? [
              {
                ...call,
                content: [{ type: 'text', text: '资料链接的可见正文' }],
                source: {
                  kind: 'model',
                  provider: source.provider,
                  model: source.model,
                },
              },
            ]
          : [];
      expect(live.request.messages).toEqual([
        first,
        ...historical,
        answer,
        next,
      ]);
      expect(live.memoryFrames).toContainEqual({
        messageId: answer.id,
        digest: memoryDigest,
      });
      expect(brand.searchGrant(agent, next.id)).toBe(oldGrant);
      expect(brand.hasProtectedContext(agent, live.request.signal!)).toBe(true);
      expect(brand.blocksProtectedTransfer(agent, live.request.signal!)).toBe(
        true,
      );
      expect(live.request.tools?.map(({ name }) => name)).toEqual([
        wire,
        'schedule_list',
      ]);
      expect(projectedBrandRequests.has(live.request)).toBe(false);
      if (sourceKind === 'records') {
        expect(live).toMatchObject({
          history: [{ kind: 'topic', id: fileId, revision: 1 }],
        });
        const transfers = [
          'web_search',
          'schedule_create',
          'schedule_edit',
          DEntryDelegationToolName,
          'subagent',
        ];
        const dispatch = vi.fn(async () => 'dispatched');
        const admitted = new Map(
          transfers.map((name) => {
            const definition = defineTool({
              name,
              description: name,
              parameters:
                name === 'schedule_create'
                  ? { target: { type: 'string', required: true } }
                  : {},
              output: {
                schema: { type: 'string' },
                render: (_args, text) => [{ type: 'text', text }],
              },
              execute: dispatch,
            });
            ctx.tools.register(definition);
            return [name, definition];
          }),
        );
        installAccountEmployeeToolGuard(ctx, {
          admitted: () => admitted,
          capabilities: [createBrandMediaPolicy(brand)],
          delegationDepthOf: () => 0,
          readCurrent: async () => ({
            binding: {} as DEntryEmployeeSessionBinding,
            revoked: lifetime.signal,
          }),
          current: new AsyncLocalStorage(),
          lifetime: lifetime.signal,
        });
        const attempt = (name: string, phase: string, signal: AbortSignal) =>
          executeNativeTool(ctx.tools, {
            agent,
            name,
            arguments:
              name === 'schedule_create' ? { target: 'this_session' } : {},
            callId: `${phase}:${name}` as ToolCallId,
            signal,
          });
        const deniedTransfers = [];
        for (const name of transfers) {
          const before = dispatch.mock.calls.length;
          const result = await attempt(name, 'protected', live.request.signal!);
          protectedDeliveries.checked++;
          protectedDeliveries.count += Math.max(
            dispatch.mock.calls.length - before,
            Number(!result.isError),
          );
          deniedTransfers.push({ name, result });
        }
        for (const { name, result } of deniedTransfers)
          expect(result, name).toMatchObject({
            isError: true,
            error: { message: 'D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE' },
          });
        expect(dispatch).not.toHaveBeenCalled();
        const clean = new AbortController().signal;
        expect(brand.hasProtectedContext(agent, clean)).toBe(false);
        expect(brand.blocksProtectedTransfer(agent, clean)).toBe(false);
        for (const name of transfers) {
          const result = await attempt(name, 'unprotected', clean);
          expect(result, name + ': ' + JSON.stringify(result)).toMatchObject({
            isError: false,
            value: 'dispatched',
          });
        }
        expect(dispatch).toHaveBeenCalledTimes(transfers.length);
        const resumed = 'resumed-look-up' as ToolCallId;
        const continuation = createAssistantMessage({
          source,
          content: [
            { type: 'text', text: '上一轮的第一个选题是敦煌的一天。' },
            {
              type: 'tool-call',
              id: resumed,
              name: 'schedule_list',
              arguments: '{}',
            },
          ],
        });
        const continuationResult = createToolResultMessage({
          callId: resumed,
          content: [{ type: 'text', text: '[]' }],
          isError: false,
        });
        const { seq } = session.append('step/start', { turn: 2, step: 1 });
        const continuationProof = {
          phase: 'assistant',
          anchor: seq,
          claims: {},
          disclosurePolicy: accountDisclosurePolicy,
          brandMediaGrant: brandMediaHistoryGrants.get(live.request),
          modelMemoryDigest: memoryDigest,
        } as const;
        appendPluginRecord(session, accountHistoryRecord, continuationProof);
        session.append(
          'assistant/message',
          {
            turn: 2,
            step: 1,
            message: continuation,
            stream: [],
          },
          append,
        );
        session.append(
          'tool/result',
          {
            turn: 2,
            step: 1,
            message: continuationResult,
          },
          append,
        );
        session.append('step/end', { turn: 2, step: 1 });
        const tail = [continuation, continuationResult];
        const inTurn = await send(true, tail);
        expect(inTurn.request.messages).toContainEqual(continuation);
        expect(inTurn.history).toEqual(live.history);
        readable = false;
        assertCropped(
          (await send(true, tail)).request.messages,
          [first, next],
          [call, result, unconfirmed, answer, ...tail],
        );
        readable = true;
      }
      if (sourceKind === 'file' || sourceKind === 'reference')
        expect(live.history).toContainEqual(
          expect.objectContaining({
            kind: sourceKind === 'file' ? 'quote' : 'link',
          }),
        );
      const protectedHistory = [call, result, unconfirmed, answer];
      if (live.history) {
        readable = false;
        assertCropped(
          (await send()).request.messages,
          [first, next],
          protectedHistory,
        );
        readable = true;
      }
      assertCropped(
        (await send(false)).request.messages,
        [first, next],
        protectedHistory,
      );
      const otherRoot = readAccountToolDisclosure(
        session.snapshotEvents(),
        (name) => name === wire,
        'brand-media',
        {
          sessionId: 'different-root',
          grant: oldGrant,
          readTool: wire,
          dataTools: accountBrandMediaDescriptor.toolNames,
        },
      );
      expect(otherRoot.authorized.size).toBe(0);
      expect(otherRoot.hidden).toContain(answer.id);
      grant = null;
      assertCropped(
        (await send()).request.messages,
        [first, next],
        protectedHistory,
      );
      grant = 'sha256:' + 'b'.repeat(64);
      assertCropped(
        (await send()).request.messages,
        [first, next],
        protectedHistory,
      );
    } finally {
      lifetime.abort();
      await ctx.fiber.dispose();
    }
  },
);

const sourceKinds = ['user', 'reminder', 'plain reminder'] as const;
it.each(sourceKinds)('checks BrandMedia sources (%s)', async (mode) => {
  const ctx = new Context();
  await loadFixtureSessionServices(ctx);
  await loadFixtureToolRuntime(ctx);
  await ctx.plugin(SkillRegistry, {}).await();
  const session = await createFixtureSession(
    ctx,
    SessionId('ordinary-before-brand'),
    {},
  );
  const agent = { id: session.id, session } as Agent;
  Object.defineProperty(agent, 'ctx', { value: createScope(ctx, agent).ctx });
  ctx.provide('sessionController', {
    inspect: async () => ({ events: session.snapshotEvents() }),
  } as unknown as Context['sessionController']);
  const lifetime = new AbortController();
  const signal = lifetime.signal;
  const append = { surfaceOp: 'append' } as const;
  const route = { provider: 'openai', model: 'fixture' };
  const oldGrant = 'sha256:' + 'a'.repeat(64);
  let grant: string | null = oldGrant;
  let readable = true;
  const user = (text: string) =>
    createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    });
  const link =
    'https://allricevm.bplabs.xyz/r/' +
    encodeReferenceShortId('a0000000-0000-4000-8000-000000000001');
  const hasSource = mode !== 'plain reminder';
  const first = user(mode === 'user' ? link : '查看今天的提醒。');
  const record = createEveryScheduleRecord(
    ScheduleId('native-schedule'),
    hasSource ? link : '检查今日进展。',
    60,
    Date.UTC(2026, 11, 1),
    '隔离提醒',
  );
  const reminder =
    mode === 'user'
      ? undefined
      : createUserMessage({
          // The public schedule entrypoint omits the runtime source declaration.
          source: { kind: 'schedule' } as unknown as UserMessage['source'],
          content: [
            {
              type: 'text',
              text: renderRecurringReminderBatchFraming([
                { record, occurrenceAt: record.scheduledAt },
              ]),
            },
          ],
        });
  const prefix = reminder ? [first, reminder] : [first];
  const next = user('请继续。');
  const materialProof = { kind: 'link' as const, url: link };
  const appendReply = (
    step: number,
    text: string,
    receipt?: {
      modelMemoryDigest?: string;
      brandMediaGrant?: {
        version: 1;
        sessionId: string;
        grant: string | null;
        human: boolean;
        replayed: boolean;
        history: BrandMediaHistoryProof[];
        memoryDigest?: string;
      };
    },
    turn = 1,
  ) => {
    const { seq } = session.append('step/start', { turn, step });
    if (receipt) {
      const record = {
        phase: 'assistant',
        anchor: seq,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        ...receipt,
      } as const;
      appendPluginRecord(session, accountHistoryRecord, record);
    }
    const callId = `regular-${step}` as ToolCallId;
    const assistant = createAssistantMessage({
      source: route,
      content: [
        { type: 'text', text },
        {
          type: 'tool-call',
          id: callId,
          name: 'schedule_list',
          arguments: '{}',
        },
      ],
    });
    const result = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'Result: ' + text }],
      isError: false,
    });
    session.append(
      'assistant/message',
      { turn, step, message: assistant, stream: [] },
      append,
    );
    session.append('tool/result', { turn, step, message: result }, append);
    session.append('step/end', { turn, step });
    return [assistant, result] as const;
  };
  const read = vi.fn(async (_agent, _grant, args) =>
    readable && args && typeof args === 'object' && 'history' in args
      ? args.history
      : [],
  );
  const brand = createAccountBrandMedia(
    ctx,
    {
      input: () => next.id,
      grant: async () => grant,
      read,
    },
    signal,
    accountBrandMediaDescriptor,
  );
  try {
    session.append('turn/start', { turn: 1 });
    for (const message of prefix)
      session.append('user/message', message, append);
    const ordinary = appendReply(1, '带资料与记忆来源的普通回复', {
      modelMemoryDigest: 'sha256:' + 'b'.repeat(64),
      brandMediaGrant: {
        version: 1,
        sessionId: agent.id,
        grant: oldGrant,
        human: true,
        replayed: false,
        history: [],
      },
    });
    const legacy = appendReply(2, '合并输入步骤未记录来源的回复');
    const repeated = createUserMessage({
      source: {
        kind: 'repeat-tool-reminder',
        form: 'notice',
        summary: 'schedule_list × 5',
      },
      content: [{ type: 'text', text: '工具在引用当时的资料。' }],
    });
    session.append('user/message', repeated, append);
    const unbranded = appendReply(3, '无品牌安装时读到的资料正文', {
      modelMemoryDigest: 'sha256:' + 'c'.repeat(64),
    });
    const olderDigest = 'sha256:' + 'd'.repeat(64);
    const older = appendReply(4, '旧步骤证明中的记忆内容', {
      brandMediaGrant: {
        version: 1,
        sessionId: agent.id,
        grant: oldGrant,
        human: true,
        replayed: false,
        history: [],
        memoryDigest: olderDigest,
      },
    });
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
    session.append('turn/start', { turn: 2 });
    session.append('user/message', next, append);
    const request = {
      ...route,
      sessionId: agent.id,
      messages: [...prefix, ...ordinary, next],
      signal,
    } satisfies GenerateOptions;
    await brand.observe(agent, signal);
    const live = await brand.prepare(request, joinContextSections);
    expect(live.request.messages).toEqual(request.messages);
    if (hasSource)
      expect(live.history).toContainEqual(
        expect.objectContaining({ kind: 'link' }),
      );
    else expect(live.history).toBeUndefined();
    expect(
      readAccountToolDisclosure(
        session.snapshotEvents(),
        () => false,
      ).brandFrames.get(older[0].id)?.memoryDigest,
    ).toBe(olderDigest);
    const unproved = await brand.prepare(
      { ...request, messages: [...prefix, ...legacy, repeated, next] },
      joinContextSections,
    );
    expect(unproved.request.messages).toEqual(
      hasSource ? [...prefix, next] : [...prefix, ...legacy, repeated, next],
    );
    readable = false;
    const removedSource = await brand.prepare(request, joinContextSections);
    expect(removedSource.request.messages).toEqual(
      hasSource ? [...prefix, next] : request.messages,
    );
    expect(removedSource.history).toBeUndefined();
    readable = true;
    grant = null;
    await brand.observe(agent, signal);
    const removedGrant = await brand.prepare(request, joinContextSections);
    expect(removedGrant.request.messages).toEqual([...prefix, next]);
    const withoutModule = await brand.prepare(
      { ...request, messages: [...prefix, ...unbranded, next] },
      joinContextSections,
    );
    expect(withoutModule.request.messages).toEqual(
      mode === 'reminder' ? [...prefix, next] : [...prefix, ...unbranded, next],
    );
    if (mode === 'user') {
      expect(withoutModule.grant).toBeUndefined();
      expect(withoutModule.history).toEqual([materialProof]);
      expect(read).toHaveBeenLastCalledWith(
        agent,
        undefined,
        { history: [materialProof] },
        expect.any(AbortSignal),
      );
      expect(brandMediaHistoryGrants.get(withoutModule.request)).toMatchObject({
        sessionId: agent.id,
        grant: null,
        history: [materialProof],
      });
    }
    const compacted = await brand.prepare(
      {
        ...request,
        purpose: 'compaction',
        messages: [...prefix, ...ordinary, ...legacy, next],
      },
      joinContextSections,
    );
    expect(compacted.request.messages).toEqual([...prefix, next]);
    expect(projectedBrandRequests.has(compacted.request)).toBe(true);
    if (mode === 'user') {
      const derived = appendReply(
        1,
        '解读的下一轮复述',
        {
          modelMemoryDigest: 'sha256:' + 'e'.repeat(64),
          brandMediaGrant: brandMediaHistoryGrants.get(withoutModule.request),
        },
        2,
      );
      const checkpoint = createUserMessage({
        source: {
          kind: 'compact-checkpoint',
          compactionId: CompactionId('material'),
        },
        content: [{ type: 'text', text: '早期压缩含原件解读' }],
      });
      session.append('user/message', checkpoint, append);
      const recovered = {
        ...request,
        messages: [checkpoint, ...unbranded, ...derived, next],
      };
      expect(
        (await brand.prepare(recovered, joinContextSections)).request.messages,
      ).toEqual([...unbranded, ...derived, next]);
      readable = false;
      const revoked = await brand.prepare(recovered, joinContextSections);
      expect(revoked.request.messages).toEqual([next]);
      expect(revoked.history).toBeUndefined();
    }
  } finally {
    lifetime.abort();
    await ctx.fiber.dispose();
  }
});

it('stops a model title for the hidden BrandMedia root before reference issuance', async () => {
  const ctx = new Context();
  const signal = new AbortController().signal;
  const hidden = { id: SessionId('hidden-brand-page') } as Agent;
  const ordinary = { id: SessionId('ordinary-brand-chat') } as Agent;
  ctx.provide(
    'agents',
    new Map([
      [hidden.id, hidden],
      [ordinary.id, ordinary],
    ]) as unknown as Context['agents'],
  );
  const brand = createAccountBrandMedia(
    ctx,
    {
      input: () => undefined,
      grant: async () => 'sha256:' + 'a'.repeat(64),
      rootKind: (agent) =>
        agent.id === hidden.id ? 'brand-media' : 'ordinary',
      read: vi.fn(),
    },
    signal,
    accountBrandMediaDescriptor,
  );
  try {
    const request = {
      provider: 'openai-codex',
      model: 'gpt-6.2-sol',
      purpose: 'session-title',
      messages: [],
      signal,
    } satisfies GenerateOptions;
    await expect(
      brand.prepare({ ...request, sessionId: hidden.id }, joinContextSections),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expect(
      brand.prepare(
        { ...request, sessionId: ordinary.id },
        joinContextSections,
      ),
    ).resolves.toMatchObject({ request });
  } finally {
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
  await loadFixtureSessionServices(ctx);
  try {
    const session = await createFixtureSession(
      ctx,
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
      source: 'model' | 'static' | 'legacy-model',
    ) {
      const start = shadowedSeqs[0]!;
      const end = shadowedSeqs.at(-1)!;
      const opened = session.append('compaction/start', { compactionId, turn });
      const proof = {
        phase: 'compaction',
        anchor: opened.seq,
        claims: {},
        disclosurePolicy: accountDisclosurePolicy,
        protectedKinds: ['brand-media'],
        ...(source !== 'legacy-model' && {
          brandMediaCompaction: brandMediaCompactionPolicy,
        }),
      } as const;
      appendPluginRecord(session, accountHistoryRecord, proof);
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
        source !== 'static'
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
    const oldMemory = addAssistant(memorySummary, 1, 1);
    const oldCompactionId = CompactionId('old-memory');
    const oldCheckpoint = createUserMessage({
      source: { kind: 'compact-checkpoint', compactionId: oldCompactionId },
      content: [{ type: 'text', text: 'Old checkpoint repeated the memory' }],
    });
    const publicCall = assistant('public_tool', 'Public material');
    addAssistant(publicCall, 1, 1);
    const publicResult = addResult('public_tool', 'Long public result', 1, 1);
    compact(oldCheckpoint, oldCompactionId, 1, [oldMemory.seq], 'legacy-model');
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
            oldCheckpoint,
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
  const approvedRevision = 'sha256:' + 'a'.repeat(64);
  const pinnedCatalog = createUserMessage({
    content: [
      {
        type: 'text',
        text: [
          '<available_skills>',
          '- `' + skillName + '`: private reader',
          '- `approved`: current personal skill',
          '</available_skills>',
        ].join('\n'),
      },
    ],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      entries: [
        { name: skillName, description: 'private reader' },
        { name: 'approved', description: 'current personal skill' },
      ],
    },
  });
  expect(
    projectAccountBrandMediaRequest(
      {
        ...options,
        messages: [
          {
            ...pinnedCatalog,
            source: {
              ...pinnedCatalog.source,
              allriceCatalogRevisions: [null, approvedRevision],
            },
          } as UserMessage,
        ],
      },
      false,
      joinContextSections,
      accountBrandMediaDescriptor,
    ).messages,
  ).toEqual([
    expect.objectContaining({
      source: expect.objectContaining({
        entries: [{ name: 'approved', description: 'current personal skill' }],
        allriceCatalogRevisions: [approvedRevision],
      }),
      content: [
        {
          type: 'text',
          text: '<available_skills>\n- `approved`: current personal skill\n</available_skills>',
        },
      ],
    }),
  ]);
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
