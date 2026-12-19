import {
  executeNativeTool,
  loadFixtureToolRuntime,
  scheduleFixtureRrule,
} from '../../test/native-tool-call.fixture.js';
import { createDetachedFixtureSession } from '../../test/native-session.fixture.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import { setTimeout as wait } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { DEntryEmployeeSessionBinding } from '@allrice/contracts';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { SessionEvent } from '@deepseek-ai/dsh-session/types';
import {
  createAssistantMessage,
  createUserMessage,
  ReasoningEffortId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm';
import ScheduleService from '@deepseek-ai/dsh-schedule';
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope';
import type { ToolExecutionInput } from '@deepseek-ai/dsh-tools';
import { TYPERT_REMOTE as Native } from '@deepseek-ai/dsh-api-session-controller/remote';
import type { TYPERT_REMOTE as Schedule } from '@deepseek-ai/dsh-schedule/remote';
import { afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  closeServer,
  listen,
} from '../../../../packages/model-gateway/src/gateway.fixture.js';
import { assertScheduledDelivery } from '../person-vm/production-scheduled-model.js';
import { nativeRunExecutionIds } from '../person-vm/native-model-turn/prompt-ownership.js';
import type { NativeScheduledMessage, NativeWebOwner } from './owner.js';
import type { NativeWebModelAdapter } from './launch.js';
import {
  installAccountEmployeeToolGuard,
  loadAccountEmployeeToolModules,
  runAccountScheduleMutation,
} from './account-employee-tool-guard.js';
import type { AccountScheduleWrite } from './account-host/wire.js';
import { setupNativeWebFixture } from './owner.native.fixture.js';
import * as SkillSource from './skill-source.js';
import {
  deferredPromptFact,
  waitForPromptFact,
  type NativePromptObservation,
  type NativeToolObservation,
} from './prompt-observation.js';

const cli = process.env.ALLRICE_NATIVE_WEB_TEST_CLI;
const wireArguments = z.record(z.string(), z.json());
const roots: string[] = [];
const cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  const failures: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
  if (failures.length)
    throw new AggregateError(failures, 'Fixture cleanup failed');
});

it.skipIf(!cli).each(['schedule', 'goal'] as const)(
  'publishes the managed tools and rechecks the %s source after the native FIFO',
  { tags: ['manual:ALLRICE_NATIVE_WEB_TEST_CLI'] },
  async (kind) => {
    const ctx = new Context();
    cleanup.push(async () => ctx.fiber.dispose());
    const nativeSessionId = SessionId(randomUUID());
    const otherSessionId = SessionId(randomUUID());
    const lifetime = new AbortController();
    const session = await createDetachedFixtureSession(nativeSessionId);
    const otherSession = await createDetachedFixtureSession(otherSessionId);
    const agent = {
      id: nativeSessionId,
      options: {},
      session,
      status: 'running',
    } as unknown as Agent;
    const scope = createScope(ctx, agent);
    Object.defineProperty(agent, 'ctx', { value: scope.ctx });
    cleanup.push(async () => scope.dispose());
    const occupying = deferredPromptFact<void>();
    const unblock = deferredPromptFact<void>();
    const queued = deferredPromptFact<void>();
    const tasks = new Map<string, object>();
    let puts = 0;
    const otherAgent = {
      id: otherSessionId,
      options: {},
      status: 'idle',
      session: otherSession,
    } as unknown as Agent;
    const otherScope = createScope(ctx, otherAgent);
    Object.defineProperty(otherAgent, 'ctx', { value: otherScope.ctx });
    cleanup.push(async () => otherScope.dispose());
    const agents = new Map([
      [nativeSessionId, agent],
      [otherSessionId, otherAgent],
    ]);
    ctx.provide('agents', {
      get: (id: SessionId) => agents.get(id),
      withoutInitiator: (work: () => Promise<void>) => work(),
    } as unknown as Context['agents']);
    ctx.provide('sessions', {} as Context['sessions']);
    ctx.provide('sessionController', {} as Context['sessionController']);
    ctx.provide('sessionPersistence', {} as Context['sessionPersistence']);
    const liveGoal = {
      id: randomUUID(),
      revision: 1,
      roundsStarted: 2,
      activation: 'armed',
    };
    ctx.provide('goals', {
      get: () => liveGoal,
    } as unknown as Context['goals']);
    ctx.provide('storageDomain', {
      open: async () => ({
        table: () => ({
          entries: () => tasks.entries(),
          get: (key: string) => tasks.get(key),
          async put(key: string, value: object) {
            if (++puts === 1) {
              occupying.resolve();
              await unblock.promise;
            }
            tasks.set(key, value);
          },
        }),
        async close() {},
      }),
    } as unknown as Context['storageDomain']);
    await ctx.plugin(ScheduleService, {}).await();
    await loadFixtureToolRuntime(ctx);
    const modules = await loadAccountEmployeeToolModules(import.meta.filename);
    await ctx
      .plugin(modules.tools.get('@deepseek-ai/dsh-tool-schedule')!, {})
      .await();
    const toolsAvailable = [
      'schedule_create',
      'schedule_edit',
      'schedule_list',
    ];
    const admitted = new Map(
      toolsAvailable.map((name) => [name, ctx.tools.get(name)!]),
    );
    const binding: DEntryEmployeeSessionBinding = {
      organizationId: randomUUID(),
      personId: randomUUID(),
      workspaceId: randomUUID(),
      employeeInstanceId: randomUUID(),
      threadId: randomUUID(),
      vmId: randomUUID(),
      nativeWorkspaceId: randomUUID(),
      nativeSessionId,
      parentNativeSessionId: null,
      cwd: '/work/fixture',
      preset: {
        agentPreset: 'fixture-preset',
        employeeVersionId: randomUUID(),
        employeeRevision: 1,
      },
    };
    const callId = randomUUID() as ToolExecutionInput['callId'];
    const inputSource =
      kind === 'goal'
        ? {
            kind,
            goalId: liveGoal.id,
            revision: liveGoal.revision,
            round: liveGoal.roundsStarted,
          }
        : { kind };
    let discarded = 0;
    installAccountEmployeeToolGuard(ctx, {
      admitted: () => admitted,
      scheduleList: modules.scheduleList,
      delegationDepthOf: () => 0,
      current: new AsyncLocalStorage(),
      lifetime: lifetime.signal,
      readToolTurn: () => kind,
      readCurrent: async () => ({ binding, revoked: lifetime.signal }),
      writes: {
        async register() {
          throw Error('Unexpected shell registration');
        },
        async registerSchedule(id, _attempt, schedule) {
          expect(id).toBe(nativeSessionId);
          expect(schedule).toEqual(writeProof);
          queued.resolve();
          return performance.now() + (kind === 'goal' ? 700 : 100);
        },
        async discard() {
          discarded++;
        },
        async finish() {
          throw Error('Expired native write reported completion');
        },
      },
    });
    await ctx.serial(scopeTarget(agent, agent), 'agent/created', {
      agent,
      source: 'startup',
    });
    const { tools } = await ctx.systemPrompt.assemble({
      scope: agent,
      agent,
      signal: lifetime.signal,
    });
    expect(tools.map(({ name }) => name)).toEqual(
      expect.arrayContaining(toolsAvailable),
    );
    const request = {
      title: 'Earlier reminder',
      prompt: 'Earlier reminder',
      rrule: scheduleFixtureRrule(Date.now() + 86_400_000),
      target: 'this_session',
    };
    const argumentsJson = JSON.stringify({
      ...request,
      title: 'Expired reminder',
    });
    const call = {
      name: 'schedule_create',
      id: callId,
      arguments: argumentsJson,
    };
    const message = createUserMessage({
      content: [{ type: 'text', text: request.prompt }],
      source: inputSource as UserMessage['source'],
    });
    const publish = (event: SessionEvent) => {
      ctx.emit(scopeTarget(session, agent), 'session/event', session, event);
      return event.seq;
    };
    const turnStart = publish(session.append('turn/start', { turn: 1 }));
    publish(session.append('step/start', { turn: 1, step: 1 }));
    const cursor = publish(
      session.append('user/message', message, { surfaceOp: 'append' }),
    );
    publish(
      session.append(
        'assistant/message',
        {
          turn: 1,
          step: 1,
          message: createAssistantMessage({
            content: [{ type: 'tool-call', ...call }],
            source: { provider: 'fixture', model: 'fixture' },
          }),
          stream: [],
        },
        { surfaceOp: 'append' },
      ),
    );
    const callCursor = publish(
      session.append('tool/call', {
        turn: 1,
        step: 1,
        name: call.name,
        callId,
        arguments: argumentsJson,
      }),
    );
    const writeProof: AccountScheduleWrite = {
      source: {
        ...inputSource,
        ...(inputSource.kind === 'goal' && { turn: 1, turnStart }),
        messageId: message.id,
        cursor,
      } as AccountScheduleWrite['source'],
      callCursor,
    };
    const previous = ctx.schedule.create({
      title: request.title,
      prompt: request.prompt,
      timing: { kind: 'rrule', rrule: request.rrule },
      target: { kind: 'session', sessionId: nativeSessionId },
    });
    try {
      await occupying.promise;
      const mutation = executeNativeTool(ctx.tools, {
        name: 'schedule_create',
        agent,
        callId,
        arguments: { ...request, title: 'Expired reminder' },
        signal: lifetime.signal,
      });
      await Promise.race([
        queued.promise,
        mutation.then((value) => {
          throw Error(
            'Native registration did not start: ' + JSON.stringify(value),
          );
        }),
      ]);
      expect(puts).toBe(1);
      if (kind === 'goal') liveGoal.revision++;
      else await wait(110);
      unblock.resolve();
      await expect(mutation).resolves.toMatchObject({
        value: { code: 'internal_error' },
      });
    } finally {
      unblock.resolve();
      await previous;
    }
    expect(discarded).toBe(1);
    expect(puts).toBe(1);
    expect(await ctx.schedule.catalog()).toEqual([
      expect.objectContaining({ id: (await previous).id }),
    ]);

    if (kind === 'goal') return;
    const foreign = await ctx.schedule.create({
      title: 'Other root reminder',
      prompt: 'Other root private prompt',
      timing: { kind: 'rrule', rrule: request.rrule },
      target: { kind: 'session', sessionId: otherSessionId },
    });
    const own = await previous;
    for (const offset of [0, 1]) {
      const result = await executeNativeTool(ctx.tools, {
        name: 'schedule_list',
        agent,
        callId: randomUUID() as ToolExecutionInput['callId'],
        arguments: { limit: 1, offset },
        signal: lifetime.signal,
      });
      expect(result).toMatchObject({
        value: {
          items: offset === 0 ? [expect.objectContaining({ id: own.id })] : [],
          shown: 1 - offset,
          total: 1,
          limit: 1,
          offset,
        },
      });
      expect(JSON.stringify(result)).not.toContain(foreign.id);
      expect(JSON.stringify(result)).not.toContain(otherSessionId);
    }
    for (const action of ['update', 'delete'] as const) {
      const editId = randomUUID() as ToolExecutionInput['callId'];
      const args = {
        id: foreign.id,
        action,
        ...(action === 'update' && { title: 'Denied' }),
      };
      publish(
        session.append('tool/call', {
          turn: 1,
          step: 1,
          name: 'schedule_edit',
          callId: editId,
          arguments: JSON.stringify(args),
        }),
      );
      await expect(
        executeNativeTool(ctx.tools, {
          name: 'schedule_edit',
          agent,
          callId: editId,
          arguments: args,
          signal: lifetime.signal,
        }),
      ).resolves.toMatchObject({
        value: { id: foreign.id, code: 'schedule_not_found' },
      });
      expect(puts).toBe(2);
      expect(await ctx.schedule.view({ id: foreign.id })).toEqual(foreign);
    }
  },
);

it.skipIf(!cli)(
  'holds the schedule write receipt through native creation and retains an ambiguous operation',
  { tags: ['manual:ALLRICE_NATIVE_WEB_TEST_CLI'] },
  async () => {
    const nativeSessionId = randomUUID();
    const schedule = {
      source: {
        kind: 'human' as const,
        messageId: randomUUID(),
        requestId: randomUUID(),
        scopeId: randomUUID(),
        cursor: 3,
      },
      callCursor: 12,
    };
    const signal = new AbortController().signal;
    const registrations = new Map<string, 'open' | 'joined' | 'unstarted'>();
    const nativeStarted = deferredPromptFact<void>();
    const creation = deferredPromptFact<string>();
    const input = {
      name: 'schedule_create' as const,
      nativeSessionId,
      schedule,
      signal,
      writes: {
        async registerSchedule(
          sessionId: string,
          id: string,
          source: AccountScheduleWrite,
        ) {
          expect(sessionId).toBe(nativeSessionId);
          expect(source).toEqual(schedule);
          expect(registrations.has(id)).toBe(false);
          registrations.set(id, 'open');
          return performance.now() + 700;
        },
        async discard(sessionId: string, id: string) {
          expect(sessionId).toBe(nativeSessionId);
          expect(registrations.get(id)).toBe('open');
          registrations.set(id, 'unstarted');
        },
        async finish(sessionId: string, id: string) {
          expect(sessionId).toBe(nativeSessionId);
          expect(registrations.get(id)).toBe('open');
          registrations.set(id, 'joined');
        },
      },
      assertOccurrence() {},
      async execute(active: AbortSignal) {
        active.throwIfAborted();
        nativeStarted.resolve();
        return { id: await creation.promise };
      },
    };
    const pending = runAccountScheduleMutation(input);
    await nativeStarted.promise;
    expect([...registrations.values()]).toEqual(['open']);
    const scheduleId = 'schedule-' + randomUUID();
    creation.resolve(scheduleId);
    await expect(pending).resolves.toEqual({ id: scheduleId });
    expect([...registrations.values()]).toEqual(['joined']);

    await expect(
      runAccountScheduleMutation({
        ...input,
        assertOccurrence() {
          throw Error('revoked before scheduler start');
        },
        async execute() {
          throw Error('scheduler started without authority');
        },
      }),
    ).rejects.toThrow('revoked before scheduler start');
    expect([...registrations.values()]).toEqual(['joined']);

    const stopping = new AbortController();
    await expect(
      runAccountScheduleMutation({
        ...input,
        signal: stopping.signal,
        writes: {
          ...input.writes,
          async registerSchedule(sessionId, id, source) {
            const deadline = await input.writes.registerSchedule(
              sessionId,
              id,
              source,
            );
            stopping.abort(Error('revoked at registration ACK'));
            return deadline;
          },
        },
        async execute() {
          throw Error('scheduler started after cancellation');
        },
      }),
    ).rejects.toThrow('revoked at registration ACK');
    expect([...registrations.values()]).toEqual(['joined', 'unstarted']);

    let starts = 0;
    await expect(
      runAccountScheduleMutation({
        ...input,
        async execute(active) {
          active.throwIfAborted();
          starts++;
          throw Error('native creation result lost');
        },
      }),
    ).rejects.toThrow('native creation result lost');
    await expect(
      runAccountScheduleMutation({
        ...input,
        writes: {
          ...input.writes,
          async registerSchedule(sessionId, id, source) {
            await input.writes.registerSchedule(sessionId, id, source);
            throw Error('registration ACK lost after commit');
          },
        },
        async execute() {
          throw Error('native creation started after ACK loss');
        },
      }),
    ).rejects.toThrow('registration ACK lost after commit');
    expect(starts).toBe(1);
    expect([...registrations.values()]).toEqual([
      'joined',
      'unstarted',
      'open',
      'unstarted',
    ]);

    let queued = false;
    await expect(
      runAccountScheduleMutation({
        ...input,
        writes: {
          ...input.writes,
          async registerSchedule(sessionId, id, source) {
            await input.writes.registerSchedule(sessionId, id, source);
            return performance.now() + 100;
          },
        },
        async execute(active) {
          queued = true;
          await wait(110);
          active.throwIfAborted();
          throw Error('native put incorrectly allowed after expiry');
        },
      }),
    ).rejects.toThrow('D_ENTRY_ACCOUNT_EMPLOYEE_TOOL_UNAVAILABLE');
    expect(queued).toBe(true);
    expect([...registrations.values()].at(-1)).toBe('unstarted');

    const committedId = 'schedule-' + randomUUID();
    await expect(
      runAccountScheduleMutation({
        ...input,
        writes: {
          ...input.writes,
          async finish() {
            throw Error('completion ACK lost');
          },
        },
        async execute(active) {
          active.throwIfAborted();
          return { id: committedId };
        },
      }),
    ).resolves.toEqual({ id: committedId });
    expect([...registrations.values()].at(-1)).toBe('open');
  },
);

it.skipIf(!cli).each([
  { fixtureMemory: false, realDelivery: false, coldDelivery: false },
  { fixtureMemory: true, realDelivery: false, coldDelivery: false },
  {
    fixtureMemory: false,
    realDelivery: true,
    coldDelivery: false,
    skillHistoryReplay: true,
  },
  { fixtureMemory: false, realDelivery: true, coldDelivery: true },
  {
    fixtureMemory: false,
    realDelivery: false,
    coldDelivery: false,
    revokeConfirmation: true,
  },
  {
    fixtureMemory: false,
    realDelivery: true,
    coldDelivery: false,
    denyScheduledModel: true,
  },
])(
  'shares a native reminder with the Host wake reader (memory=$fixtureMemory, delivery=$realDelivery, cold=$coldDelivery, denyModel=$denyScheduledModel, revokeConfirmation=$revokeConfirmation, skillHistory=$skillHistoryReplay)',
  { tags: ['manual:ALLRICE_NATIVE_WEB_TEST_CLI'], timeout: 30000 },
  async ({
    fixtureMemory,
    realDelivery,
    coldDelivery,
    denyScheduledModel,
    revokeConfirmation,
    skillHistoryReplay,
  }) => {
    type RequestKind = 'title' | 'ordinary' | 'reminder';
    const references = new Map<string, RequestKind>();
    const wires = {
      title: deferredPromptFact<void>(),
      reminder: deferredPromptFact<void>(),
    };
    const wireFailure = deferredPromptFact<never>();
    void wireFailure.promise.catch(() => {});
    const checkWire = async <T>(fact: Promise<T>, stage?: string) => {
      try {
        return await waitForPromptFact(
          Promise.race([wireFailure.promise, fact]),
          signal,
        );
      } catch (cause) {
        if (stage) {
          const timeline = await readFile(
            join(roots.at(-1)!, 'dsh/native-web/fixture-schedule-events.jsonl'),
            'utf8',
          ).catch(() => '');
          throw Error(
            'Missing Schedule fixture receipt for ' + stage + '\n' + timeline,
            { cause },
          );
        }
        throw cause;
      }
    };
    const capability = 'a'.repeat(43);
    let ordinaryStreams = 0;
    let streamRequests = 0;
    let scheduledArmed = false;
    let refusedScheduledReference = false;
    let refusedConfirmation = false;
    let firstRecipient: string | undefined;
    let firstRequestDigest: string | undefined;
    let firstBodyDigest: string | undefined;
    let confirmationId: string | undefined;
    let confirmationPayload: unknown;
    const runExecutions = new Map<string, string>();
    const confirmation = deferredPromptFact<{
      id: string;
      digest: string;
      occurrence: NonNullable<NativeToolObservation['human']>['occurrence'];
    }>();
    const delivered = deferredPromptFact<{
      messages: readonly NativeScheduledMessage[];
      turn: number;
    }>();
    const restarted = deferredPromptFact<NativeWebOwner>();
    const readScheduleOwner = () =>
      coldDelivery ? waitForPromptFact(restarted.promise, signal) : owner;
    const proofs = deferredPromptFact<NativeToolObservation>();
    const seen: NativeToolObservation[] = [];
    const opened = deferredPromptFact<NativePromptObservation>();
    const nativeCallId = randomUUID();
    const handlerCallId = randomUUID();
    const handlerVersion = 'sealed-test-handler-v1';
    const memoryCallId = randomUUID();
    const steeredMemoryCallId = randomUUID();
    const mixedMemoryCallId = randomUUID();
    const afterScheduleCallId = randomUUID();
    const publishedMemoryCalls: string[] = [];
    const memoryStarted = deferredPromptFact<NativeToolObservation>();
    const steeredMemory = deferredPromptFact<NativeToolObservation>();
    const commitMemory = deferredPromptFact<string>();
    const memoryMarker = () =>
      join(roots.at(-1)!, 'dsh/native-web/fixture-memory-marker');
    cleanup.push(async () => {
      commitMemory.resolve('fixture-closed');
    });
    const nativeRequestId = randomUUID();
    const steerRequestId = randomUUID();
    const humanText = 'Create a test reminder in ten minutes.';
    const chosenEffort = 'xhigh';
    const selected = deferredPromptFact<{
      id: string;
      cursor: number;
      observation: NonNullable<NativeToolObservation['human']>;
    }>();
    const scheduleAttempt =
      deferredPromptFact<Awaited<typeof selected.promise>>();
    const steered = deferredPromptFact<{
      current: NativeToolObservation['human'];
      original: Omit<NativeToolObservation['human'], 'kind'>;
    }>();
    const title =
      'Synthetic reminder ' +
      (skillHistoryReplay ? randomUUID() : 'for the Host wake reader');
    const skillMarker = 'Private reminder catalog sample ' + randomUUID();
    const skillName = 'private-reminder';
    let skillRevision = 'sha256:' + '4'.repeat(64);
    let skillDescription = skillMarker;
    let skillEnabled = true;
    let replay:
      | {
          callId: string;
          started: boolean;
          authorized: boolean;
          result: ReturnType<typeof deferredPromptFact<void>>;
        }
      | undefined;
    const prompt = skillHistoryReplay
      ? 'Run the reminder described as ' + skillMarker
      : 'Acknowledge this synthetic reminder without using tools.';
    if (skillHistoryReplay) {
      const source = vi
        .spyOn(SkillSource, 'nativeWebSkillSource')
        .mockReturnValue({
          async read(request) {
            if (request.kind !== 'list') return { kind: 'unavailable' };
            return {
              kind: 'catalog',
              fence: 'sha256:' + '5'.repeat(64),
              entries: skillEnabled
                ? [
                    {
                      name: skillName,
                      description: skillDescription,
                      revision: skillRevision,
                      modelInvocable: true,
                      userInvocable: true,
                    },
                  ]
                : [],
            };
          },
          watch: async () => ({
            close: () => true,
            throughCommit: async () => {},
          }),
        });
      cleanup.push(async () => {
        source.mockRestore();
      });
    }
    const server = createServer((request, response) => {
      if (request.url === '/v1/stream') streamRequests++;
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        await finished(request);
        if (request.headers.authorization !== 'Bearer ' + capability)
          throw Error('Wrong fixture capability');
        if (
          request.url === '/v1/reference' ||
          request.url === '/v1/reference/session-title'
        ) {
          if (
            request.url === '/v1/reference' &&
            (ordinaryStreams === 0 || (fixtureMemory && ordinaryStreams <= 3))
          ) {
            const { sessionId, recipient } = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            );
            if (ordinaryStreams === 0) firstRecipient = recipient;
            try {
              await readAttempt(sessionId, ordinaryStreams > 0);
            } catch (error) {
              if (ordinaryStreams === 0) selected.reject(error);
              else steered.reject(error);
              throw error;
            }
          }
          if (
            request.url === '/v1/reference' &&
            ordinaryStreams === 1 &&
            !fixtureMemory &&
            !scheduledArmed
          ) {
            const first = await selected.promise;
            const attempt = await owner.readNativeAttemptFor(
              context,
              {
                kind: 'session',
                sessionId: SessionId(first.observation.occurrence.sessionId),
              },
              signal,
            );
            const { recipient } = JSON.parse(
              Buffer.concat(chunks).toString('utf8'),
            );
            if (!attempt?.observation?.human || !attempt.observation.request)
              throw Error('No native confirmation occurrence');
            expect(attempt.observation.human.occurrence).toEqual(
              first.observation.occurrence,
            );
            expect(recipient).toBe(attempt.recipient);
            expect(recipient).not.toBe(firstRecipient);
            expect(attempt.id).not.toBe(first.id);
            expect(attempt.observation.request.digest).toBe(firstRequestDigest);
            const schedules = await hostCatalog();
            expect(schedules).toHaveLength(1);
            confirmationId = schedules[0]!.id;
            confirmation.resolve({
              id: attempt.id,
              digest: attempt.observation.request.digest,
              occurrence: attempt.observation.human.occurrence,
            });
            if (revokeConfirmation) {
              // The native schedule is already durable. The new call cannot
              // borrow the previous leg's fixture grant.
              refusedConfirmation = true;
              response.writeHead(403).end();
              return;
            }
          }
          if (scheduledArmed && request.url === '/v1/reference') {
            const wanted = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (denyScheduledModel && refusedScheduledReference) {
              response.writeHead(403).end();
              return;
            }
            try {
              const scheduleOwner = await readScheduleOwner();
              const attempt = await vi.waitFor(
                async () => {
                  const observation = await scheduleOwner.readNativeAttemptFor(
                    context,
                    { kind: 'session', sessionId: SessionId(wanted.sessionId) },
                    signal,
                  );
                  if (observation?.recipient !== wanted.recipient)
                    throw Error(
                      'The scheduled attempt is not observable yet: ' +
                        JSON.stringify({
                          attempt: !!observation,
                          turn: observation?.turn,
                          scheduled: observation?.scheduled?.length,
                        }),
                    );
                  return observation;
                },
                { interval: 40, timeout: 1500 },
              );
              expect(attempt?.prompts).toEqual([]);
              expect(attempt?.recipient).toBe(wanted.recipient);
              if (!attempt?.scheduled || attempt.turn == null)
                throw Error('Native schedule input was not proven');
              await assertScheduledDelivery(
                (active) =>
                  scheduleOwner.readScheduleCatalog(
                    async (current) => current.throwIfAborted(),
                    active,
                  ),
                wanted.sessionId,
                attempt.scheduled,
                signal,
                true,
              );
              delivered.resolve({
                messages: attempt.scheduled,
                turn: attempt.turn,
              });
              if (denyScheduledModel) {
                // A reference refusal occurs after native inbox adoption and
                // the delivery receipt. It cannot serve as an A4 ingress gate.
                refusedScheduledReference = true;
                response.writeHead(403).end();
                return;
              }
            } catch (error) {
              delivered.reject(error);
              throw error;
            }
          }
          const reference = randomBytes(32).toString('base64url');
          const kind = request.url.endsWith('/session-title')
            ? 'title'
            : scheduledArmed
              ? 'reminder'
              : 'ordinary';
          references.set(reference, kind);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ reference }));
          return;
        }
        const reference = String(
          request.headers['x-allrice-model-call-reference'],
        );
        const kind = references.get(reference);
        if (request.url !== '/v1/stream' || kind === undefined)
          throw Error('Missing managed model reference');
        references.delete(reference);
        const body = Buffer.concat(chunks);
        const payload = wireArguments.parse(JSON.parse(body.toString('utf8')));
        expect(JSON.stringify(payload.messages)).not.toContain(
          '[SCHEDULE CHANGE]',
        );
        const reread = kind === 'ordinary' && replay ? replay : undefined;
        const list = reread && !reread.started;
        if (skillHistoryReplay) {
          const messages = JSON.stringify(payload.messages);
          if (kind === 'ordinary' && ordinaryStreams === 0) {
            expect(messages).toContain(skillName);
            expect(messages).toContain(skillMarker);
          } else if (kind === 'reminder') {
            expect(messages).toContain(prompt);
            expect(messages).not.toContain(skillName);
          } else if (reread) {
            expect(messages).toContain('Start an unrelated request.');
            if (!reread.authorized) {
              expect(messages).not.toContain(skillMarker);
              expect(messages).not.toContain(title);
            }
            expect(messages.includes(skillName)).toBe(skillEnabled);
            if (list) reread.started = true;
            else {
              if (!Array.isArray(payload.messages))
                throw Error('Missing model messages');
              const result = payload.messages.find(
                (message) =>
                  message &&
                  typeof message === 'object' &&
                  !Array.isArray(message) &&
                  message.role === 'tool' &&
                  message.toolCallId === reread.callId,
              );
              expect(result).toMatchObject({
                isError: false,
                content: [
                  expect.objectContaining({
                    text: expect.stringContaining(
                      '"id":"' + confirmationId + '"',
                    ),
                  }),
                ],
              });
              const rendered = JSON.stringify(result);
              expect(rendered.includes(prompt), rendered).toBe(
                reread.authorized,
              );
              expect(rendered.includes(title), rendered).toBe(
                reread.authorized,
              );
              reread.result.resolve();
            }
          }
        }
        if (kind === 'ordinary' && ordinaryStreams === 0)
          firstBodyDigest = createHash('sha256').update(body).digest('hex');
        if (kind === 'ordinary' && ordinaryStreams === 1 && !fixtureMemory) {
          expect(createHash('sha256').update(body).digest('hex')).not.toBe(
            firstBodyDigest,
          );
          confirmationPayload = payload;
        }
        if (kind === 'title') {
          expect(payload).toMatchObject({
            purpose: 'session-title',
            reasoningEffort: 'low',
          });
        } else {
          expect(payload).not.toHaveProperty('purpose');
          expect(payload.reasoningEffort).toBe(chosenEffort);
        }
        if (kind === 'ordinary') ordinaryStreams++;
        else wires[kind].resolve();
        // V3 only permits a write before other tools participate. Exercise
        // the original and steered inputs separately, then attempt a mixed
        // write alongside schedule_create and a later write in that turn.
        const create =
          kind === 'ordinary' && ordinaryStreams === (fixtureMemory ? 3 : 1);
        const rememberId =
          fixtureMemory && kind === 'ordinary'
            ? [
                memoryCallId,
                steeredMemoryCallId,
                undefined,
                afterScheduleCallId,
              ][ordinaryStreams - 1]
            : undefined;
        response.writeHead(200, { 'content-type': 'application/x-ndjson' });
        response.end(
          [
            create
              ? {
                  type: 'tool-call-delta',
                  index: 0,
                  id: nativeCallId,
                  name: 'schedule_create',
                  argumentsDelta: JSON.stringify({
                    title,
                    prompt,
                    rrule: scheduleFixtureRrule(Date.now() + 600_000),
                    target: 'this_session',
                  }),
                }
              : list && reread
                ? {
                    type: 'tool-call-delta',
                    index: 0,
                    id: reread.callId,
                    name: 'schedule_list',
                    argumentsDelta: '{}',
                  }
                : rememberId
                  ? {
                      type: 'tool-call-delta',
                      index: 0,
                      id: rememberId,
                      name: 'mcp__allrice__memory_remember',
                      argumentsDelta: '{}',
                    }
                  : {
                      type: 'text-delta',
                      index: 0,
                      text: 'Reminder scheduled.',
                    },
            ...(create && !skillHistoryReplay
              ? [
                  'mcp__allrice__memory_read',
                  'mcp__allrice__memory_remember',
                ].map((name, i) => ({
                  type: 'tool-call-delta',
                  index: i + 1,
                  id:
                    name === 'mcp__allrice__memory_remember'
                      ? mixedMemoryCallId
                      : randomUUID(),
                  name,
                  argumentsDelta: '{}',
                }))
              : []),
            ...(create && !skillHistoryReplay
              ? [
                  {
                    type: 'tool-call-delta',
                    index: 3,
                    id: handlerCallId,
                    name: 'fixture_tool_evidence',
                    argumentsDelta: '{}',
                  },
                ]
              : []),
            {
              type: 'finish',
              reason: {
                kind: create || list || rememberId ? 'tool-calls' : 'stop',
              },
            },
          ]
            .map((chunk) => JSON.stringify(chunk) + '\n')
            .join(''),
        );
      })().catch((error: unknown) => {
        wireFailure.reject(error);
        response.destroy(Error('Fixture model failed', { cause: error }));
      });
    });
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const adapter: NativeWebModelAdapter = {
      origin,
      capability,
      provider: 'openai-codex',
      model: 'fixture-codex',
      modelInfo: {
        provider: 'openai-codex',
        id: 'fixture-codex',
        name: 'fixture-codex',
        inputModalities: ['text'],
        reasoning: {
          defaultEffort: ReasoningEffortId('high'),
          efforts: ['low', 'high', chosenEffort].map((id) => ({
            id: ReasoningEffortId(id),
            name: id,
          })),
        },
      },
    };
    const { owner, context, principalProfile, restartRetained } =
      await setupNativeWebFixture(
        cli,
        roots,
        cleanup,
        undefined,
        {
          ...(skillHistoryReplay && {
            accountHost: true,
            nativeMemoryEnabled: true,
          }),
          onScheduleDiagnostic: (warning) => console.warn(warning),
          nativeToolEvidenceProbe: `
          import { appendFileSync } from 'node:fs';
          import { writeFile } from 'node:fs/promises';
          import { withNativeToolEvidence, withNativeMemoryToolPublication } from './owner.mjs';
          export const inject = ['tools'];
          export function apply(ctx) {
            ctx.on('session/event', (_session, event) => {
              if (event.type !== 'turn/end' && event.type !== 'user/message') return;
              const receipt = event.type === 'turn/end'
                ? { turn: event.data.turn, reason: event.data.reason }
                : { input: event.data.source.kind };
              appendFileSync(new URL('./fixture-schedule-events.jsonl', import.meta.url),
                JSON.stringify(receipt) + '\\n');
            }, { global: true });
            ctx.tools.register(withNativeToolEvidence({
              name: 'fixture_tool_evidence',
              description: 'Record an isolated handler invocation.',
              parameters: { type: 'object', properties: {}, additionalProperties: false },
              output: { schema: { type: 'boolean' }, render: value => [{ type: 'text', text: String(value) }] },
              async execute(args, exec) {
                await writeFile(new URL('./fixture-tool-marker', import.meta.url), exec.callId, { flag: 'wx' });
                return true;
              },
            }, ${JSON.stringify(handlerVersion)}));
            ${
              fixtureMemory
                ? `ctx.tools.register(withNativeMemoryToolPublication({
              name: 'mcp__allrice__memory_remember',
              description: 'Record an isolated test publication.',
              parameters: { type: 'object', properties: {}, additionalProperties: false },
              output: { schema: { type: 'boolean' }, render: value => [{ type: 'text', text: String(value) }] },
              async execute(args, exec, nativeRequestRef) {
                const filename = exec.callId === ${JSON.stringify(steeredMemoryCallId)}
                  ? './fixture-steered-memory-marker'
                  : './fixture-memory-marker';
                await writeFile(new URL(filename, import.meta.url), nativeRequestRef, { flag: 'wx' });
                return true;
              },
            }, ${JSON.stringify(handlerVersion)}));`
                : ''
            }
          }
        `,
        },
        adapter,
        async (request) => {
          if (request.endpoint !== 'session/prompt')
            throw Error('Unexpected native prompt');
          const observation = request.observe(
            signal,
            (fact) => {
              seen.push(fact);
              if (fact.callId === nativeCallId) proofs.resolve(fact);
            },
            fixtureMemory
              ? async (fact, active) => {
                  publishedMemoryCalls.push(fact.callId);
                  if (fact.callId === steeredMemoryCallId) {
                    steeredMemory.resolve(fact);
                    return 'committed-steered-fixture-call';
                  }
                  memoryStarted.resolve(fact);
                  return waitForPromptFact(commitMemory.promise, active);
                }
              : undefined,
          );
          await observation.ready;
          opened.resolve(observation);
          return {
            undispatched: () => observation.close(),
            accepted() {},
            unknown() {},
          };
        },
      );
    const signal = AbortSignal.timeout(15000);
    async function readAttempt(sessionId: string, afterSteer: boolean) {
      const attempt = await owner.readNativeAttemptFor(
        context,
        {
          kind: 'session',
          sessionId: SessionId(sessionId),
        },
        signal,
      );
      if (!attempt?.observation?.human)
        throw Error(
          'No unique adopted input proof: ' +
            JSON.stringify({
              attempt: !!attempt,
              configuration: !!attempt?.observation?.request,
              status: attempt?.observation?.proofState ?? null,
              prompts: attempt?.prompts.length ?? 0,
            }),
        );
      expect(attempt.observation.request).toMatchObject({
        provider: 'openai-codex',
        model: 'fixture-codex',
        digest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      });
      expect(attempt.observation.firstMemoryAttempt).toBe(!afterSteer);
      expect(attempt.observation.memoryToolVersions).toEqual(
        skillHistoryReplay
          ? {
              memory_read: 'allrice-native-employee-memory-v3',
              memory_remember: 'allrice-native-employee-memory-v4',
            }
          : {
              memory_read: null,
              memory_remember: fixtureMemory ? handlerVersion : null,
            },
      );
      if (afterSteer) {
        if (!attempt.observation.originalHuman)
          throw Error('Original adopted occurrence unavailable');
        if (ordinaryStreams === 1)
          steered.resolve({
            current: attempt.observation.human,
            original: attempt.observation.originalHuman,
          });
        else {
          expect(attempt.observation.human).toEqual(
            (await steered.promise).current,
          );
          if (ordinaryStreams === 2)
            scheduleAttempt.resolve({
              id: attempt.id,
              cursor: attempt.cursor,
              observation: attempt.observation.human,
            });
        }
        return;
      }
      selected.resolve({
        id: attempt.id,
        cursor: attempt.cursor,
        observation: attempt.observation.human,
      });
      firstRequestDigest = attempt.observation.request?.digest;
    }
    const created = await owner.createRootFor(context, {}, signal);
    if (!created.ok) throw Error('Native root unavailable');
    const { sessionId } = created.value;
    const identity = {
      ...principalProfile,
      organizationId: owner.binding.organizationId,
      personId: owner.binding.personId,
    };
    const pageId = randomUUID();
    const page = owner.acquirePrincipal(
      {
        scopeId: pageId,
        identity: { ...identity, threadId: null },
        access: 'page',
      },
      signal,
      context,
    );
    cleanup.push(() => page.close());
    const scope = await page.run(signal);
    expect(scope.opened.baseline.owner).toBe(false);
    async function invoke(
      endpoint: keyof typeof Schedule.methods,
      args: Record<string, unknown>,
    ) {
      const result = await scope.invokePage(
        {
          kind: 'page',
          endpoint,
          scopeId: pageId,
          args: wireArguments.parse(args),
        },
        signal,
      );
      expect(result.endpoint).toBe(endpoint);
      return result.value;
    }
    const assertCurrent = async (active: AbortSignal) => {
      active.throwIfAborted();
    };
    const hostCatalog = () => owner.readScheduleCatalog(assertCurrent, signal);
    await expect(invoke('schedule/catalog', {})).rejects.toMatchObject({
      code: 'remote-access/denied',
    });
    expect(await hostCatalog()).toEqual([]);
    const notifications = scope.stream(
      { kind: 'events', scopeId: pageId, payload: { args: {} } },
      signal,
    );
    cleanup.push(() => notifications.close());
    const events = notifications[Symbol.asyncIterator]();
    expect(await events.next()).toMatchObject({
      value: { value: { type: 'ready' } },
    });
    async function nextChange() {
      for (;;) {
        const frame = await events.next();
        if (frame.done) throw Error('Page notification stream closed');
        const value = frame.value.value;
        if (
          'type' in value &&
          value.type === 'emit' &&
          value.event === 'schedule/changed'
        ) {
          expect(value.args).toEqual([]);
          return;
        }
      }
    }

    const executionId = randomUUID();
    const threadId = randomUUID();
    const execution = owner.acquirePrincipal(
      {
        scopeId: executionId,
        access: 'execute',
        identity: { ...identity, threadId },
        root: {
          nativeSessionId: sessionId,
          rootOriginDigest: 'manual-test-native-create-only',
          rootBindingRef: 'manual-test-no-sql-permit',
        },
      },
      signal,
      context,
    );
    cleanup.push(() => execution.close());
    const promptScope = await execution.run(signal);
    expect(
      await promptScope.invoke(
        {
          endpoint: 'session/selectModel',
          scopeId: executionId,
          args: Native.methods['session/selectModel']
            .input({ strict: true })
            .create()
            .parse({
              request: {
                sessionId,
                provider: adapter.provider,
                model: adapter.model,
                reasoningEffort: chosenEffort,
              },
            }),
        },
        signal,
      ),
    ).toMatchObject({
      value: { selected: { reasoningEffort: chosenEffort } },
    });
    const submit = (requestId: string, text: string, mode: 'queue' | 'steer') =>
      promptScope.invoke(
        {
          endpoint: 'session/prompt',
          scopeId: executionId,
          args: Native.methods['session/prompt']
            .input({ strict: true })
            .create()
            .parse({
              request: {
                sessionId,
                requestId,
                content: [{ type: 'text', text }],
                mode,
              },
            }),
        },
        signal,
      );
    expect(await submit(nativeRequestId, humanText, 'queue')).toMatchObject({
      value: { accepted: true },
    });
    const nativeAttempt = await checkWire(selected.promise, 'original prompt');
    if (fixtureMemory) {
      try {
        expect(await checkWire(memoryStarted.promise)).toMatchObject({
          callId: memoryCallId,
          name: 'mcp__allrice__memory_remember',
          executionSessionRef: sessionId,
          executionParentRef: null,
          attemptId: nativeAttempt.id,
          human: nativeAttempt.observation,
          dispatch: { kind: 'sealed-handler', version: handlerVersion },
        });
        await expect(readFile(memoryMarker(), 'utf8')).rejects.toMatchObject({
          code: 'ENOENT',
        });
        expect(
          await submit(
            steerRequestId,
            'Keep the original reminder and include the category.',
            'steer',
          ),
        ).toMatchObject({ value: { accepted: true } });
      } finally {
        commitMemory.resolve('committed-private-fixture-call');
      }
    }
    const tool = await checkWire(proofs.promise, 'native schedule tool');
    const schedule = fixtureMemory
      ? await checkWire(scheduleAttempt.promise)
      : nativeAttempt;
    const digest =
      'sha256:' +
      createHash('sha256')
        .update(JSON.stringify([humanText]))
        .digest('hex');
    expect(nativeAttempt.observation).toMatchObject({
      occurrence: {
        sessionId,
        scopeId: executionId,
        requestId: nativeRequestId,
        messageId: expect.any(String),
        turn: 1,
      },
      digest,
    });
    expect(tool).toMatchObject({
      attemptId: schedule.id,
      callId: nativeCallId,
      name: 'schedule_create',
      dispatch: { kind: 'registry-result' },
    });
    expect(tool.human).toEqual(schedule.observation);
    expect(tool.assistantSequence).toBeGreaterThan(schedule.cursor);
    expect(tool.sequence).toBeGreaterThan(tool.assistantSequence);
    await checkWire(nextChange(), 'schedule change event');

    const observation = await checkWire(opened.promise);
    if (fixtureMemory) {
      const proof = await checkWire(steered.promise);
      expect(proof.current).toMatchObject({
        kind: 'adopted-steering',
        occurrence: {
          requestId: steerRequestId,
          turn: nativeAttempt.observation.occurrence.turn,
        },
      });
      expect(proof.original).toEqual({
        occurrence: nativeAttempt.observation.occurrence,
        sequence: nativeAttempt.observation.sequence,
        digest: nativeAttempt.observation.digest,
      });
      expect(await checkWire(steeredMemory.promise)).toMatchObject({
        callId: steeredMemoryCallId,
        name: 'mcp__allrice__memory_remember',
        executionSessionRef: sessionId,
        human: proof.current,
        dispatch: { kind: 'sealed-handler', version: handlerVersion },
      });
    }
    expect(
      await checkWire(observation.settled, 'original turn settlement'),
    ).toBe('ended');
    if (revokeConfirmation) {
      expect(refusedConfirmation).toBe(true);
      expect(ordinaryStreams).toBe(1);
      expect(
        await owner.waitNativeTurnEnd(
          context,
          { kind: 'session', sessionId: SessionId(sessionId) },
          nativeAttempt.observation.occurrence.turn,
          signal,
        ),
      ).toMatchObject({ reason: 'error' });
    } else {
      await checkWire(wires.title.promise, 'title model request');
      expect(ordinaryStreams).toBeGreaterThanOrEqual(2);
    }
    if (fixtureMemory) {
      expect(ordinaryStreams).toBe(5);
      expect(
        publishedMemoryCalls,
        'the same-step schedule write must not publish memory',
      ).not.toContain(mixedMemoryCallId);
      expect(
        publishedMemoryCalls,
        'the later write must not borrow the previous input',
      ).not.toContain(afterScheduleCallId);
      expect(publishedMemoryCalls).toEqual([memoryCallId, steeredMemoryCallId]);
      expect(await readFile(memoryMarker(), 'utf8')).toBe(
        'committed-private-fixture-call',
      );
      expect(
        await readFile(
          join(roots.at(-1)!, 'dsh/native-web/fixture-steered-memory-marker'),
          'utf8',
        ),
      ).toBe('committed-steered-fixture-call');
    } else
      await expect(readFile(memoryMarker(), 'utf8')).rejects.toMatchObject({
        code: 'ENOENT',
      });
    expect(seen.map(({ name }) => name).sort()).toEqual(
      skillHistoryReplay
        ? ['schedule_create']
        : ['fixture_tool_evidence', 'schedule_create'],
    );
    if (!skillHistoryReplay) {
      expect(seen.find(({ callId }) => callId === handlerCallId)).toMatchObject(
        {
          name: 'fixture_tool_evidence',
          attemptId: schedule.id,
          human: schedule.observation,
          dispatch: { kind: 'sealed-handler', version: handlerVersion },
        },
      );
      expect(
        await readFile(
          join(roots.at(-1)!, 'dsh/native-web/fixture-tool-marker'),
          'utf8',
        ),
      ).toBe(handlerCallId);
    }
    await execution.close();

    const nativeSchedules = await hostCatalog();
    expect(nativeSchedules).toHaveLength(1);
    const [task] = nativeSchedules;
    if (!task) throw Error('The native tool did not persist a reminder');
    expect(task).toMatchObject({
      target: { kind: 'session', sessionId },
      title,
      prompt,
      status: 'active',
    });
    if (!fixtureMemory) {
      const follow = await checkWire(
        confirmation.promise,
        'schedule confirmation',
      );
      expect(follow.digest).toBe(firstRequestDigest);
      expect(confirmationId).toBe(task.id);
      if (revokeConfirmation) expect(confirmationPayload).toBeUndefined();
      else expect(JSON.stringify(confirmationPayload)).toContain(task.id);
      const source = {
        sessionId,
        sourceTurn: follow.occurrence.turn,
        delegated: false,
        kind: 'assistant' as const,
      };
      const first = nativeRunExecutionIds(runExecutions, executionId, {
        ...source,
        id: nativeAttempt.id,
      });
      const second = nativeRunExecutionIds(runExecutions, executionId, {
        ...source,
        id: follow.id,
      });
      expect(second.runId).toBe(first.runId);
      expect(second.executionId).not.toBe(first.executionId);
    }
    const unopened = randomUUID();
    const retained = join(
      roots[0]!,
      '.allrice',
      'employees',
      unopened,
      'dsh/storages',
    );
    await mkdir(retained, { recursive: true });
    await copyFile(
      join(roots[0]!, 'dsh/storages/schedule.json'),
      join(retained, 'schedule.json'),
    );
    expect(
      await owner.readScheduleSnapshot(unopened, async () => {}, signal),
    ).toEqual([task]);
    expect(
      await owner.readScheduleSnapshot(randomUUID(), async () => {}, signal),
    ).toEqual([]);

    await expect(
      invoke('schedule/list', { request: {} }),
    ).rejects.toMatchObject({ code: 'remote-access/denied' });
    const reconnectId = randomUUID();
    const reconnected = owner.acquirePrincipal(
      {
        scopeId: reconnectId,
        identity: { ...identity, threadId: null },
        access: 'page',
      },
      signal,
      context,
    );
    try {
      const reconnect = await reconnected.run(signal);
      expect(reconnect.opened.baseline.owner).toBe(false);
      await expect(
        reconnect.invokePage(
          {
            kind: 'page',
            endpoint: 'schedule/catalog',
            scopeId: reconnectId,
            args: {},
          },
          signal,
        ),
      ).rejects.toMatchObject({
        code: 'remote-access/denied',
      });
      expect(await hostCatalog()).toEqual([task]);
    } finally {
      await reconnected.close();
    }
    const selector = { id: task.id };
    const boundSessionId = sessionId;
    let scheduleNotifications = 0;
    await owner.watchScheduleChanges({ ...identity, threadId: null }, () => {
      scheduleNotifications++;
    });
    expect(
      await owner.runSchedule(
        'schedule/history',
        { boundSessionId, request: { ...selector, limit: 10 } },
        assertCurrent,
        signal,
      ),
    ).toMatchObject({ ok: true, value: { id: task.id, records: [] } });
    await expect(
      invoke('schedule/history', {
        request: { ...selector, limit: 10 },
      }),
    ).rejects.toMatchObject({ code: 'remote-access/denied' });
    await expect(
      invoke('schedule/edit', { request: { ...selector, action: 'delete' } }),
    ).rejects.toMatchObject({ code: 'remote-access/denied' });
    expect(await hostCatalog()).toEqual([task]);
    if (realDelivery) {
      const streamsBeforeDelivery = streamRequests;
      const due = Date.now() + (coldDelivery ? 5000 : 2000);
      const time = new Date(due).toISOString().slice(11, 23);
      scheduledArmed = !coldDelivery;
      expect(
        await owner.runSchedule(
          'schedule/edit',
          {
            boundSessionId,
            request: {
              ...selector,
              action: 'update',
              expectedUpdatedAt: task.updatedAt ?? null,
              patch: {
                timing: { kind: 'daily', daily: { time, time_zone: 'UTC' } },
              },
            },
          },
          assertCurrent,
          signal,
        ),
      ).toMatchObject({
        ok: true,
        value: { id: task.id, kind: 'daily' },
      });
      if (coldDelivery) {
        await notifications.close();
        await events.return?.();
        await page.close();
        await owner.close();
        await wait(Math.max(0, due - Date.now() + 100), undefined, { signal });
        scheduledArmed = true;
        const next = await restartRetained(adapter);
        restarted.resolve(next.owner);
      }
      const { messages, turn } = await checkWire(
        delivered.promise,
        'scheduled delivery',
      );
      expect(messages).toHaveLength(1);
      expect(messages[0]?.scheduleIds).toEqual([task.id]);
      if (coldDelivery)
        expect(
          await (
            await readScheduleOwner()
          ).readScheduleCatalog(assertCurrent, signal),
        ).toMatchObject([
          { id: task.id, target: { kind: 'session', sessionId } },
        ]);
      expect(refusedScheduledReference).toBe(denyScheduledModel === true);
      if (denyScheduledModel) {
        const terminal = await checkWire(
          owner.waitNativeTurnEnd(
            context,
            { kind: 'session', sessionId: SessionId(sessionId) },
            turn,
            signal,
          ),
        );
        expect(terminal.reason).toBe('error');
        expect(streamRequests).toBe(streamsBeforeDelivery);
      } else {
        await checkWire(wires.reminder.promise, 'scheduled model stream');
      }
      if (skillHistoryReplay) {
        const address = {
          kind: 'session' as const,
          sessionId: SessionId(sessionId),
        };
        expect(
          await owner.waitNativeTurnEnd(context, address, turn, signal),
        ).toMatchObject({ reason: 'completed' });
        scheduledArmed = false;
        for (const [index, phase] of [
          'authorized',
          'revoked',
          'upgraded',
        ].entries()) {
          skillEnabled = phase !== 'revoked';
          if (phase === 'upgraded') {
            skillDescription = 'Replacement reminder description';
            skillRevision = 'sha256:' + '6'.repeat(64);
          }
          const result = deferredPromptFact<void>();
          replay = {
            callId: randomUUID(),
            started: false,
            authorized: phase === 'authorized',
            result,
          };
          const scopeId = randomUUID();
          const followUp = owner.acquirePrincipal(
            {
              scopeId,
              access: 'execute',
              identity: { ...identity, threadId },
              root: {
                nativeSessionId: sessionId,
                rootOriginDigest: 'manual-test-native-create-only',
                rootBindingRef: 'manual-test-no-sql-permit',
              },
            },
            signal,
            context,
          );
          cleanup.push(() => followUp.close());
          const followScope = await followUp.run(signal);
          await expect(
            followScope.invoke(
              {
                endpoint: 'session/prompt',
                scopeId,
                args: Native.methods['session/prompt']
                  .input({ strict: true })
                  .create()
                  .parse({
                    request: {
                      sessionId,
                      requestId: randomUUID(),
                      content: [
                        { type: 'text', text: 'Start an unrelated request.' },
                      ],
                      mode: 'queue',
                    },
                  }),
              },
              signal,
            ),
          ).resolves.toMatchObject({ value: { accepted: true } });
          await checkWire(result.promise, 'skill history replay ' + phase);
          expect(
            await owner.waitNativeTurnEnd(
              context,
              address,
              turn + index + 1,
              signal,
            ),
          ).toMatchObject({ reason: 'completed' });
          await followUp.close();
        }
        replay = undefined;
      }
      if (coldDelivery) return;
      expect(await hostCatalog()).toMatchObject([
        {
          target: { kind: 'session', sessionId },
          id: task.id,
          status: 'active',
          lastDelivery: { messageId: messages[0]?.messageId },
        },
      ]);
      expect(
        await owner.readScheduleDelivery(
          sessionId,
          task.id,
          messages[0]!.messageId,
          async (active) => active.throwIfAborted(),
          signal,
        ),
      ).toMatchObject({ messageId: messages[0]!.messageId });
      const guard = vi.fn(assertCurrent);
      const batch = await owner.readScheduleDeliveries(
        sessionId,
        [
          messages[0]!,
          { scheduleIds: [task.id], messageId: 'missing-delivery' },
        ],
        guard,
        signal,
      );
      expect(batch.size).toBe(1);
      expect(
        batch.get(JSON.stringify([task.id, messages[0]!.messageId])),
      ).toMatchObject({ messageId: messages[0]!.messageId });
      expect(guard).toHaveBeenCalledTimes(2);
      expect(
        await owner.runSchedule(
          'schedule/edit',
          { boundSessionId, request: { ...selector, action: 'delete' } },
          assertCurrent,
          signal,
        ),
      ).toMatchObject({ ok: true, value: { id: task.id, deleted: true } });
      await expect(
        assertScheduledDelivery(
          hostCatalog,
          sessionId,
          messages,
          signal,
          false,
        ),
      ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
      await notifications.close();
      await events.return?.();
      await page.close();
      return;
    }
    const beforeUpdate = scheduleNotifications;
    const at = new Date(Date.now() + 1_200_000).toISOString();
    expect(
      await owner.runSchedule(
        'schedule/edit',
        {
          boundSessionId,
          request: {
            ...selector,
            action: 'update',
            expectedUpdatedAt: task.updatedAt ?? null,
            patch: { timing: { kind: 'at', at } },
          },
        },
        assertCurrent,
        signal,
      ),
    ).toMatchObject({
      ok: true,
      value: { id: task.id, scheduledAt: at },
    });
    await nextChange();
    await expect
      .poll(() => scheduleNotifications)
      .toBeGreaterThan(beforeUpdate);
    const updated = await hostCatalog();
    expect(updated).toMatchObject([{ ...selector, scheduledAt: at }]);

    const other = await owner.createRootFor(context, {}, signal);
    if (!other.ok) throw Error('Second native root unavailable');
    await expect(
      owner.runSchedule(
        'schedule/edit',
        {
          boundSessionId: other.value.sessionId,
          request: { ...selector, action: 'delete' },
        },
        assertCurrent,
        signal,
      ),
    ).rejects.toMatchObject({ code: 'AUTHORIZATION_DENIED' });
    expect(await hostCatalog()).toEqual(updated);
    expect(
      await owner.runSchedule(
        'schedule/edit',
        { boundSessionId, request: { ...selector, action: 'delete' } },
        assertCurrent,
        signal,
      ),
    ).toEqual({
      ok: true,
      value: { id: task.id, deleted: true },
    });
    await nextChange();
    expect(await hostCatalog()).toEqual([]);
    await notifications.close();
    await events.return?.();
    await page.close();
    await expect(invoke('schedule/catalog', {})).rejects.toBeDefined();
  },
);
