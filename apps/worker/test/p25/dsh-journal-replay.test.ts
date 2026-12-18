import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { describe, expect, it, vi } from 'vitest';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session';
import { foldSessionTitle } from '@deepseek-ai/dsh-session-title';

import { NATIVE_JOURNAL_CONTRACT } from '../../../../packages/contracts/src/native-journal-contract.ts';
import { latestTaskMessage } from '../p24/fixture.js';
import {
  completedTurn,
  corpusRoot,
  installSessions,
  type CorpusScenario,
} from './journal-corpus.js';
import { legacySessionFixture } from './legacy-session-fixture.js';

const { current, readsFrom } = NATIVE_JOURNAL_CONTRACT;
interface Capture {
  allriceCommit: string;
  allriceTree?: string;
  uncommitted: string[];
  distributionVersion: string;
  distributionGeneration?: string;
  nativeArtifactId: string;
  contract: { current: number };
}
const corpora = await Promise.all(
  (await readdir(corpusRoot))
    .filter((name) => /^contract-\d+$/.test(name))
    .map(async (name) => {
      const dir = join(corpusRoot, name);
      const manifest = JSON.parse(
        await readFile(join(dir, 'manifest.json'), 'utf8'),
      ) as {
        capturedWith: Capture;
        additionalCaptures?: Record<string, Capture>;
        scenarios: CorpusScenario[];
      };
      const scenario = (id: string) =>
        manifest.scenarios.find((item) => item.id === id)!;
      const version = manifest.capturedWith.contract.current;
      return { dir, name, version, scenario, manifest };
    }),
);
type Corpus = (typeof corpora)[number];
type JournalEvent =
  | SessionEvent
  | {
      type: `allrice/${string}`;
      seq: number;
      data: Record<string, unknown>;
    };
const { pendingNativeWait } = (await import(
  resolve(import.meta.dirname, '../../dsh/allrice-dsh-waits.mjs')
)) as {
  pendingNativeWait(agent: {
    session: { snapshotEvents(): JournalEvent[] };
  }): unknown;
};
const rows = (log: string) => log.split('\n').filter(Boolean);
const events = (log: string) =>
  rows(log)
    .slice(1)
    .map((line): JournalEvent => JSON.parse(line));

function retainedRows(original: string, current: string) {
  const retained = new Set(rows(current));
  return rows(original).filter((row) => !retained.has(row)).length;
}

type Observation = { checked: number; count: number };
function measure(meta: object) {
  const observed: Record<string, Observation> = {};
  Object.assign(meta, { dshGoldenReplay: observed });
  return (metric: string, checked: number, count: number) => {
    observed[metric] = { checked, count };
  };
}

/** Install one frozen journal into a fresh root and recover it with the
 * installed runtime and the tools it was recorded with. */
async function replay(corpus: Corpus, id: string, text: string, meta: object) {
  const scenario = corpus.scenario(id);
  const observe = measure(meta);
  const fixture = await legacySessionFixture(async () => ({ text }));
  // A recorded tool must never be dispatched again; the client turns a
  // throwing handler into a JSON-RPC error, so count the calls instead.
  const dispatched: string[] = [];
  const open = async () => {
    const runtime = await fixture.runtime(scenario.nativeTools);
    runtime.client.setRequestHandler(async (method) => {
      dispatched.push(method);
      throw new Error('Recorded tools must never be dispatched again');
    });
    await expect(
      runtime.client.recover(scenario.sessionId),
    ).resolves.toMatchObject({ recovered: true });
    return runtime;
  };
  try {
    await installSessions(corpus.dir, scenario, fixture.root);
    const original = await fixture.logs();
    expect(original.length).toBeGreaterThan(0);
    const recorded = events(original);
    observe(
      'unrecognizedObjects',
      recorded.length,
      recorded.filter(({ type }) => !KNOWN_SESSION_EVENT_TYPES.has(type))
        .length,
    );
    const { client, notices } = await open().then(
      (runtime) => {
        observe('objectsWithUnknownMigrationStatus', 1, 0);
        return runtime;
      },
      (error: unknown) => {
        observe('objectsWithUnknownMigrationStatus', 1, 1);
        throw error;
      },
    );
    observe(
      'duplicateExecutionsOrCharges',
      1,
      fixture.requests.length + dispatched.length,
    );
    expect(fixture.requests).toHaveLength(0);
    // One completed model turn; returns what the model was sent.
    const settle = async (action: Promise<unknown>) => {
      const from = notices.length;
      try {
        await action;
        await completedTurn(notices, from);
      } catch (error) {
        observe('requiredContinuationFailures', 1, 1);
        throw error;
      }
      observe('requiredContinuationFailures', 1, 0);
      observe(
        'duplicateExecutionsOrCharges',
        1,
        Math.max(0, fixture.requests.length - 1) + dispatched.length,
      );
      expect(fixture.requests).toHaveLength(1);
      const [request] = fixture.requests;
      const last = latestTaskMessage(request!)?.content;
      return {
        sent: JSON.stringify(request!.messages),
        last: typeof last === 'string' ? last : JSON.stringify(last),
      };
    };
    // A later process must read back what this build appended.
    const reopen = async () => {
      await client.close();
      const next = await open();
      await next.client.wait(scenario.sessionId);
      const log = await fixture.logs();
      observe(
        'unauthorizedDeletions',
        rows(original).length,
        retainedRows(original, log),
      );
      observe(
        'duplicateExecutionsOrCharges',
        1,
        Math.max(0, fixture.requests.length - 1) + dispatched.length,
      );
      expect(fixture.requests).toHaveLength(1);
      expect(log.startsWith(original)).toBe(true);
      expect(log).toContain(text);
      return { ...next, log };
    };
    return {
      client,
      fixture,
      scenario,
      settle,
      reopen,
      dispatched,
      original,
      notices,
      observe,
    };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

type Replay = Awaited<ReturnType<typeof replay>>;

function assertRecordedToolPairs(
  run: Replay,
  log: string,
  turns: readonly number[],
) {
  const recorded = events(log);
  const calls = recorded.filter((event) => event.type === 'tool/call');
  const results = recorded.filter((event) => event.type === 'tool/result');
  const expected = run.scenario.toolResults ?? [run.scenario.toolResult!];
  const sent = run.fixture.requests[0]!.messages;
  const deliveredCalls = sent.flatMap((message, index) =>
    message.role === 'assistant' && Array.isArray(message.tool_calls)
      ? message.tool_calls.map((call: unknown) => ({ call, index }))
      : [],
  );
  const deliveredResults = sent.filter(({ role }) => role === 'tool');
  const broken = expected.filter((text, index) => {
    const call = calls[index]?.data;
    const result = results[index]?.data;
    const outgoing = deliveredCalls[index];
    const incoming = deliveredResults[index];
    if (!call || !result || !outgoing || !incoming) return true;
    const returnedAt = sent.indexOf(incoming);
    const calledNext = deliveredCalls[index + 1]?.index ?? sent.length;
    return (
      call.turn !== turns[index] ||
      result.turn !== call.turn ||
      result.step !== call.step ||
      result.message.toolCallId !== call.callId ||
      !isDeepStrictEqual(result.message.content, [{ type: 'text', text }]) ||
      !('tool_call_id' in incoming) ||
      incoming.tool_call_id !== call.callId ||
      incoming.content !== text ||
      !isDeepStrictEqual(outgoing.call, {
        id: call.callId,
        type: 'function',
        function: { name: call.name, arguments: call.arguments },
      }) ||
      outgoing.index >= returnedAt ||
      returnedAt >= calledNext
    );
  });
  const distinctCalls = new Set(calls.map(({ data }) => data.callId));
  const duplicates = calls.length - distinctCalls.size;
  const extra = Math.max(
    0,
    ...[calls, results, deliveredCalls, deliveredResults].map(
      ({ length }) => length - expected.length,
    ),
  );
  run.observe(
    'lostAttachmentsToolResultsOrPendingTasks',
    expected.length,
    broken.length + Math.max(duplicates, extra),
  );
  expect(expected).toHaveLength(turns.length);
  expect(broken).toEqual([]);
  expect(duplicates).toBe(0);
  expect(extra).toBe(0);
}

const questionEvents = (log: string) =>
  events(log).filter(
    ({ type }) =>
      type.startsWith('allrice/wait/') || type.startsWith('allrice/input/'),
  );

type WaitReplay = Pick<
  Replay,
  'dispatched' | 'notices' | 'observe' | 'original'
> & {
  fixture: Pick<Replay['fixture'], 'logs' | 'requests'>;
  scenario: Pick<CorpusScenario, 'answer' | 'sessionId'>;
};

async function assertRepeatedContinuationRejected(
  run: WaitReplay,
  next: {
    client: Pick<Replay['client'], 'continueWait' | 'wait' | 'close'>;
    log: string;
    notices: Replay['notices'];
  },
) {
  const rejected = await next.client.continueWait(run.scenario.answer!).then(
    () => null,
    (error: unknown) => error,
  );
  await next.client.wait(run.scenario.sessionId);
  // An idle Agent can still have buffered JSONL. The acknowledged runtime
  // shutdown flushes the owned Session before the client returns.
  await next.client.close();
  const finalLog = await run.fixture.logs();
  const before = questionEvents(next.log);
  const after = questionEvents(finalLog);
  const duplicateCards = [...run.notices, ...next.notices].filter(
    (notice) => notice.method === 'session.user-question',
  );
  const duplicateModelCalls = Math.max(0, run.fixture.requests.length - 1);
  const duplicateEvents = Math.max(0, after.length - before.length);
  run.observe(
    'duplicateExecutionsOrCharges',
    2,
    duplicateModelCalls +
      duplicateEvents +
      duplicateCards.length +
      run.dispatched.length,
  );
  run.observe(
    'unauthorizedDeletions',
    rows(run.original).length,
    retainedRows(run.original, finalLog),
  );
  expect(rejected).toBeInstanceOf(Error);
  expect(String(rejected)).toContain('NATIVE_WAIT_CHANGED');
  expect(run.fixture.requests).toHaveLength(1);
  expect(run.dispatched).toEqual([]);
  expect(duplicateCards).toEqual([]);
  expect(
    after,
    'persisted question events changed after the rejected continuation',
  ).toEqual(before);
  expect(finalLog.startsWith(next.log)).toBe(true);
}

// Every corpus of a contract version this build still reads (MET-221). Each
// raise of `current` adds a corpus captured by capture-dsh-journal-v4.ts.
describe('DSH journal contract corpus', () => {
  it('counts a duplicate continuation written only when a rejected replay closes', async () => {
    const corpus = corpora[0]!;
    const scenario = corpus.scenario('continued-question');
    const file = scenario.files.find(({ path }) =>
      path.endsWith('/session.v4.jsonl'),
    )!;
    const original = await readFile(join(corpus.dir, file.path), 'utf8');
    const continued = questionEvents(original).find(
      ({ type }) => type === 'allrice/wait/continued',
    )!;
    const duplicate = JSON.stringify({
      ...continued,
      seq: events(original).at(-1)!.seq + 1,
    });
    const scope = await mkdtemp(join(tmpdir(), 'allrice-journal-close-'));
    const journal = join(scope, 'session.v4.jsonl');
    const logs = () => readFile(journal, 'utf8');
    const observe = vi.fn<WaitReplay['observe']>();
    let buffered = '';
    try {
      await writeFile(journal, original);
      await expect(
        assertRepeatedContinuationRejected(
          {
            dispatched: [],
            fixture: { logs, requests: [{ messages: [] }] },
            notices: [],
            observe,
            original,
            scenario,
          },
          {
            client: {
              async continueWait() {
                buffered = duplicate + '\n';
                throw Error('NATIVE_WAIT_CHANGED');
              },
              async wait() {
                expect(await logs()).toBe(original);
                return {};
              },
              async close() {
                await appendFile(journal, buffered);
              },
            },
            log: original,
            notices: [],
          },
        ),
      ).rejects.toThrow(
        'persisted question events changed after the rejected continuation',
      );
      expect(observe).toHaveBeenCalledWith(
        'duplicateExecutionsOrCharges',
        2,
        1,
      );
      expect(observe).toHaveBeenCalledWith(
        'unauthorizedDeletions',
        rows(original).length,
        0,
      );
    } finally {
      await rm(scope, { recursive: true, force: true });
    }
  });

  it('keeps one corpus for every readable contract version', () => {
    for (const { name, version } of corpora) {
      expect(name).toBe(`contract-${version}`);
      // Raising readsFrom retires the older corpora with their descriptors.
      expect(version).toBeGreaterThanOrEqual(readsFrom);
    }
    expect(corpora.map(({ version }) => version).sort((a, b) => a - b)).toEqual(
      Array.from({ length: current - readsFrom + 1 }, (_, i) => readsFrom + i),
    );
  });

  it('binds every frozen scenario to its recorded generation and capture', () => {
    const initialContractOne = new Set([
      'ordinary-tool',
      'parked-question',
      'answered-question',
      'continued-question',
      'bootstrap-reference',
    ]);
    for (const { manifest, version } of corpora) {
      for (const { id, capture } of manifest.scenarios) {
        if (version === 1 && !initialContractOne.has(id))
          expect(capture, id).toBeDefined();
        const source =
          capture === undefined
            ? manifest.capturedWith
            : manifest.additionalCaptures?.[capture];
        expect(source?.contract.current).toBe(version);
        expect(source?.allriceCommit).toMatch(/^[a-f0-9]{40}$/);
        expect(source?.nativeArtifactId).toMatch(/^sha256:[a-f0-9]{64}$/);
        expect(source?.distributionVersion).toMatch(/^\d+\.\d+\.\d+/);
        if (capture !== undefined) {
          expect(source?.allriceTree).toMatch(/^[a-f0-9]{40}$/);
          expect(source?.uncommitted).toEqual([]);
        }
        if (
          capture !== undefined ||
          source?.distributionGeneration !== undefined
        )
          expect(
            source?.distributionGeneration?.startsWith(
              `dsh-${source.distributionVersion}-`,
            ),
          ).toBe(true);
      }
    }
  });

  describe.each(corpora.map((corpus) => [corpus.name, corpus] as const))(
    '%s under the installed runtime',
    (_name, corpus) => {
      it('refuses a one-byte edit before installing the changed journal', async () => {
        const root = await mkdtemp(join(tmpdir(), 'allrice-corpus-integrity-'));
        try {
          const scenario = corpus.scenario('ordinary-tool');
          const file = scenario.files.find((item) =>
            item.path.endsWith('/session.v4.jsonl'),
          )!;
          const bytes = await readFile(join(corpus.dir, file.path));
          bytes[0] = bytes[0]! ^ 1;
          const copy = join(root, 'corpus', file.path);
          await mkdir(dirname(copy), { recursive: true });
          await writeFile(copy, bytes);
          await expect(
            installSessions(
              join(root, 'corpus'),
              { ...scenario, files: [file] },
              join(root, 'target'),
            ),
          ).rejects.toThrow(`Corpus file changed: ${file.path}`);
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      });

      it('continues after a recorded tool turn without dispatching the tool again', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'ordinary-tool',
          'Replay after tool.',
          task.meta,
        );
        try {
          await run.settle(
            run.client.prompt(run.scenario.sessionId, 'Continue.'),
          );
          const { log } = await run.reopen();
          assertRecordedToolPairs(run, log, [1]);
          expect(run.dispatched).toEqual([]);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);

      it('reopens employee history and its title and completes the next turn', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'employee-conversation',
          'Continued AR-309.',
          task.meta,
        );
        try {
          const { sent } = await run.settle(
            run.client.prompt(run.scenario.sessionId, 'Next decision?'),
          );
          for (const message of run.scenario.history!)
            expect(sent).toContain(message);
          expect(sent).toContain('Next decision?');
          const { log } = await run.reopen();
          expect(log.startsWith(run.original)).toBe(true);
          expect(
            foldSessionTitle(
              events(log).filter((event) => event.type === 'session/title'),
            )?.title,
          ).toBe(run.scenario.title);
          expect(run.dispatched).toEqual([]);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);

      it('replays ordered tool pairs across turns without re-executing any call', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'multi-turn-tool',
          'Both results retained.',
          task.meta,
        );
        try {
          await run.settle(
            run.client.prompt(run.scenario.sessionId, 'Review both results.'),
          );
          const { log } = await run.reopen();
          assertRecordedToolPairs(run, log, [2, 3]);
          expect(run.dispatched).toEqual([]);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);

      it('continues from a compacted summary and preserves the original sequence', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'compacted-conversation',
          'Follow-up after compaction.',
          task.meta,
        );
        try {
          const { sent } = await run.settle(
            run.client.prompt(run.scenario.sessionId, 'What is the deadline?'),
          );
          const { log } = await run.reopen();
          const recorded = events(log);
          const summaries = recorded.filter(
            (event) => event.type === 'compaction/summary',
          );
          expect(log.startsWith(run.original)).toBe(true);
          expect(summaries).toHaveLength(1);
          expect(JSON.stringify(summaries[0]!.data.summary)).toContain(
            run.scenario.summary,
          );
          expect(summaries[0]!.data.shadowedSeqs.length).toBeGreaterThan(2);
          for (const seq of summaries[0]!.data.shadowedSeqs)
            expect(
              recorded.some(
                (event) => event.seq === seq && event.seq < summaries[0]!.seq,
              ),
            ).toBe(true);
          for (const message of run.scenario.history!) {
            expect(log).toContain(message);
            expect(sent).not.toContain(message);
          }
          expect(sent).toContain(run.scenario.summary);
          expect(sent).toContain('What is the deadline?');
          expect(run.dispatched).toEqual([]);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);

      it.for(['parked-question', 'answered-question'])(
        'answers %s with the recorded proof once, then continues it',
        { timeout: 30_000 },
        async (id, { task }) => {
          const run = await replay(corpus, id, 'Replay continued.', task.meta);
          try {
            const answer = run.scenario.answer!;
            const historical = events(run.original);
            expect(
              pendingNativeWait({
                session: { snapshotEvents: () => historical },
              }),
            ).toMatchObject({
              sessionId: answer.sessionId,
              turnId: answer.turnId,
              questionId: answer.questionId,
              questions: [
                { id: 'choice', question: 'Continue the journal task?' },
              ],
            });
            await expect(
              run.client.answerWait({
                ...answer,
                turnId: `${answer.sessionId}:turn:99`,
              }),
            ).rejects.toThrow('NATIVE_WAIT_CHANGED');
            const foreignSessionId = `${answer.sessionId}-foreign`;
            const foreign = run.client.answerWait({
              ...answer,
              sessionId: foreignSessionId,
              turnId: `${foreignSessionId}:turn:1`,
            });
            const rejected = await foreign.then(
              () => null,
              (error: unknown) => error,
            );
            expect(rejected).toBeInstanceOf(Error);
            expect(String(rejected)).toMatch(
              /HOST_SINGLE_ROOT_REQUIRED|NATIVE_WAIT_CHANGED/,
            );
            const recorded = corpus.scenario('answered-question').proof;
            // A parked wait is answered now: its sequence depends on what
            // this build appends on open, the rest of the proof does not.
            const { proof } = await run.client.answerWait(answer);
            expect(proof).toEqual(
              id === 'parked-question'
                ? { ...recorded, sequence: expect.any(Number) }
                : recorded,
            );
            // A repeated answer is idempotent and dispatches no model.
            expect((await run.client.answerWait(answer)).proof).toEqual(proof);
            const conflict = answer.text.replace(
              '"selected":["Continue"]',
              '"selected":[]',
            );
            expect(conflict).not.toBe(answer.text);
            await expect(
              run.client.answerWait({ ...answer, text: conflict }),
            ).rejects.toThrow('INPUT_ID_CONFLICT');
            expect(run.fixture.requests).toHaveLength(0);
            const { last } = await run.settle(run.client.continueWait(answer));
            const { answers } = JSON.parse(
              answer.text.replace(/^allrice:user-question:v\d+:/, ''),
            );
            expect(last).toContain(JSON.stringify(answers));
            const next = await run.reopen();
            const protocol = questionEvents(next.log);
            expect(protocol.map(({ type }) => type)).toEqual([
              'allrice/wait/checkpoint',
              'allrice/input/request',
              'allrice/input/answered',
              'allrice/wait/continued',
            ]);
            for (const event of protocol.slice(1))
              expect(event.data).toMatchObject({ inputId: answer.inputId });
            expect(
              pendingNativeWait({
                session: { snapshotEvents: () => events(next.log) },
              }),
            ).toBeNull();
            await assertRepeatedContinuationRejected(run, next);
          } finally {
            await run.fixture.close();
          }
        },
      );

      it('starts a new turn after a continued question and never continues it twice', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'continued-question',
          'Next.',
          task.meta,
        );
        try {
          await expect(
            run.client.continueWait(run.scenario.answer!),
          ).rejects.toThrow('NATIVE_WAIT_CHANGED');
          const { sent } = await run.settle(
            run.client.prompt(run.scenario.sessionId, 'Next?'),
          );
          expect(sent).toContain(run.scenario.reply);
          const next = await run.reopen();
          expect(
            questionEvents(next.log).filter(
              ({ type }) => type === 'allrice/wait/continued',
            ),
          ).toHaveLength(1);
          await assertRepeatedContinuationRejected(run, next);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);

      it('keeps bootstrap coverage and the session reference without injecting it again', async ({
        task,
      }) => {
        const run = await replay(
          corpus,
          'bootstrap-reference',
          'Again.',
          task.meta,
        );
        try {
          const { coverage, sessionId } = run.scenario;
          expect(
            (await run.client.bootstrapCoverage(sessionId, coverage!)).covered,
          ).toEqual(coverage!.candidates);
          await run.settle(run.client.prompt(sessionId, 'Continue.'));
          expect(
            run.fixture.requests[0]!.messages.filter((m) =>
              JSON.stringify(m.content).includes('Referenced sessions'),
            ),
          ).toHaveLength(1);
          const next = await run.reopen();
          expect(
            (await next.client.bootstrapCoverage(sessionId, coverage!)).covered,
          ).toEqual(coverage!.candidates);
          const references = next.log
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter(
              (event) =>
                event.type === 'user/message' &&
                event.data.source.kind === 'session-reference',
            );
          expect(references).toHaveLength(1);
          expect(run.dispatched).toEqual([]);
        } finally {
          await run.fixture.close();
        }
      }, 30_000);
    },
  );
});
