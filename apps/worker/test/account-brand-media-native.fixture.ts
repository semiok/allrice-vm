import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type {
  BrandMediaAiOutput,
  DEntryAccountHostKey,
  DEntryEmployeeSessionBinding,
  DEntryIdentity,
  RequestContext,
} from '@allrice/contracts';
import { brandMediaAiTool } from '@allrice/contracts';
import { readPlatformModelSettings } from '@allrice/database';
import { TYPERT_REMOTE } from '@deepseek-ai/dsh-api-session-controller/remote';
import { SessionId } from '@deepseek-ai/dsh-session';
import { expect } from 'vitest';
import type { GatewayProvider } from '@allrice/model-gateway';
import { ReasoningEffortId, ToolCallId } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import {
  closeServer,
  deferred,
  listen,
} from '../../../packages/model-gateway/src/gateway.fixture.ts';
import { accountBrandMediaDescriptor } from '../src/native-web/account-brand-media-descriptor.js';
import type { openBrandMediaControlFixture } from './account-brand-media-control.fixture.js';
import { withAccountPromptScope } from '../src/native-web/account-prompt-scope.js';
import { openBrandMediaModelFixture } from './account-brand-media-model.fixture.js';
import { setupNativeWebFixture } from '../src/native-web/owner.native.fixture.js';
import { waitForPromptFact } from '../src/native-web/prompt-observation.js';
import { createAccountTaskObserver } from '../src/native-web/account-task-observer.js';
import type { NativeInboxLookup } from '../src/native-web/account-guest-control.js';

function strictArguments(output: BrandMediaAiOutput) {
  return JSON.stringify({
    candidates: output.candidates ?? null,
    draft: output.draft ?? null,
    image: output.image ?? null,
  });
}

/** The macOS Host fixture proxies the same control commands into the Worker.
 * The model is synthetic, but rc.2 owns the tool, prompt and conversation. */
export async function openBrandMediaNativeFixture(input: {
  host: DEntryAccountHostKey;
  identity: DEntryIdentity;
  context: RequestContext;
  sessionId: string;
  relay: Awaited<ReturnType<typeof openBrandMediaControlFixture>>;
  title: string;
  signal: AbortSignal;
  meter?: { binding: DEntryEmployeeSessionBinding; runId: string };
}) {
  const { identity, context, relay, signal, title } = input;
  const sessionId = SessionId(input.sessionId);
  const readTool = accountBrandMediaDescriptor.readTool.name;
  const skillName = accountBrandMediaDescriptor.skillName;
  const roots: string[] = [];
  const cleanup: (() => Promise<void>)[] = [];
  type Turn = {
    enabled: boolean;
    advance: ReturnType<typeof deferred<void>>;
    firstModel: ReturnType<typeof deferred<void>>;
    result: ReturnType<typeof deferred<void>>;
    rounds: number;
    ai?: {
      text: string;
      output: BrandMediaAiOutput;
      expectedState: string;
      attemptId: string;
      wireMaterials?: {
        include: readonly string[];
        exclude: readonly string[];
      };
    };
  };
  let turn: Turn | undefined;
  let metered:
    Awaited<ReturnType<typeof openBrandMediaModelFixture>> | undefined;
  const server = createServer((request, response) => {
    const current = turn;
    void (async () => {
      if (request.url === '/v1/account-control') {
        await relay.handle(request, response);
        return;
      }
      if (request.url === '/v1/reference') {
        if (!current) throw Error('Native model has no current test turn');
        current.firstModel.resolve();
        await waitForPromptFact(current.advance.promise, signal);
      }
      if (metered) {
        await metered.handle(request, response);
        return;
      }
      const chunks: Buffer[] = [];
      for await (const bytes of request) chunks.push(Buffer.from(bytes));
      const payload: unknown = JSON.parse(
        Buffer.concat(chunks).toString('utf8'),
      );
      function json(value: unknown, status = 200) {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(value));
      }
      if (request.url?.startsWith('/v1/reference')) {
        json({ reference: 'r'.repeat(43) });
        return;
      }
      expect(request.url).toBe('/v1/stream');
      const body = z
        .object({
          purpose: z.string().optional(),
          messages: z.array(z.unknown()),
          tools: z.array(z.object({ name: z.string() })).optional(),
        })
        .parse(payload);
      const assistant = body.purpose !== 'session-title';
      if (assistant && !current)
        throw Error('Missing native conversation turn');
      let tool: { name: string; argumentsDelta: string } | undefined;
      if (assistant && current) {
        const projected = JSON.stringify(payload);
        const offered =
          body.tools?.some(({ name }) => name === readTool) ?? false;
        if (!current.ai) expect(offered).toBe(current.enabled);
        if (current.ai && ++current.rounds === 1) {
          expect(body.tools?.map(({ name }) => name)).toEqual([
            brandMediaAiTool,
          ]);
          expect(projected).toContain(
            JSON.stringify(current.ai.text).slice(1, -1),
          );
          tool = {
            name: brandMediaAiTool,
            argumentsDelta: strictArguments(current.ai.output),
          };
        } else if (current.ai) {
          expect(body.tools ?? []).toEqual([]);
          expect(JSON.stringify(body.messages)).toContain(
            current.ai.expectedState,
          );
          current.result.resolve();
        } else if (current.enabled && ++current.rounds === 1) {
          expect(projected).toContain(skillName);
          tool = {
            name: 'skill',
            argumentsDelta: JSON.stringify({ name: skillName }),
          };
        } else if (current.enabled && current.rounds === 2) {
          expect(projected).toContain('品牌自媒体使用说明');
          tool = {
            name: readTool,
            argumentsDelta: JSON.stringify({
              view: 'topics',
              articleId: null,
              month: null,
              timezone: null,
              cursor: null,
            }),
          };
        } else if (current.enabled) {
          expect(JSON.stringify(body.messages)).toContain(title);
          current.result.resolve();
        } else {
          expect(projected).not.toContain(title);
          expect(projected).not.toContain(readTool);
          expect(projected).not.toContain('allrice:brand-media');
          expect(projected).not.toContain(
            accountBrandMediaDescriptor.skillName,
          );
          current.result.resolve();
        }
      }
      const event = tool
        ? {
            type: 'tool-call-delta',
            index: 0,
            id: randomUUID(),
            ...tool,
          }
        : {
            type: 'text-delta',
            index: 0,
            text: assistant && current?.enabled ? title : 'Fixture reply.',
          };
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.end(
        JSON.stringify(event) +
          '\n' +
          JSON.stringify({
            type: 'finish',
            reason: { kind: tool ? 'tool-calls' : 'stop' },
          }) +
          '\n',
      );
    })().catch((error: unknown) => {
      current?.result.reject(error);
      response.destroy();
    });
  });
  async function close() {
    turn?.advance.resolve();
    const failed: unknown[] = [];
    for (const release of cleanup.splice(0).reverse()) {
      try {
        await release();
      } catch (error) {
        failed.push(error);
      }
    }
    for (const root of roots.splice(0))
      await rm(root, { force: true, recursive: true });
    if (failed.length)
      throw new AggregateError(failed, 'Native BrandMedia fixture cleanup');
  }

  try {
    const origin = await listen(server);
    cleanup.push(() => closeServer(server));
    const managed = input.meter
      ? (await readPlatformModelSettings()).configuration
      : undefined;
    const cli = createRequire(
      new URL(
        '../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    ).resolve('@deepseek-ai/dsh/package.json');
    const f = await setupNativeWebFixture(
      join(dirname(cli), 'lib/bin.js'),
      roots,
      cleanup,
      undefined,
      {
        accountHost: true,
        accountHostKey: input.host,
        accountControlSecret: relay.secret,
        accountBrandMedia: 'production-control',
        ...(input.meter && { accountVocationalControl: true }),
        identity,
        loginSessionId: context.sessionId,
        startupTimeoutMs: 20_000,
      },
      {
        origin,
        capability: relay.capability,
        provider: 'openai-codex',
        model: input.meter ? 'gpt-6.2-sol' : 'brand-media-fixture',
        ...(managed && {
          accountModelSelection: { connectionId: managed.connectionId },
        }),
        modelInfo: {
          provider: 'openai-codex',
          id: input.meter ? 'gpt-6.2-sol' : 'brand-media-fixture',
          name: 'BrandMedia fixture',
          ...(managed && {
            reasoning: {
              efforts: [{ id: ReasoningEffortId('high'), name: 'High' }],
              defaultEffort: ReasoningEffortId('high'),
            },
          }),
        },
      },
    );
    expect(
      await f.owner.createRootFor(context, { sessionId }, signal),
    ).toMatchObject({ ok: true, value: { sessionId } });
    if (input.meter) {
      const needsCorrection = (ai: Turn['ai']) =>
        ai?.output.candidates?.length === 2;
      const stream: GatewayProvider['stream'] = async function* (
        _call,
        request,
      ) {
        const current = turn;
        const ai = current?.ai;
        if (!current || !ai) throw Error('Missing BrandMedia test turn');
        const round = ++current.rounds;
        const correct = needsCorrection(ai);
        if (round === 1 || (correct && round === 2)) {
          expect(request.tools?.map(({ name }) => name)).toEqual([
            brandMediaAiTool,
          ]);
          expect(JSON.stringify(request.messages)).toContain(
            JSON.stringify(ai.text).slice(1, -1),
          );
          if (round === 2)
            expect(JSON.stringify(request.messages)).toContain(
              '选题用 candidates，撰稿或改稿用 draft，配图用 image=true',
            );
          yield {
            type: 'tool-call-delta',
            index: 0,
            id: ToolCallId(randomUUID()),
            name: brandMediaAiTool,
            argumentsDelta: strictArguments(
              correct && round === 1 ? { image: true } : ai.output,
            ),
          };
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        expect(request.tools ?? []).toEqual([]);
        expect(JSON.stringify(request.messages)).toContain(ai.expectedState);
        current.result.resolve();
        yield { type: 'text-delta', index: 0, text: 'Fixture reply.' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      };
      metered = await openBrandMediaModelFixture({
        ...input.meter,
        context,
        host: input.host,
        fixture: f,
        cleanup,
        origin,
        signal,
        stream,
        verifyWireInput(text, tools) {
          const material = turn?.ai?.wireMaterials;
          const first = turn?.rounds === 0;
          const correcting = turn?.rounds === 1 && needsCorrection(turn.ai);
          expect(tools ?? []).toEqual(
            first || correcting
              ? [
                  expect.objectContaining({
                    type: 'function',
                    name: brandMediaAiTool,
                    parameters: expect.objectContaining({
                      properties: expect.objectContaining({
                        image: expect.objectContaining({
                          type: 'boolean',
                          const: true,
                        }),
                      }),
                    }),
                  }),
                ]
              : [],
          );
          if (!material) return;
          if (first)
            for (const expected of material.include)
              expect(text).toContain(expected);
          for (const excluded of material.exclude)
            expect(text).not.toContain(excluded);
        },
      });
    }
    const verify = (checking: AbortSignal) =>
      f.current(context, input.host, checking);
    async function control<T>(
      command: string,
      args: object,
      checking: AbortSignal,
    ): Promise<T> {
      const reply = await f.owner.readAccountControl(
        relay.secret,
        JSON.stringify({ generation: input.host.generation, command, args }),
        verify,
        checking,
      );
      if (!reply || typeof reply !== 'object' || !('value' in reply))
        throw Error('Missing native BrandMedia control receipt: ' + command);
      return reply.value as T;
    }
    const watch = metered && {
      sessionNative: metered.sessions,
      observe: createAccountTaskObserver({
        host: input.host,
        readInbox: (id, wanted: NativeInboxLookup, checking) =>
          control<{
            messageId: string;
            cursor: number;
            terminal: 'succeeded' | 'failed' | null;
          } | null>('read-inbox', { id, ...wanted }, checking),
        readCheckpoint: async () => null,
        readTeam: async () => ({ busy: false, revision: 0 }),
        readActivity: (id, checking, purpose) =>
          f.owner.readNativeActivity(verify, checking, SessionId(id), purpose),
      }),
    };
    return {
      watch,
      async prompt(
        requestId: string,
        enabled: boolean,
        accept: (messageId: string, cursor: number) => Promise<void>,
        ai?: Turn['ai'],
      ) {
        const current = {
          enabled,
          advance: deferred(),
          firstModel: deferred(),
          result: deferred(),
          rounds: 0,
          ai,
        };
        void current.result.promise.catch(() => {});
        turn = current;
        const issue = {
          scopeId: ai?.attemptId ?? randomUUID(),
          access: 'execute' as const,
          identity,
          root: {
            nativeSessionId: sessionId,
            rootOriginDigest: 'fixture-native-brand-source',
            rootBindingRef: 'fixture-owner-root',
          },
        };
        const ack = await withAccountPromptScope(
          f.owner,
          issue,
          context,
          requestId,
          { memory: false },
          signal,
          async (scope, observer, markInboxAccepted) => {
            await scope.invoke(
              {
                endpoint: 'session/prompt',
                scopeId: issue.scopeId,
                args: TYPERT_REMOTE.methods['session/prompt']
                  .input({ strict: true })
                  .create()
                  .parse({
                    request: {
                      sessionId,
                      requestId,
                      mode: 'queue',
                      content: [
                        {
                          type: 'text',
                          text: ai?.text ?? '请读取当前员工的品牌选题。',
                        },
                      ],
                    },
                  }),
              },
              signal,
            );
            markInboxAccepted();
            const messageId = await observer.readInsertedMessageId(signal);
            if (!messageId) throw Error('Missing native inbox proof');
            await waitForPromptFact(
              Promise.race([
                current.firstModel.promise,
                observer.settled.then((outcome) => {
                  throw Error(
                    `Native BrandMedia turn ended before its first model request (${outcome})`,
                  );
                }),
              ]),
              AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            );
            const attempt = await f.owner.readNativeAttemptFor(
              context,
              { kind: 'session', sessionId },
              signal,
            );
            expect(attempt?.prompts).toEqual(
              expect.arrayContaining([
                expect.objectContaining({ messageId, requestId }),
              ]),
            );
            if (!attempt) throw Error('Missing native model proof');
            await accept(messageId, attempt.cursor);
            current.advance.resolve();
            return {
              kind: 'accepted',
              settled: observer.settled,
              messageId,
              cursor: attempt.cursor,
            };
          },
        );
        await waitForPromptFact(current.result.promise, signal);
        await expect(waitForPromptFact(ack.settled, signal)).resolves.toBe(
          'ended',
        );
        await metered?.finish();
        turn = undefined;
        return { messageId: ack.messageId, cursor: ack.cursor };
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
