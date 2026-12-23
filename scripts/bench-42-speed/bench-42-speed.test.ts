import { describe, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import {
  batches,
  BenchError,
  loopbackOrigin,
  optionsFrom,
  promptFor,
  schedule,
  scheduleDelay,
} from './contracts.ts';
import {
  accountForProviderRequests,
  bootstrap,
  finishedWithin,
  overlappingSubmissions,
  pairedCsv,
  pairSamples,
  report,
  summary,
} from './bench-42-report.ts';
import type { PgWindow, Sample } from './bench-42-report.ts';
import {
  connectionSummary,
  requestShape,
} from './bench-42-provider-fixture.ts';
import { connectionWindow, dispatchClaim } from './postgres.ts';
import { joinRestart, restartJournal } from './owner.ts';
import { runtimeIdentity } from './runtime-identity.ts';
import {
  accountPreparationWaitMs,
  heartbeatOverdue,
  shutdownProbeSummary,
  watchdogDatabase,
} from './fixtures/m1-owner.mjs';
import {
  concurrentScheduleReads,
  firstScheduleList,
  scheduleProviderInput,
  scheduleReceipt,
  verifyScheduleList,
} from './schedule.ts';
import {
  completeModelSyncTrace,
  guestEvents,
  guestFrameBounds,
  managedLegEvidence,
  verifyManagedLegs,
  pgLockEvents,
  postgresAttribution,
  publicationBreakdown,
  readTraceEvents,
  referenceClockBounds,
  segmentedTraces,
  traceSummary,
} from './trace-report.ts';
import type { WireEvent } from './trace-report.ts';
import {
  a4WriterSource,
  accountModelRetrySource,
  configureFixtureWebPublication,
  firstWriteFailures,
  firstWriteSource,
  guestFollowFrameSource,
  guestReferenceSource,
  guestInputOriginSource,
  guestScheduleMutationSource,
  guestSource,
  guestTracePath,
  guestTurnControlSource,
  guestTurnStateSource,
  logicalReadScopes,
  workerTraceHooks,
} from './trace-probe.mjs';
import { webPublicationSource } from './web-publication-trace.mjs';
import { installGuestPhases } from './guest-phase-probe.mjs';
import { observeNativeFollowEvent } from './browser.ts';

const args = [
  '--person-vm-template',
  '/tmp/private.json',
  '--pg-bin',
  '/tmp/pg/bin',
  '--out',
  '/tmp/new-result',
];

it('requires the complete Guest trace of the exact acknowledged model command', () => {
  const identity = { requestKey: 'a'.repeat(24), sessionKey: 'b'.repeat(24) };
  const claimKey = 'c'.repeat(24);
  const marks = (steps: string[]) =>
    guestEvents(
      steps
        .map((phase, i) =>
          JSON.stringify({
            stage: 'guest.model_sync',
            ...identity,
            scopeKey: claimKey,
            phase,
            remainingMs: 500 - i,
            atGuestMonoMs: i,
            ...(phase === 'sealed' && { count: steps.length - 1 }),
          }),
        )
        .join('\n') + '\n',
    );
  const worker = ['start', 'sent', 'settled'].map((phase, i) => ({
    stage: 'worker.model_sync',
    ...identity,
    claimKey,
    phase,
    atMonoMs: i,
    workerPid: 3,
    ...(phase !== 'settled' && { remainingMs: 500 - i }),
    ...(phase === 'settled' && { joined: true, ok: true, outcome: 'written' }),
  }));
  const written = marks([
    'entered',
    'select.start',
    'select.end',
    'flush.start',
    'flush.end',
    'written',
    'sealed',
  ]);
  const claimedRoute = guestEvents(
    JSON.stringify({
      stage: 'guest.turn_state',
      phase: 'claim',
      ...identity,
      scopeKey: claimKey,
      modelRoute: true,
      matched: true,
      atGuestMonoMs: 10,
    }) + '\n',
  );
  expect(completeModelSyncTrace(worker, [...written, ...claimedRoute])).toBe(
    true,
  );
  expect(completeModelSyncTrace([], claimedRoute)).toBe(false);
  expect(
    completeModelSyncTrace(
      [{ ...worker[0]!, remainingMs: undefined }, ...worker.slice(1)],
      written,
    ),
  ).toBe(false);
  expect(
    completeModelSyncTrace(
      worker,
      written.filter((_, i) => i !== 4),
    ),
  ).toBe(false);
  expect(completeModelSyncTrace(worker, written.slice(0, -1))).toBe(false);
  expect(
    completeModelSyncTrace(
      worker,
      marks([
        'entered',
        'select.start',
        'select.end',
        'flush.start',
        'flush.error',
        'error',
        'sealed',
      ]),
    ),
  ).toBe(false);
  expect(
    completeModelSyncTrace(
      [...worker.slice(0, 2), { ...worker[2], joined: false }],
      written,
    ),
  ).toBe(false);
  expect(
    completeModelSyncTrace(
      [...worker.slice(0, 2), { ...worker[2], outcome: 'unchanged' }],
      marks(['entered', 'unchanged', 'sealed']),
    ),
  ).toBe(true);
  const recovered = (outcome: string) => [
    ...worker.slice(0, 2),
    { ...worker[2]!, outcome, ok: false, recovered: true },
  ];
  expect(completeModelSyncTrace(recovered('deferred'), [])).toBe(false);
  expect(
    completeModelSyncTrace(
      recovered('deferred'),
      marks(['entered', 'select.start', 'deferred', 'sealed']),
    ),
  ).toBe(true);
  expect(completeModelSyncTrace(recovered('not-started'), [])).toBe(true);
  expect(
    completeModelSyncTrace(
      recovered('not-started'),
      marks(['entered', 'error', 'sealed']),
    ),
  ).toBe(true);
  expect(
    completeModelSyncTrace(
      recovered('not-started'),
      marks(['entered', 'select.start', 'error', 'sealed']),
    ),
  ).toBe(false);
});

it('counts a native tool event once across a reconnect snapshot', () => {
  const follow = new Map();
  const call = {
    seq: 18,
    type: 'tool/call',
    data: { turn: 1, name: 'schedule_create', callId: 'call-1' },
  };
  expect(observeNativeFollowEvent(follow, call)).toBe('new');
  expect(observeNativeFollowEvent(follow, structuredClone(call))).toBe(
    'replay',
  );
  expect(
    observeNativeFollowEvent(follow, {
      ...call,
      data: { ...call.data, callId: 'call-2' },
    }),
  ).toBe('conflict');
  expect(observeNativeFollowEvent(follow, { ...call, seq: 19 })).toBe('new');
});

it('starts paint timing for one trusted send from the replacement composer', () => {
  class Button {
    readonly tagName = 'BUTTON';
    getAttribute() {
      return '发送消息';
    }
  }
  const original = new Button();
  const replacement = new Button();
  const sibling = new Button();
  let current = original;
  let time = 10;
  const listeners = new Map<string, (event: object) => void>();
  const window = {} as {
    __bench42Paint: {
      arm: (
        button: Button,
        settings: { session: string; expected: string },
      ) => void;
      read: () => { actionEpochMs: number } | undefined;
    };
  };
  function click(button: Button, isTrusted: boolean) {
    listeners.get('click')?.({ isTrusted, composedPath: () => [button] });
  }
  const root = {
    contains: (node: object) => node === current,
    querySelectorAll: () => [],
  };
  const frame = vi.fn();
  runInNewContext(
    readFileSync(new URL('./paint-probe.js', import.meta.url), 'utf8'),
    {
      window,
      document: {
        querySelector: () => root,
        visibilityState: 'visible',
        addEventListener: (name: string, listener: (event: object) => void) =>
          listeners.set(name, listener),
      },
      CSS: { escape: (value: string) => value },
      HTMLElement: Button,
      performance: { timeOrigin: 1000, now: () => time },
      requestAnimationFrame: frame,
    },
  );
  window.__bench42Paint.arm(original, {
    session: 'session',
    expected: 'answer',
  });
  current = replacement;
  click(sibling, true);
  click(replacement, false);
  expect(window.__bench42Paint.read()).toBeUndefined();
  click(replacement, true);
  time += 10;
  click(replacement, true);
  expect(window.__bench42Paint.read()?.actionEpochMs).toBe(1010);
  expect(frame).toHaveBeenCalledOnce();
});

it('nails each planned step to one native occurrence, recipient, and first write', () => {
  const identity = { requestKey: '1'.repeat(24), sessionKey: '2'.repeat(24) };
  const scopeKey = '3'.repeat(24);
  const turnKey = '4'.repeat(24);
  const sample = { ...run('allrice', 1, 10), ...identity };
  const stage = {
    ...identity,
    workerPid: 1,
    atMonoMs: 1,
    stage: 'worker.turn_preparation',
    claimKey: scopeKey,
    kind: 'v2',
    ok: true,
  };
  const step = (index: number) => {
    const referenceKey = String(10 + index).repeat(12);
    const nativeCallKey = String(20 + index).repeat(12);
    const referenceAttemptKey = String(30 + index).repeat(12);
    const referenceRequestKey = String(40 + index).repeat(12);
    const nativeAttemptKey = String(50 + index).repeat(12);
    const handleKey = String(60 + index).repeat(12);
    const worker = {
      ...identity,
      referenceKey,
      nativeCallKey,
      nativeAttemptKey,
      handleKey,
      referenceAttemptKey,
      workerPid: 1,
      atMonoMs: 10 + index,
    };
    const adoption = {
      ...identity,
      referenceKey,
      scopeKey,
      turnKey,
      step: index,
      turn: 1,
      sequence: 2,
      atGuestMonoMs: 10 + index,
      stage: 'guest.managed_adoption' as const,
    };
    return {
      adoption,
      guest: [
        adoption,
        {
          stage: 'guest.stream_fetch' as const,
          referenceKey,
          atGuestMonoMs: 12 + index,
        },
      ],
      events: [
        { ...worker, stage: 'worker.reference_selected', referenceRequestKey },
        { ...worker, stage: 'worker.native_call_bound' },
        {
          ...worker,
          stage: 'worker.reference_issued',
          modelProtocol: 'managed' as const,
        },
        { ...worker, stage: 'worker.stream_fetch' },
        { ...worker, stage: 'worker.managed_arrived' },
        ...['consume', 'redeem', 'reserve'].map((phase) => ({
          ...worker,
          stage: 'worker.managed_checkpoint',
          phase,
        })),
      ],
      write: {
        engine: 'allrice' as const,
        stage: 'provider.first_body_write',
        nativeCallKey,
        workerPid: worker.workerPid,
        trace: sample.trace,
        wire: String(index),
        atMonoMs: 14 + index,
      },
    };
  };
  const first = step(1);
  const second = step(2);
  const guest = [...first.guest, ...second.guest];
  const events = [stage, ...first.events, ...second.events];
  const writes = [first.write, second.write];
  const verify = (
    guestEvents = guest,
    workerEvents = events,
    provider = writes,
  ) =>
    verifyManagedLegs(
      [sample.trace],
      2,
      [sample],
      managedLegEvidence(guestEvents, workerEvents, provider),
      guestEvents,
      workerEvents,
      provider,
    );
  expect(verify()).toMatchObject({ expected: 2, verified: 2, ok: true });
  expect(
    verify(guest, events, [
      { ...first.write, nativeCallKey: second.write.nativeCallKey },
      { ...second.write, nativeCallKey: first.write.nativeCallKey },
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      stage,
      ...first.events,
      ...second.events.map((event) =>
        event.stage === 'worker.managed_checkpoint' &&
        'phase' in event &&
        event.phase === 'reserve'
          ? { ...event, atMonoMs: second.write.atMonoMs + 1 }
          : event,
      ),
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, events, [
      first.write,
      { ...second.write, workerPid: second.write.workerPid + 1 },
    ]).ok,
  ).toBe(false);
  expect(verify(first.guest, [stage, ...first.events], [first.write]).ok).toBe(
    false,
  );
  expect(
    verify([
      ...first.guest,
      { ...second.adoption, turnKey: 'f'.repeat(24) },
      second.guest[1]!,
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      stage,
      ...first.events,
      ...second.events.map((row) => ({
        ...row,
        nativeAttemptKey: first.events[0]!.nativeAttemptKey,
      })),
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      stage,
      ...first.events,
      ...second.events.map((row) => ({
        ...row,
        handleKey: first.events[0]!.handleKey,
      })),
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      ...events,
      {
        stage: 'worker.managed_arrived',
        workerPid: 1,
        atMonoMs: 20,
        referenceAttemptKey: 'e'.repeat(24),
      },
    ]),
  ).toMatchObject({ orphaned: true, ok: false });
  expect(
    verify(
      guest,
      events.filter((row) => !('phase' in row) || row.phase !== 'reserve'),
    ).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      stage,
      ...first.events,
      ...second.events.map((row) => ({
        ...row,
        referenceAttemptKey: first.events[0]!.referenceAttemptKey,
      })),
    ]).ok,
  ).toBe(false);
  expect(
    verify(guest, [
      ...events,
      { ...second.events[2]!, referenceKey: 'e'.repeat(24) },
    ]),
  ).toMatchObject({ orphaned: true, ok: false });
  expect(
    verify(guest, events, [...writes, { ...first.write, trace: 'orphan' }]),
  ).toMatchObject({ orphaned: true, ok: false });
});

it('provisions a shared publication key only for the isolated benchmark services', () => {
  const runId = randomUUID().replaceAll('-', '');
  const fixture: NodeJS.ProcessEnv = {
    ALLRICE_BENCH_WIRE: '/private/tmp/ar42.Fixture/allrice-wire.json',
    ALLRICE_PLATFORM_ADMIN_EMAILS:
      'qa-bench-maintenance-' + runId + '@example.invalid',
    ALLRICE_PORTAL_SESSION_SECRET: '14'.repeat(32),
  };
  const worker = { ...fixture };
  const web = { ...fixture };
  configureFixtureWebPublication(worker);
  configureFixtureWebPublication(web);
  const key = worker.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET;
  expect(key).toMatch(/^[a-f0-9]{64}$/u);
  expect(key).toBe(web.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET);
  expect(key).not.toBe(fixture.ALLRICE_PORTAL_SESSION_SECRET);
  const outsideFixture: NodeJS.ProcessEnv[] = [
    { ...fixture, ALLRICE_BENCH_WIRE: undefined },
    { ...fixture, ALLRICE_PLATFORM_ADMIN_EMAILS: 'operator@example.invalid' },
  ];
  for (const env of outsideFixture) {
    configureFixtureWebPublication(env);
    expect(env.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET).toBeUndefined();
  }
  const optedOut = { ...fixture, ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET: '' };
  configureFixtureWebPublication(optedOut);
  expect(optedOut.ALLRICE_D_ENTRY_WEB_PUBLICATION_SECRET).toBe('');
});

it('uses the exact browser stream to time terminals received in a follow snapshot', () => {
  const sessionKey = 'a'.repeat(24);
  const requestKey = 'b'.repeat(24);
  const frameKey = 'c'.repeat(24);
  const firstClaim = 'd'.repeat(24);
  const otherClaim = 'e'.repeat(24);
  const streamKey = 'f'.repeat(24);
  const sample: Sample = {
    ...run('allrice', 1, 10),
    sessionKey,
    requestKey,
    browser: {
      actionEpochMs: 1_000,
      nativeTurnBound: true,
      nativeTerminalCursor: 18,
      nativeTerminalMonoMs: 35,
      nativeTerminalStreamKey: streamKey,
      foreground: true,
    },
  };
  const guest = guestEvents(
    [
      {
        stage: 'guest.phase',
        kind: 'event-append',
        phase: 'end',
        phaseKey: '1'.repeat(24),
        sessionKey,
        cursor: 18,
        atGuestMonoMs: 9,
      },
      {
        stage: 'guest.follow_frame',
        frameKey,
        sessionKey,
        terminal: true,
        snapshot: true,
        terminalCursors: [18],
        atGuestMonoMs: 12,
      },
    ]
      .map((record) => JSON.stringify(record))
      .join('\n') + '\n',
  );
  const claims = [
    { claimKey: firstClaim, streamKey, atMonoMs: 26 },
    { claimKey: otherClaim, streamKey: '2'.repeat(24), atMonoMs: 25 },
  ];
  const worker = claims.flatMap((claim) => {
    const publication =
      claim.claimKey === firstClaim
        ? ([['relay-handoff', -2]] as const)
        : ([
            ['pg-start', -5],
            ['pg-handoff', -2],
            ['pg-end', -1],
          ] as const);
    return (
      [
        ['claimed', -6],
        ['root-follow-eligible', -5],
        ...publication,
        ['socket-complete', -1],
        ['joined', 0],
      ] as const
    ).map(([phase, offset]) => ({
      claimKey: claim.claimKey,
      stage: 'worker.follow_frame',
      phase,
      atMonoMs: claim.atMonoMs + offset,
      ...(phase === 'claimed' && { frameKey, streamKey: claim.streamKey }),
      workerPid: 1,
    }));
  });
  const web = claims.flatMap(({ claimKey, atMonoMs }) =>
    (
      [
        ['pg-handoff', 0],
        ['pg-start', -1],
        ['pg-end', 1],
        ['socket-complete', 2],
      ] as const
    ).map(([phase, offset]) => ({
      stage: 'web.follow_frame' as const,
      phase,
      claimKey,
      atMonoMs: atMonoMs + offset,
      webPid: 2,
    })),
  );
  const deliveries = publicationBreakdown([sample], guest, worker, web);
  expect(deliveries).toMatchObject([
    {
      frameKey,
      requestKey,
      cursor: 18,
      appendToOfferMs: 3,
      workerRootFollow: true,
      workerPublication: 'web-relay',
      workerPgMs: undefined,
      workerPgReleaseMs: undefined,
      workerSocketMs: 1,
      workerSendJoinMs: 2,
      workerToWebMs: 1,
      webPgMs: 1,
      webPgReleaseMs: 1,
      webSocketMs: 2,
      webToNativeTerminalMs: 9,
    },
    {
      frameKey,
      workerRootFollow: true,
      workerPublication: 'worker-pg',
      workerPgMs: 3,
      workerPgReleaseMs: 1,
      requestKey: undefined,
      webToNativeTerminalMs: undefined,
    },
  ]);
  const withoutWorkerHandoff = worker.filter(
    (mark) => mark.phase === 'claimed',
  );
  expect(
    publicationBreakdown([sample], guest, withoutWorkerHandoff, web),
  ).toMatchObject([
    { requestKey: undefined, webToNativeTerminalMs: undefined },
    { requestKey: undefined, webToNativeTerminalMs: undefined },
  ]);
  expect(
    publicationBreakdown([sample], guest, worker, [...web, web[0]!])[0],
  ).toMatchObject({
    requestKey: undefined,
    webToNativeTerminalMs: undefined,
  });
  expect(
    publicationBreakdown([sample], guest, [...worker, worker[0]!], web),
  ).toMatchObject([{ claimKey: otherClaim, requestKey: undefined }]);
});

it('observes Guest prompt assembly before the preStep waterfall on both legs', async () => {
  const marks: unknown[] = [];
  const listeners = new Map<string, (...payload: unknown[]) => unknown>();
  const notify = (event: string, ...payload: unknown[]) =>
    listeners.get(event)?.(...payload);
  let sequence = 0;
  const session = {
    id: 'session',
    append(type: string, data: { turn: number; step?: number }) {
      notify('session/event', session, { type, data });
      return { seq: ++sequence };
    },
  };
  const scope = {
    on(name: string, handler: (...payload: unknown[]) => unknown) {
      listeners.set(name, handler);
    },
    llm: { prepareCall: async () => undefined },
    systemPrompt: {
      assemble: async ({
        agent,
      }: {
        agent: { session: typeof session };
        signal: AbortSignal;
      }) => agent.session.id,
      refreshContext: () => undefined,
    },
  };
  installGuestPhases(
    scope,
    (value: unknown) => value,
    () => undefined,
    (value: string) =>
      createHash('sha256').update(value).digest('hex').slice(0, 24),
    (mark: unknown) => marks.push(mark),
  );
  const signal = new AbortController().signal;
  const agent = { session };
  notify('agent/created', { agent });
  session.append('turn/start', { turn: 1 });
  await scope.systemPrompt.assemble({ agent, signal });
  session.append('step/end', { turn: 1, step: 1 });
  await scope.systemPrompt.assemble({ agent, signal });
  session.append('turn/end', { turn: 1 });
  await scope.systemPrompt.assemble({ agent, signal });
  const phases = guestEvents(
    marks.map((mark) => JSON.stringify(mark) + '\n').join(''),
  );
  expect(
    phases.filter(
      (mark) =>
        mark.stage === 'guest.phase' &&
        mark.phase === 'start' &&
        mark.kind === 'preStep-assembly',
    ),
  ).toMatchObject([
    { turn: 1, step: 1 },
    { turn: 1, step: 2 },
  ]);
});

describe('B0 anchors against the built workspace', () => {
  const checkout = new URL('../../', import.meta.url);
  const common = [
    'apps/worker/dist/index.js',
    'apps/worker/dist/person-vm/native-model-turn/execution.js',
    'apps/worker/dist/person-vm/native-model-turn/managed-stream.js',
    'apps/worker/dist/person-vm/model-authorization/account-model.js',
    'apps/worker/dist/person-vm/model-authorization/account-model-history.js',
    'apps/worker/dist/person-vm/model-authorization/account-model-subagent.js',
    'apps/worker/dist/person-vm/model-authorization/account-model-first-write.js',
    'apps/worker/dist/person-vm/model-authorization/codex-subscription.js',
    'apps/worker/dist/person-vm/production-scheduled-model.js',
    'apps/worker/dist/person-vm/production-host.js',
    'apps/worker/dist/native-web/launch.js',
    'apps/worker/dist/native-web/account-host/lifecycle.js',
    'apps/worker/dist/native-web/account-host/tasks.js',
    'apps/worker/dist/native-web/account-host/document.js',
    'apps/worker/dist/native-web/account-host/reverse-envelope.js',
    'apps/worker/dist/native-web/production-account-carrier.js',
    'apps/worker/dist/native-web/account-carrier/session-reads.js',
    'apps/worker/dist/native-web/owner.js',
    'apps/worker/dist/native-web/account-runtime.js',
    'apps/worker/dist/person-vm/host-lifecycle/account-upgrade-read.js',
    'apps/worker/dist/native-web/account-host/native.js',
    'apps/worker/dist/d-entry/account-workbench-http.js',
    'apps/worker/dist/d-entry/account-workbench-owner.js',
    'apps/worker/dist/d-entry/follow-authority.js',
    'apps/worker/dist/native-web/account-task-runtime.js',
    'apps/worker/dist/native-web/employee-task-queue.js',
    'apps/worker/dist/native-web/account-host-supervisor.js',
    'packages/person-vm/dist/person-vm.js',
    'packages/model-gateway/dist/turn/execute.js',
    'packages/model-gateway/dist/turn/wire.js',
    'packages/model-gateway/dist/transport.js',
    'packages/model-gateway/dist/owned-transport.js',
    'packages/egress-gateway/dist/gateway.js',
    'packages/person-vm/dist/postgres-short-read.js',
  ];
  const heavyOnly = [
    'packages/database/dist/core/notification-client.js',
    'packages/database/node_modules/postgres/src/index.js',
    'packages/database/node_modules/postgres/src/connection.js',
  ];
  const checkModule = (source: string) =>
    execFileSync(process.execPath, ['--input-type=module', '--check'], {
      input: source,
    });

  it('checks the schedule deadline after the persistence probe observes the call', async () => {
    const file = new URL(
      'apps/worker/dist/native-web/account-capabilities/schedule-policy.js',
      checkout,
    );
    const source = guestScheduleMutationSource(
      readFileSync(file, 'utf8'),
      'a'.repeat(32),
    );
    const start = source.indexOf(
      'export async function runAccountScheduleMutation(input)',
    );
    const end = source.indexOf(
      '\nexport function createAccountScheduleMutationQueue',
      start,
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    let now = 0;
    const note = vi.fn((phase: string) => {
      if (phase === 'persist.check' || phase === 'persist.guard') now = 11;
    });
    const persist = vi.fn();
    const discard = vi.fn(async () => {});
    const runMutation = runInNewContext(
      '(' + source.slice(start + 'export '.length, end) + ')',
      {
        AbortSignal,
        performance: { now: () => now },
        randomUUID,
        unavailable: 'deadline-expired',
        bench42ScheduleNote: note,
      },
    ) as (input: unknown) => Promise<unknown>;
    await expect(
      runMutation({
        name: 'schedule_create',
        nativeSessionId: 'fixture',
        writes: { registerSchedule: async () => 10, discard },
        signal: new AbortController().signal,
        assertOccurrence() {},
        async execute(signal: AbortSignal) {
          signal.throwIfAborted();
          persist();
        },
      }),
    ).rejects.toThrow('deadline-expired');
    const phases = note.mock.calls.map(([phase]) => phase);
    expect(phases).toContain('persist.check');
    const raw = phases
      .map(
        (phase) =>
          JSON.stringify({
            stage: 'guest.schedule_write',
            phase,
            sessionKey: 'a'.repeat(24),
            operationKey: 'b'.repeat(24),
            atGuestMonoMs: 0,
          }) + '\n',
      )
      .join('');
    expect(guestEvents(raw)).toHaveLength(phases.length);
    expect(persist).not.toHaveBeenCalled();
    expect(discard).toHaveBeenCalledOnce();
  });

  it('loads every provider-wire anchor alongside the Worker trace hooks', async () => {
    const workspace = realpathSync(checkout);
    const { adapterModule } = await runtimeIdentity(
      workspace,
      'apps/worker',
      'anchor-test',
    );
    const ackModule = join(
      workspace,
      'apps/worker/dist/native-web/account-host/tasks.js',
    );
    const launchModule = join(
      workspace,
      'apps/worker/dist/native-web/launch.js',
    );
    const root = mkdtempSync(join(tmpdir(), 'b42-provider-wire-'));
    try {
      const config = join(root, 'wire.json');
      writeFileSync(
        config,
        JSON.stringify({
          engine: 'allrice',
          origin: 'https://127.0.0.1:1',
          serviceOrigins: [],
          token: 'a'.repeat(64),
          log: join(root, 'wire.jsonl'),
          adapterModule,
          ackModule,
        }),
      );
      const output = execFileSync(
        process.execPath,
        [
          '--import',
          new URL('./provider-wire.mjs', import.meta.url).href,
          '--input-type=module',
          '-e',
          String.raw`
import { registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
const [checkout, ...paths] = process.argv.slice(1);
const { workerTraceHooks } = await import(pathToFileURL(checkout + '/scripts/bench-42-speed/trace-probe.mjs'));
registerHooks(workerTraceHooks(checkout, 'heavy'));
const files = paths.map((path) => pathToFileURL(path).href);
const sources = new Map();
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!files.includes(url)) return result;
    sources.set(url, Buffer.from(result.source).toString('utf8'));
    // Inspect the real preload output without initializing the services.
    return { ...result, source: '' };
  },
});
for (const file of files) await import(file);
process.stdout.write(JSON.stringify(files.map((file) => sources.get(file))));
`,
          workspace,
          adapterModule,
          ackModule,
          launchModule,
        ],
        {
          encoding: 'utf8',
          timeout: 10_000,
          env: { ...process.env, ALLRICE_BENCH_WIRE: config },
        },
      );
      const modules = JSON.parse(output) as [string, string, string];
      const [adapter, inbox, launch] = modules;
      const scope =
        "globalThis[Symbol.for('allrice.bench-42.user-message-provenance')]";
      expect(adapter).toContain(
        scope + '(options.messages, () => snapshot.models.streamSimple(',
      );
      expect(adapter).toContain(
        'await ' + scope + '(options.messages, () => watchdog.next(iterator))',
      );
      const ack = inbox.split(
        "globalThis[Symbol.for('allrice.bench-42.inbox-ack')](task.requestId);",
      );
      expect(ack).toHaveLength(2);
      const afterAck = ack[1]?.trimStart().split('\n', 2);
      expect(afterAck?.map((line) => line.trim())).toEqual([
        'markInboxAccepted();',
        '})();',
      ]);
      expect(inbox).toContain('.a4InboxOffer("invoke"');
      expect(launch).toContain("{ id: 'session-title-llm', disabled: true },");
      expect(launch).toContain('.guestAccountFile)');
      for (const source of modules) checkModule(source);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe.each(['light', 'heavy'])('%s', (probe) => {
    it.each([...common, ...heavyOnly])('%s', (path) => {
      const file = realpathSync(new URL(path, checkout));
      const source = readFileSync(file, 'utf8');
      const hooks = workerTraceHooks(fileURLToPath(checkout), probe);
      const loaded = hooks.load(pathToFileURL(file).href, {}, () => ({
        source,
      }));
      if (probe === 'light' && heavyOnly.includes(path)) {
        expect(loaded.source).toBe(source);
      } else {
        expect(loaded.source).not.toBe(source);
        checkModule(loaded.source);
      }
      if (path === 'packages/person-vm/dist/postgres-short-read.js') {
        expect(loaded.source).toContain('.pgShortAcquire(');
        expect(loaded.source).toContain(
          '.withinShortRead(() => run(active, operation, config, phase))',
        );
        expect(loaded.source.includes('.shortReadBegin(')).toBe(
          probe === 'heavy',
        );
      }
      if (path.endsWith('/managed-stream.js')) {
        expect(loaded.source).toContain('.streamAdmission(request, signal,');
        expect(loaded.source).toContain('.issueManaged(request, handle);');
        expect(loaded.source).toContain(
          '.managedCheckpoint(actual, "consume",',
        );
      }
      if (path.endsWith('/account-host/tasks.js')) {
        expect(loaded.source).toContain('.a4ModelSync("sent",');
        expect(loaded.source).toContain('.a4ModelSync("retire",');
        expect(loaded.source).toContain('.a4ModelSync("settled",');
      }
      if (path.endsWith('/native-model-turn/execution.js')) {
        expect(loaded.source).toContain(
          '.withinReference(request, () => run(signal, resolve))',
        );
        expect(loaded.source).toContain(
          '.managedCheckpoint(request, "reserve",',
        );
      }
    });

    it('stages the actual Guest adapters with reference and turn-read marks', async () => {
      const runId = 'a'.repeat(32);
      const launcher = new URL(
        'apps/worker/dist/native-web/launch.js',
        checkout,
      );
      const hooks = workerTraceHooks(fileURLToPath(checkout), probe);
      const staged = hooks.load(launcher.href, {}, () => ({
        source: readFileSync(launcher, 'utf8'),
      })).source;
      expect(staged).toContain('.guestAccountFile)');
      expect(staged).toContain('.guestOwnerFile)');
      const adapter = readFileSync(
        new URL('packages/model-gateway/dist/dsh-provider.js', checkout),
        'utf8',
      );
      const owner = readFileSync(
        new URL('apps/worker/dist/native-model-request.mjs', checkout),
        'utf8',
      );
      const control = readFileSync(
        new URL(
          'apps/worker/dist/native-web/account-guest-control.js',
          checkout,
        ),
        'utf8',
      );
      const stagedAdapter = guestSource(adapter, runId);
      expect(stagedAdapter).toContain(
        'const observe = bench42Guest(reference, managedSelection);',
      );
      checkModule(stagedAdapter);
      const stagedOwner = guestReferenceSource(owner, runId);
      expect(stagedOwner).toContain(
        "'llm',\n      'systemPrompt',\n      'connection',",
      );
      checkModule(stagedOwner);
      const origins = readFileSync(
        new URL('apps/worker/dist/native-input-origin.mjs', checkout),
        'utf8',
      );
      const stagedOrigins = guestInputOriginSource(origins);
      expect(stagedOrigins).toContain('bench42Turn(id)');
      checkModule(stagedOrigins);
      const observedControl = guestTurnControlSource(control, runId);
      checkModule(observedControl);
      expect(observedControl).toContain('observeSync("select.start");');
      expect(observedControl).toContain('bench42GuestSyncFlush(observeSync,');
      expect(observedControl).toContain('observeSync.finish(outcome);');
      const prep = observedControl.match(/^\s+readPrep:[^\n]+,$/m)?.[0];
      const dispatch = observedControl.match(/^\s+readDispatch:[^\n]+,$/m)?.[0];
      expect(prep).toBeDefined();
      expect(dispatch).toBeDefined();
      const turnReader = { readPrep: vi.fn(), readDispatch: vi.fn() };
      const reads = runInNewContext(`({${prep}\n${dispatch}})`, {
        config: { brandMedia: false },
        benchReadTurn: () => undefined,
        turnReader,
        bench42TurnRead: (
          _: string,
          _id: string,
          _turn: unknown,
          read: () => unknown,
        ) => read(),
      });
      const signal = new AbortController().signal;
      await reads.readPrep('root', signal, true, true);
      await reads.readDispatch('root', signal, true, true);
      expect(turnReader.readPrep).toHaveBeenCalledExactlyOnceWith(
        'root',
        signal,
        false,
        true,
        true,
      );
      expect(turnReader.readDispatch).toHaveBeenCalledExactlyOnceWith(
        'root',
        signal,
        true,
        true,
      );
      const worker = 'apps/worker/dist/native-web/';
      const emitted = (path: string) =>
        readFileSync(new URL(path, checkout), 'utf8');
      checkModule(
        guestTurnStateSource(
          emitted(worker + 'account-capabilities/turn-context.js'),
          runId,
        ),
      );
      checkModule(
        guestScheduleMutationSource(
          emitted(worker + 'account-capabilities/schedule-policy.js'),
          runId,
        ),
      );
      const guestHost = emitted('packages/d-entry-principal/lib/host.js');
      checkModule(guestFollowFrameSource(guestHost, runId));
      for (const wait of [
        'await Promise.all(previous);',
        'await Promise.race(readers);',
      ]) {
        for (const replacement of ['', wait + wait]) {
          expect(() =>
            guestFollowFrameSource(guestHost.replace(wait, replacement), runId),
          ).toThrow('BENCH_TRACE_ANCHOR_CHANGED guest-skill-fifo-wait');
        }
      }
      checkModule(
        webPublicationSource(emitted('apps/web/server/d-entry-native.mjs')),
      );
    });

    it('joins one loopback managed POST with the staged Guest and Worker probes', async () => {
      const root = mkdtempSync(join(tmpdir(), 'b42-managed-probe-'));
      const runId = randomUUID().replaceAll('-', '');
      const guestPath = guestTracePath(runId);
      try {
        const output = execFileSync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            String.raw`
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
const [checkout, root, runId, probe] = process.argv.slice(1);
const { installWorkerTrace, guestSource } = await import(new URL('scripts/bench-42-speed/trace-probe.mjs', checkout));
installWorkerTrace({ checkout: fileURLToPath(checkout), root, runId, probe });
const trace = globalThis[Symbol.for('allrice.bench-42.trace')];
const guestAdapter = new URL('packages/model-gateway/dist/dsh-provider.js', checkout);
registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    return url === guestAdapter.href
      ? { ...result, source: guestSource(Buffer.from(result.source).toString('utf8'), runId) }
      : result;
  },
});
const { GatewayLlmAdapter } = await import(guestAdapter);
const { createManagedStream, createModelStreamService } = await import(
  new URL('apps/worker/dist/person-vm/native-model-turn/managed-stream.js', checkout)
);
const signal = new AbortController().signal;
const registry = createManagedStream(signal);
const vm = { vmId: randomUUID(), personId: randomUUID(), organizationId: randomUUID(), instanceId: randomUUID(), leaseEpoch: 1 };
const call = {
  vm,
  context: { actor: { type: 'user', id: vm.personId }, organizationId: vm.organizationId, memberships: [], requestId: 'request' },
  execution: {},
  native: { callId: 'call', sessionId: 'session', attemptId: 'native-attempt' },
};
const carrier = registry.openCarrier({
  host: { ...vm, generation: randomUUID() }, jobId: 'job', adapterId: 'b'.repeat(64), carrier: randomUUID(),
}, signal);
assert.equal(carrier.confirm(carrier.proof), true);
const requestKey = trace.hashIdentity(call.context.requestId);
const wire = {
  engine: 'allrice', trace: '0'.repeat(32), wire: 'a'.repeat(32),
  nativeCallKey: trace.hashIdentity(call.native.callId),
};
const now = () => Number(process.hrtime.bigint()) / 1e6;
const receipt = {};
const service = createModelStreamService({
  model: {
    handle(request, response, binding) {
      return trace.stream(request, binding, response, async () => {
        trace.wire({ ...wire, stage: 'provider.fetch_started', atMonoMs: now() });
        assert.ok(JSON.parse(Buffer.concat(await Array.fromAsync(request)).toString()).messages);
        trace.wire({ ...wire, stage: 'provider.first_body_write', atMonoMs: now() });
        const frame = { type: 'text-delta', text: 'fixture' };
        receipt.firstResponseBodyMonoMs = receipt.firstDeltaMonoMs = now();
        response.writeHead(200, { connection: 'close' });
        trace.workerFrame(frame);
        response.write(JSON.stringify(frame) + '\n');
        receipt.eofMonoMs = now();
        trace.event('worker.terminal_join');
        response.end(JSON.stringify({ type: 'finish', reason: { kind: 'stop' } }) + '\n');
      });
    },
  },
  admission: { withGatewayPreparation: (_context, _permit, dispatch) => dispatch() },
  resolveLegacy: () => assert.fail('managed POST entered the reference fallback'),
  resolveManaged: (request, vm, active) => registry.resolve(request, vm, active, (selection) =>
    trace.withinReference(request, async () => {
      trace.select(selection.sessionId, selection.recipient);
      trace.bind(call.native, call.context.requestId);
      return { call, lifetime: signal, prepare: async () => {}, close() {} };
    })),
  redeemManaged: async () => {},
  checkRoute: () => true,
});
const posts = [];
const server = createServer(async (request, response) => {
  try {
    trace.referenceEnter(request);
    posts.push(request.method + ' ' + request.url);
    assert.equal(request.headers.authorization, 'Bearer fixture');
    const resolved = await service.resolve(request, call.vm, signal);
    try {
      await resolved.dispatch(response, signal);
    } finally {
      await resolved.close();
    }
  } catch (error) {
    console.error(error);
    response.destroy(error);
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const endpoint = 'http://127.0.0.1:' + server.address().port + '/v1/stream';
const adapter = new GatewayLlmAdapter(endpoint, 'fixture', {
  provider: 'openai', model: 'fixture', managedStream: true,
  async resolveCallReference(selection) {
    const managedSelection = Buffer.from(JSON.stringify({
      ...selection, adapterId: 'b'.repeat(64), offer: carrier.proof.offer,
      modelChoice: null,
      recipient: randomBytes(32).toString('base64url'),
      locator: { sessionId: selection.sessionId, scopeId: randomUUID(), requestId: 'request', messageId: 'message', turn: 1, sequence: 1 },
    })).toString('base64url');
    return { managedSelection, release() {} };
  },
});
const origin = now();
trace.wire({ stage: 'guest.inbox.accepted', requestId: requestKey, atMonoMs: now() });
try {
  const chunks = await Array.fromAsync(adapter.stream({
    provider: 'openai', model: 'fixture', sessionId: 'session', messages: [],
    signal: AbortSignal.timeout(4000),
  }));
  assert.deepEqual(chunks.map(({ type }) => type), ['text-delta', 'finish']);
} finally {
  await new Promise((resolve) => server.close(resolve));
}
console.log(JSON.stringify({ origin, end: now(), posts, requestKey, receipt }));
process.exit(0);
`,
            checkout.href,
            root,
            runId,
            probe,
          ],
          { encoding: 'utf8', timeout: 10_000 },
        );
        const { origin, end, posts, requestKey, receipt } = JSON.parse(
          output,
        ) as {
          origin: number;
          end: number;
          posts: string[];
          requestKey: string;
          receipt: Partial<Sample['provider'][number]>;
        };
        expect(posts).toEqual(['POST /v1/stream']);
        const worker = await readTraceEvents(
          readFileSync(join(root, 'worker-trace.jsonl'), 'utf8').split('\n'),
        );
        expect(worker.invalid).toBe(false);
        const issued = worker.events.find(
          (row) => row.stage === 'worker.reference_issued',
        );
        expect(issued).toMatchObject({
          modelProtocol: 'managed',
          nativeAttemptKey: expect.stringMatching(/^[a-f0-9]{24}$/u),
          handleKey: expect.stringMatching(/^[a-f0-9]{24}$/u),
        });
        expect(
          worker.events.filter((row) => row.stage === 'worker.managed_arrived'),
        ).toMatchObject([
          {
            referenceAttemptKey: issued?.referenceAttemptKey,
            referenceKey: issued?.referenceKey,
          },
        ]);
        expect(
          worker.events.filter(
            (row) => row.stage === 'worker.managed_checkpoint',
          ),
        ).toMatchObject([
          { phase: 'consume', handleKey: issued?.handleKey },
          { phase: 'redeem', handleKey: issued?.handleKey },
        ]);
        const guest = guestEvents(readFileSync(guestPath, 'utf8'));
        expect(guest.map(({ stage }) => stage)).toEqual([
          'guest.stream_fetch',
          'guest.frame',
          'guest.frame',
        ]);
        const wire: WireEvent[] = readFileSync(
          join(root, 'allrice-worker-wire.jsonl'),
          'utf8',
        )
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line));
        const sample = run('allrice', 0, end - origin);
        sample.requestKey = requestKey;
        sample.browser!.nativeTerminalElapsedMs = end - origin;
        Object.assign(sample.provider[0]!, receipt);
        const clocks = new Map([
          [
            'allrice:' + sample.trace,
            { hostEpochMs: 1000, hostMonoMs: origin, uncertaintyMs: 1 },
          ],
        ]);
        const report = segmentedTraces(
          [sample],
          wire,
          worker.events,
          guest,
          [],
          clocks,
        );
        expect(report.coverage.allrice.complete).toBe(1);
        expect(report.rows[0]?.referenceAttempts).toMatchObject([
          {
            modelProtocol: 'managed',
            streamResolveMonoMs: expect.any(Number),
            selectionMonoMs: expect.any(Number),
            clockBounds: undefined,
          },
        ]);

        for (const [stage, replacement] of [
          ['worker.stream_resolving', { referenceKey: 'other-post' }],
          ['worker.reference_selected', { referenceKey: 'other-post' }],
          ['worker.terminal_join', { workerPid: -1 }],
        ] as const) {
          const mismatched = worker.events.map((mark) =>
            mark.stage === stage ? { ...mark, ...replacement } : mark,
          );
          const incomplete = segmentedTraces(
            [sample],
            wire,
            mismatched,
            guest,
            [],
            clocks,
          );
          expect(incomplete.coverage.allrice.complete).toBe(0);
        }
        for (const stage of ['guest.stream_fetch', 'guest.frame']) {
          const incomplete = segmentedTraces(
            [sample],
            wire,
            worker.events,
            guest.filter((mark) => mark.stage !== stage),
            [],
            clocks,
          );
          expect(incomplete.coverage.allrice.complete).toBe(0);
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
        rmSync(guestPath, { force: true });
      }
    }, 15_000);
  });

  it('emits Guest fetch and frame keys for managed and legacy streams', async () => {
    const reference = 'legacy-reference';
    const selection = Buffer.from(
      JSON.stringify({ recipient: Buffer.alloc(32, 1).toString('base64url') }),
    ).toString('base64url');
    const source = guestSource(
      `async function* stream(reference, managedSelection) {
        const response = await fetch(this.endpoint, {});
        for (const chunk of response) {
          yield chunk;
        }
      }`,
      'a'.repeat(32),
    );
    const body = source.slice(source.indexOf('function streamIdentity('));
    for (const [legacy, managed, identity] of [
      [reference, undefined, reference],
      [undefined, selection, 'managed:' + selection],
    ] as const) {
      const events: unknown[] = [];
      await runInNewContext(
        body + '\nstream.call({ endpoint: "stub" }, legacy, managed).next();',
        {
          bench42Append: (_path: string, line: string) =>
            events.push(JSON.parse(line)),
          bench42Hash: createHash,
          fetch: async () => [{ type: 'text-delta', text: 'x' }],
          process,
          legacy,
          managed,
        },
      );
      const referenceKey = createHash('sha256')
        .update(identity)
        .digest('hex')
        .slice(0, 24);
      expect(events).toEqual([
        expect.objectContaining({ stage: 'guest.stream_fetch', referenceKey }),
        expect.objectContaining({
          stage: 'guest.frame',
          kind: 'text-delta',
          referenceKey,
        }),
      ]);
    }
  });

  it.each([
    { proof: 'reused', observedDispatch: true },
    { proof: 'renewed', observedDispatch: false },
  ])(
    'starts first-write attribution with $proof delivery proof',
    async ({ observedDispatch }) => {
      const source = readFileSync(
        new URL('packages/model-gateway/dist/transport.js', checkout),
        'utf8',
      );
      const rewritten = firstWriteSource(source);
      const begin = rewritten.indexOf(
        'for (let retried = false;; retried = true) {',
      );
      const end = rewritten.indexOf('if (!wire.wroteBody)', begin);
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(begin);
      const events: string[] = [];
      await runInNewContext(
        '(async () => { let benchFirstWrite, reuseSettledProof = false; ' +
          rewritten.slice(begin, end) +
          ' })()',
        {
          wireSignal: new AbortController().signal,
          retryBudget: undefined,
          retriedWire: false,
          observedDispatch,
          options: {
            canDispatchModel: () => true,
            observeModelDelivery: async () => {
              events.push('observe');
            },
          },
          waitForWire: (proof: Promise<void>) => proof,
          dispatchFirst: async () => {
            events.push('dispatch');
          },
          benchWire: {},
          [Symbol.for('allrice.bench-42.trace')]: {
            firstWriteStart: () => events.push('start'),
          },
        },
      );
      expect(events).toEqual(
        observedDispatch
          ? ['start', 'dispatch']
          : ['start', 'observe', 'dispatch'],
      );
    },
  );

  it('preserves the first failed authorization and records the retry decision before a new attempt', async () => {
    const { isModelConnectionClosed } = await import(
      new URL('packages/model-gateway/dist/connection-read.js', checkout).href
    );
    const source = readFileSync(
      new URL('packages/model-gateway/dist/transport.js', checkout),
      'utf8',
    );
    const rewritten = firstWriteSource(source);
    const begin = rewritten.indexOf(
      'for (let retried = false;; retried = true) {',
    );
    const end = rewritten.indexOf('if (!wire.wroteBody)', begin);
    const proofPending = Error('D_ENTRY_FOLLOW_AUTHORITY_PENDING');
    const failed = Error('LEASE_CONFLICT');
    const joinsPendingProof = source.includes('const joinsPendingProof =');
    const events: unknown[][] = [];
    let authorization = 0;
    const execute = (error: Error) =>
      runInNewContext(
        '(async () => { let benchFirstWrite, reuseSettledProof = false; ' +
          rewritten.slice(begin, end) +
          ' })()',
        {
          wireSignal: new AbortController().signal,
          retryBudget: undefined,
          retriedWire: false,
          retriedConnection: false,
          isModelConnectionClosed,
          observedDispatch: true,
          authorized: false,
          wire: { wroteBody: false },
          proofPending,
          options: {
            canDispatchModel: () => true,
            retryModelDelivery: () => false,
            waitForModelDelivery: joinsPendingProof,
            observeModelDelivery: async () => {},
          },
          waitForWire: (proof: Promise<void>) => proof,
          setImmediate: async () => {},
          dispatchFirst: async () => {
            if (authorization === 1) throw error;
          },
          benchWire: {},
          [Symbol.for('allrice.bench-42.trace')]: {
            firstWriteStart() {
              events.push(['start', ++authorization]);
              return authorization;
            },
            firstWriteEnd: (id: number, error: unknown) =>
              events.push(['error', id, error]),
            firstWriteRetry: (id: number, error: unknown, reason: string) =>
              events.push(['retry', id, error, reason]),
          },
        },
      );
    await execute(proofPending);
    expect(events).toEqual([
      ['start', 1],
      ['error', 1, proofPending],
      [
        'retry',
        1,
        proofPending,
        joinsPendingProof
          ? 'join-pending-delivery-proof'
          : 'delivery-proof-pending',
      ],
      ['start', 2],
    ]);
    events.length = 0;
    authorization = 0;
    await expect(execute(failed)).rejects.toBe(failed);
    expect(events).toEqual([
      ['start', 1],
      ['error', 1, failed],
    ]);
  });

  it('renews a model proof under its original call when another request publishes the change', async () => {
    const file = new URL(
      'apps/worker/dist/d-entry/follow-authority.js',
      checkout,
    );
    const hooks = workerTraceHooks(fileURLToPath(checkout), 'heavy');
    const { source } = hooks.load(file.href, {}, () => ({
      source: readFileSync(file, 'utf8'),
    }));
    const clock = new AsyncLocalStorage<{
      keys: { requestKey: string; referenceKey?: string };
    }>();
    const trace = logicalReadScopes(clock);
    const open = runInNewContext(
      source
        .slice(source.indexOf('const continuityIntervalMs'))
        .replaceAll('export ', '') + '\nopenFollowAuthority',
      {
        AbortController,
        setTimeout,
        clearTimeout,
        performance,
        createLinkedAbortSignal: (signals: AbortSignal[]) => ({
          signal: AbortSignal.any(signals),
          dispose() {},
        }),
        waitForPromptFact: (read: Promise<void>) => read,
        [Symbol.for('allrice.bench-42.trace')]: trace,
      },
    );
    const model = {
      keys: { requestKey: 'model-request', referenceKey: 'model-reference' },
    };
    const notifyingTask = { keys: { requestKey: 'notifying-task' } };
    let changed = () => {};
    const reads: unknown[][] = [];
    const proof = await clock.run(model, () =>
      open(
        {
          subscribe(listener: () => void) {
            changed = listener;
            return () => {};
          },
          async observeThroughCommit() {
            expect(clock.getStore()).toBe(model);
          },
        },
        new AbortController().signal,
        async () => {
          await Promise.resolve();
          reads.push([clock.getStore(), trace.logicalCurrent()]);
        },
      ),
    );
    try {
      await clock.run(notifyingTask, async () => {
        changed();
        await proof.pending();
        expect(clock.getStore()).toBe(notifyingTask);
      });
      expect(reads).toEqual([
        [
          model,
          {
            logicalOrigin: 'model-stream',
            logicalKind: 'initial',
            logicalOperationId: 1,
          },
        ],
        [
          model,
          {
            logicalOrigin: 'model-stream',
            logicalKind: 'renewal',
            logicalOperationId: 2,
          },
        ],
      ]);
    } finally {
      await proof.close();
    }
  });

  it('correlates the original normalized error without mutating the thrown lease error', () => {
    const file = new URL(
      'apps/worker/dist/person-vm/model-authorization/account-model.js',
      checkout,
    );
    const source = accountModelRetrySource(readFileSync(file, 'utf8'));
    class DEntryA2WriteFrozenError extends Error {
      readonly code = 'authorization_denied';
    }
    class NativePromptReprepare extends Error {}
    class AccountAuthorityLeaseBusy extends Error {
      readonly code = 'LEASE_CONFLICT';
    }
    const conversion =
      /if \(error instanceof DEntryA2WriteFrozenError \|\|\s+error instanceof NativePromptReprepare\)\s+throw [^;]+;/u.exec(
        source,
      );
    expect(conversion).toBeTruthy();
    const failures = firstWriteFailures();
    for (const [error, innerReason, causeCode] of [
      [
        new DEntryA2WriteFrozenError(),
        'a2-write-frozen',
        'authorization_denied',
      ],
      [new NativePromptReprepare(), 'native-prompt-reprepare', undefined],
    ] as const) {
      const thrown = runInNewContext(
        '(() => { try { ' +
          conversion?.[0] +
          ' } catch (error) { return error; } })()',
        {
          error,
          DEntryA2WriteFrozenError,
          NativePromptReprepare,
          AccountAuthorityLeaseBusy,
          [Symbol.for('allrice.bench-42.trace')]: failures,
        },
      );
      expect(thrown).toBeInstanceOf(AccountAuthorityLeaseBusy);
      expect(thrown.cause).toBeUndefined();
      expect(failures.describe(thrown)).toMatchObject({
        code: 'LEASE_CONFLICT',
        innerReason,
        causeCode,
      });
    }
    expect(
      failures.describe(new AccountAuthorityLeaseBusy()),
    ).not.toHaveProperty('innerReason');
  });

  it('binds the A4 request before an inbox read that returns without settlement', async () => {
    const file = new URL(
      'apps/worker/dist/native-web/employee-task-queue.js',
      checkout,
    );
    const hooks = workerTraceHooks(fileURLToPath(checkout), 'light');
    const { source } = hooks.load(file.href, {}, () => ({
      source: readFileSync(file, 'utf8'),
    }));
    const parsed = ts.createSourceFile(
      fileURLToPath(file),
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    function findObserve(node: ts.Node): ts.FunctionDeclaration | undefined {
      if (ts.isFunctionDeclaration(node) && node.name?.text === 'observe')
        return node;
      return node.forEachChild(findObserve);
    }
    const observation = findObserve(parsed);
    if (!observation) throw Error('Missing instrumented A4 observation');
    const request = new AsyncLocalStorage<string>();
    const observe = runInNewContext(observation.getText(parsed) + '\nobserve', {
      host: {},
      offering: new Set<string>(),
      isUnconfirmedAccountDispatch: () => false,
      usesDelegationRecoveryCut: () => false,
      unofferedPromptCheckpoint() {
        expect(request.getStore()).toBe('request-id');
        return undefined;
      },
      async observeInbox() {
        expect(request.getStore()).toBe('request-id');
        return { kind: 'unknown' };
      },
      [Symbol.for('allrice.bench-42.trace')]: {
        withinTask(id: string, run: () => Promise<void>, kind: string) {
          expect(kind).toBe('observation');
          return request.run(id, run);
        },
      },
    });
    await observe(
      {
        requestId: 'request-id',
        source: 'prompt',
        state: 'running',
        input: {},
      },
      new AbortController().signal,
    );
    expect(request.getStore()).toBeUndefined();
  });

  it('keeps the Guest preference lock reason on the exact retryable error', () => {
    const file = new URL('apps/worker/dist/native-web/owner.js', checkout);
    const hooks = workerTraceHooks(fileURLToPath(checkout), 'heavy');
    const { source } = hooks.load(file.href, {}, () => ({
      source: readFileSync(file, 'utf8'),
    }));
    const boundary = /if \(accepted === '"busy"'\)\s+throw [^;]+;/u.exec(
      source,
    );
    expect(boundary).toBeTruthy();
    class AccountAuthorityLeaseBusy extends Error {
      readonly code = 'LEASE_CONFLICT';
    }
    const failures = firstWriteFailures();
    const error = runInNewContext(
      '(() => { try { ' +
        boundary?.[0] +
        ' } catch (error) { return error; } })()',
      {
        accepted: '"busy"',
        AccountAuthorityLeaseBusy,
        [Symbol.for('allrice.bench-42.trace')]: failures,
      },
    );
    expect(error).toBeInstanceOf(AccountAuthorityLeaseBusy);
    expect(failures.describe(error)).toMatchObject({
      code: 'LEASE_CONFLICT',
      innerReason: 'guest-team-preference-lock-busy',
    });
  });

  it('binds the current-document request before the full VM and Host proof', async () => {
    const file = new URL(
      'apps/worker/dist/d-entry/account-workbench-owner.js',
      checkout,
    );
    const hooks = workerTraceHooks(fileURLToPath(checkout), 'light');
    const { source } = hooks.load(file.href, {}, () => ({
      source: readFileSync(file, 'utf8'),
    }));
    const start = source.indexOf(
      'async function assertCurrent(next, signal, observe, read) {',
    );
    const end = source.indexOf('let revision = 0;', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const trace = logicalReadScopes();
    const current = {
      requestId: 'document-request',
      actor: { type: 'user', id: 'person' },
      sessionId: 'login',
      organizationId: 'org',
      workspaceId: 'workspace',
    };
    const requestKey = createHash('sha256')
      .update(current.requestId)
      .digest('hex')
      .slice(0, 24);
    const observed: unknown[] = [];
    const note = async (step: string) => {
      await Promise.resolve();
      observed.push([step, trace.logicalCurrent()]);
    };
    const control = { host: {}, jobId: 'job' };
    const snapshot = {};
    const assertCurrent = runInNewContext(
      source.slice(start, end) + '\nassertCurrent',
      {
        context: current,
        scope: current,
        identity: { personId: 'person' },
        retiring: false,
        revoked: new AbortController().signal,
        binding: { personId: 'person' },
        control,
        activeRoot: {},
        sameDEntryAccountHost: (left: object, right: object) => left === right,
        __addDisposableResource: (_env: object, value: object) => value,
        __disposeResources() {},
        createLinkedAbortSignal: (signals: AbortSignal[]) => ({
          signal: AbortSignal.any(signals),
        }),
        runtime: {
          service: {
            assertCurrentBindingInTransaction(
              _context: object,
              _binding: object,
              _signal: AbortSignal,
              tx: object,
            ) {
              expect(tx).toBe(snapshot);
              return note('vm');
            },
          },
          async checkWorkbenchRoute(
            _route: object,
            _binding: object,
            signal: AbortSignal,
            checkCarrier: (
              control: object,
              signal: AbortSignal,
            ) => Promise<void>,
            _observe: boolean | undefined,
            verify: (tx: object, signal: AbortSignal) => Promise<void>,
          ) {
            await verify(snapshot, signal);
            await note('host');
            await checkCarrier(control, signal);
          },
        },
        carrier: { assertCurrent: () => note('carrier') },
        [Symbol.for('allrice.bench-42.trace')]: trace,
      },
    );
    const signal = new AbortController().signal;
    await assertCurrent(current, signal);
    const follow = trace.logicalMux('session/follow');
    await trace.logicalPhase(follow, 'renewal', () =>
      assertCurrent(current, signal),
    );
    for (const [steps, logicalOrigin] of [
      [observed.slice(0, 3), 'current-document'],
      [observed.slice(3), 'session/follow'],
    ] as const) {
      expect(steps).toMatchObject(
        ['vm', 'host', 'carrier'].map((step) => [
          step,
          { logicalOrigin, logicalRequestKey: requestKey },
        ]),
      );
    }
  });
});

it('leaves navigation time for the existing editor gate after slow entry', () => {
  expect(accountPreparationWaitMs(2_000)).toBe(60_000);
  expect(accountPreparationWaitMs(70_000)).toBe(20_000);
  expect(accountPreparationWaitMs(93_000)).toBe(0);
});

it('retains captured stream scope when renewal is triggered under another caller', async () => {
  const trace = logicalReadScopes();
  const follow = trace.logicalMux('session/follow');
  const events = trace.logicalMux('$events');
  const requestId = 'actual-document-request';
  const requestKey = createHash('sha256')
    .update(requestId)
    .digest('hex')
    .slice(0, 24);
  await trace.logicalRun(events, async () => {
    await trace.logicalPhase(follow, 'renewal', async () => {
      await Promise.resolve();
      expect(trace.logicalCurrent()).toMatchObject({
        logicalOrigin: 'session/follow',
        endpoint: 'session/follow',
        logicalScopeId: follow.logicalScopeId,
        logicalKind: 'renewal',
      });
      trace.logicalDocument(requestId, () => {
        expect(trace.logicalCurrent()).toMatchObject({
          logicalOrigin: 'session/follow',
          logicalRequestKey: requestKey,
        });
      });
    });
    expect(trace.logicalCurrent()).toBe(events);
  });
  expect(trace.logicalCurrent()).toBeUndefined();
  trace.logicalDocument(requestId, () => {
    expect(trace.logicalCurrent()).toMatchObject({
      logicalOrigin: 'current-document',
      logicalRequestKey: requestKey,
    });
  });
});

it('attributes shutdown to the exact refusal and leaves interrupted probes unconfirmed', () => {
  const runId = 'a'.repeat(32);
  const workerPid = 42;
  const event = (
    atMonoMs: number,
    step: string,
    phase: string,
    checkId = 1,
    initiator = 'SIGTERM',
  ) => ({
    runId,
    workerPid,
    atMonoMs,
    step,
    phase,
    checkId,
    initiator,
    stopAttemptKey: String(checkId).repeat(24),
  });
  const checks = [
    event(100, 'shutdown-precheck', 'start'),
    { ...event(110, 'owned-vm-shutdown-check', 'start'), stepId: 3 },
    {
      ...event(120, 'vm-drain-proof-missing', 'decision'),
      nativeState: 'running',
    },
    { ...event(130, 'owned-vm-shutdown-check', 'error'), stepId: 3 },
    { ...event(140, 'shutdown-precheck', 'error'), code: 'ACTIVITY_UNKNOWN' },
  ];
  const raw = (rows: typeof checks) =>
    rows.map((row) => JSON.stringify(row) + '\n').join('');
  expect(shutdownProbeSummary(raw(checks), runId, workerPid, 90)).toMatchObject(
    {
      state: 'observed',
      code: 'ACTIVITY_UNKNOWN',
      elapsedMs: 40,
      lastStep: 'vm-drain-proof-missing',
      nativeState: 'running',
    },
  );
  expect(
    shutdownProbeSummary(
      raw([
        ...checks,
        event(190, 'shutdown-precheck', 'start', 3, 'SIGINT'),
        event(200, 'shutdown-precheck', 'start', 2),
        { ...event(210, 'committed-wake-2', 'start', 2), stepId: 4 },
      ]),
      runId,
      workerPid,
      150,
    ),
  ).toMatchObject({
    state: 'unconfirmed',
    checks: 1,
    lastStep: 'committed-wake-2',
  });
  expect(shutdownProbeSummary(raw(checks), runId, workerPid, 150)).toEqual({
    state: 'unconfirmed',
    checks: 0,
  });
  expect(shutdownProbeSummary(raw(checks), runId, 43, 90)).toEqual({
    state: 'invalid',
  });
});

it('attributes the split A4 writer queue without adding cancellation to its settlement lane', async () => {
  const input = { host: { instanceId: 'host' } };
  const stop = new AbortController();
  const source = `
    (input, lifetime) => {
      const dispatcher = { finish: (task) => task.requestId };
      let writes = Promise.resolve();
      function commit(operation) {
        const current = writes.then(operation);
        writes = current.then(() => {}, () => {});
        return current;
      }
      function write(operation) {
        return commit(() => {
          lifetime.throwIfAborted();
          return operation();
        });
      }
      const launch = (offer) => Promise.resolve().then(offer);
      return { commit, launch, finish: (...args) => write(() => dispatcher.finish(...args)) };
    }
  `;
  const starts: unknown[] = [];
  const detached: string[] = [];
  const trace = {
    a4Enqueued: (host: string, kind: string, requestId: string) => ({
      host,
      kind,
      requestId,
    }),
    a4Run(
      mark: unknown,
      signal: AbortSignal | undefined,
      operation: () => unknown,
    ) {
      signal?.throwIfAborted();
      starts.push(mark);
      return operation();
    },
    withoutA4Writer(offer: () => unknown) {
      detached.push('offer');
      return offer();
    },
  };
  const create = runInNewContext(a4WriterSource(source), {
    [Symbol.for('allrice.bench-42.trace')]: trace,
  });
  const worker = create(input, stop.signal);
  const hold = Promise.withResolvers<void>();
  const pending = worker.commit(() => hold.promise, 'observation', 'first');
  const second = worker.finish({ requestId: 'second' });
  void second.catch(() => {});
  await Promise.resolve();
  expect(starts).toEqual([
    { host: 'host', kind: 'observation', requestId: 'first' },
  ]);
  stop.abort(new Error('test cancellation'));
  const settlement = worker.commit(
    () => worker.launch(() => 'settled'),
    'offer-failed',
    'third',
  );
  hold.resolve();
  await pending;
  await expect(second).rejects.toBe(stop.signal.reason);
  await expect(settlement).resolves.toBe('settled');
  expect(starts).toEqual([
    { host: 'host', kind: 'observation', requestId: 'first' },
    { host: 'host', kind: 'offer-failed', requestId: 'third' },
  ]);
  expect(detached).toEqual(['offer']);
});

it('takes one watchdog capture per expired heartbeat and accepts only the run database', () => {
  expect(heartbeatOverdue(undefined, 9000, undefined)).toBe(false);
  expect(heartbeatOverdue(100, 2099, undefined)).toBe(false);
  expect(heartbeatOverdue(100, 2100, undefined)).toBe(true);
  expect(heartbeatOverdue(100, 9000, 100)).toBe(false);
  expect(heartbeatOverdue(9200, 11200, 100)).toBe(true);
  const runId = 'a'.repeat(32);
  const url =
    'postgres://qa_bench_' +
    runId.slice(0, 16) +
    ':' +
    'b'.repeat(64) +
    '@127.0.0.1:6444/bench42_' +
    runId;
  expect(watchdogDatabase(url, runId)).toBe(url);
  expect(() =>
    watchdogDatabase(url.replace('127.0.0.1', 'localhost'), runId),
  ).toThrow('m1-watchdog-database-identity');
  expect(() =>
    watchdogDatabase(url.replace('/bench42_', '/allrice_'), runId),
  ).toThrow('m1-watchdog-database-identity');
  expect(() =>
    watchdogDatabase(url + '?application_name=worker', runId),
  ).toThrow('m1-watchdog-database-identity');
});

it('preserves the paired workload and seed when switching from default heavy to light', () => {
  const heavy = optionsFrom([...args, '--seed', '27']);
  const light = optionsFrom([...args, '--seed', '27', '--probe', 'light']);
  expect(heavy.probe).toBe('heavy');
  expect(light.probe).toBe('light');
  expect([...batches(light)]).toEqual([...batches(heavy)]);
});

it('preserves complete supervisor marks before a torn Worker trace write', async () => {
  const mark = {
    stage: 'supervisor.observe',
    phase: 'start',
    seq: 1,
    atMonoMs: 2,
    workerPid: 7,
  };
  expect(await readTraceEvents([JSON.stringify(mark), '{"stage":'])).toEqual({
    events: [mark],
    invalid: true,
  });
});

it('records the first dispatched schedule list after an earlier attempt never sent the RPC', async () => {
  const steps: unknown[] = [];
  const witness = firstScheduleList(async (step, phase, fields) => {
    steps.push({ step, phase, ...fields });
  });
  await witness('unavailable')?.finish(undefined, 'timeout');
  await witness('another-preflight')?.finish(undefined, 'timeout');
  const actual = witness('real-rpc');
  await actual?.start(20);
  await actual?.finish(
    { startedEpochMs: 20, endedEpochMs: 21, elapsedMs: 1, count: 1 },
    undefined,
  );
  expect(witness('after-first')).toBeUndefined();
  expect(steps).toMatchObject([
    {
      step: 'schedule/list',
      phase: 'error',
      trace: 'unavailable',
      dispatched: false,
      failure: 'timeout',
    },
    {
      step: 'schedule/list',
      phase: 'start',
      trace: 'real-rpc',
      startedEpochMs: 20,
    },
    {
      step: 'schedule/list',
      phase: 'end',
      trace: 'real-rpc',
      dispatched: true,
      count: 1,
    },
  ]);
});

it('joins both restart witnesses while preserving the first observed error', async () => {
  const backend = Promise.withResolvers<{ job: string }>();
  const workbench = Promise.withResolvers<never>();
  const first = Error('browser failure');
  const joined = joinRestart(backend.promise, workbench.promise);
  workbench.reject(first);
  await Promise.resolve();
  backend.reject(Error('backend timeout'));
  await expect(joined).rejects.toBe(first);
});

it('retains a browser stage error observed before browser cleanup finishes', async () => {
  const journal = restartJournal(async () => {});
  const backend = Promise.withResolvers<never>();
  const browser = Promise.withResolvers<never>();
  const joined = joinRestart(backend.promise, browser.promise).catch(
    journal.failure,
  );
  await journal.observe('browser-navigation', 'error', {
    failure: 'm1-synthetic-login-unconfirmed',
  });
  backend.reject(new DOMException('backend timed out', 'TimeoutError'));
  await Promise.resolve();
  browser.reject(Error('page cleanup finished'));
  await expect(joined).resolves.toBe('m1-synthetic-login-unconfirmed');
});

it('retains a target acquisition error before a later backend stage timeout', async () => {
  const journal = restartJournal(async () => {});
  const backend = Promise.withResolvers<never>();
  const browser = Promise.reject(new BenchError('m1-owner-not-ready'));
  const joined = joinRestart(backend.promise, browser, journal.observe).catch(
    journal.failure,
  );
  await Promise.resolve();
  await journal.observe('new-job', 'error', { failure: 'timeout' });
  backend.reject(new DOMException('backend timed out', 'TimeoutError'));
  await expect(joined).resolves.toBe('m1-owner-not-ready');
});

function run(engine: Sample['engine'], index: number, first: number): Sample {
  return {
    engine,
    index,
    trace: index.toString(16).padStart(32, '0'),
    requestKey: engine + ':' + index,
    order: engine === 'allrice' ? 1 : 0,
    phase: 'measure',
    width: 1,
    concurrency: 1,
    status: 'ok',
    browser: {
      actionEpochMs: 1000,
      nativeTurnBound: true,
      firstTextMs: first,
      finishedMs: first + 300,
      foreground: true,
    },
    provider: [
      {
        wire: 'a'.repeat(32),
        alpn: 'http/1.1-implicit',
        connection: engine === 'allrice' ? 1 : 2,
        model: 'gpt-6.2-sol',
        effort: 'high',
        status: 'completed',
        historyDigest: 'dialog',
        historyBytes: 500,
        outputBytes: 100,
        reused: index !== 0,
        resumedTls: false,
      },
    ],
  };
}

describe('isolated pair plan', () => {
  it('requires explicit isolated VM inputs and distinct concurrency groups', () => {
    expect(() => optionsFrom(['--out', '/tmp/evidence'])).toThrow(
      'person-vm-template-and-pg-bin-required',
    );
    expect(() => optionsFrom(args.concat('--concurrency', '1,1'))).toThrow(
      'duplicate-concurrency',
    );
    expect(() => loopbackOrigin('https://shared.example.com:444')).toThrow(
      'isolated-loopback-origin-required',
    );
    expect(() => loopbackOrigin('http://127.0.0.1:4200/path')).toThrow(
      'isolated-loopback-origin-required',
    );
  });

  it('keeps the same batch width on both engines, uses a seeded order and retains a short batch', () => {
    const options = optionsFrom(
      args.concat('--runs', '5', '--warmup', '2', '--concurrency', '1,4'),
    );
    const matrix = [...batches(options)];
    expect([...batches(options)]).toEqual(matrix);
    const slots = matrix.flatMap(({ slots }) => slots);
    expect(new Set(slots.map(({ trace }) => trace)).size).toBe(slots.length);
    expect(
      [...batches({ ...options, engine: 'native-dsh' })].flatMap(
        ({ slots }) => slots,
      ),
    ).toEqual(slots);
    expect(
      [...batches({ ...options, seed: options.seed + 1 })][0]?.slots[0]?.trace,
    ).not.toBe(slots[0]?.trace);
    expect(
      matrix
        .filter(({ concurrency }) => concurrency === 4)
        .map(({ width }) => width),
    ).toEqual([2, 4, 1]);
    expect(matrix.map(({ order }) => order[0])).toContain('native-dsh');
    expect(matrix.map(({ order }) => order[0])).toContain('allrice');
    expect(matrix.every(({ order }) => new Set(order).size === 2)).toBe(true);
  });
});

describe('pair evidence', () => {
  it('requires an observed terminal to prove the concurrency of a timed-out leg', () => {
    const samples = Array.from({ length: 4 }, (_, index) =>
      run('allrice', index, 100),
    );
    for (const [index, sample] of samples.entries()) {
      sample.browser!.actionEpochMs = 1000 + index * 15;
      sample.browser!.promptEpochMs = sample.browser!.actionEpochMs + 5;
      sample.browser!.nativeTerminalElapsedMs = sample.browser!.finishedMs;
    }
    const [first, , , last] = samples;
    last!.status = 'timeout';
    last!.browser!.finishedMs = undefined;
    last!.browser!.nativeTerminalElapsedMs = undefined;
    last!.browser!.observedElapsedMs = 1000;
    expect(overlappingSubmissions(samples)).toBe(false);
    last!.browser!.nativeTerminalElapsedMs = 400;
    expect(overlappingSubmissions(samples)).toBe(true);
    last!.browser!.nativeTurnBound = false;
    expect(overlappingSubmissions(samples)).toBe(false);
    last!.browser!.nativeTurnBound = true;
    first!.browser!.nativeTerminalElapsedMs = 40;
    expect(overlappingSubmissions(samples)).toBe(false);
  });

  it('rejects overlapping clicks when their actual prompt RPCs were serial', () => {
    const first = run('native-dsh', 0, 200);
    const second = run('native-dsh', 1, 200);
    Object.assign(first.browser!, {
      actionEpochMs: 1000,
      promptEpochMs: 1010,
      nativeTerminalElapsedMs: 600,
    });
    Object.assign(second.browser!, {
      actionEpochMs: 1595,
      promptEpochMs: 1611,
      nativeTerminalElapsedMs: 600,
    });
    expect(overlappingSubmissions([first, second])).toBe(false);
    second.browser!.promptEpochMs = 1598;
    expect(overlappingSubmissions([first, second])).toBe(true);
  });

  it('uses the endpoint timestamps when the polling read itself falls after the timeout', () => {
    const marks = {
      actionEpochMs: 1000,
      nativeTurnBound: true,
      foreground: true,
      firstTextMs: 200,
      ackMs: 100,
      nativeTerminalElapsedMs: 980,
      finishedMs: 990,
      observedElapsedMs: 1020,
    };
    expect(finishedWithin(marks, 1000)).toBe(true);
    expect(
      finishedWithin({ ...marks, nativeTerminalElapsedMs: 1010 }, 1000),
    ).toBe(false);
    expect(finishedWithin({ ...marks, finishedMs: 1010 }, 1000)).toBe(false);
  });

  it('takes percentiles of each pair delta and resamples entire pairs', () => {
    const pairs = pairSamples([
      run('native-dsh', 0, 5),
      run('allrice', 0, 300),
      run('native-dsh', 1, 200),
      run('allrice', 1, 201),
      run('native-dsh', 2, 210),
      run('allrice', 2, 250),
    ]);
    const deltas = pairs.map(({ firstDeltaMs }) => firstDeltaMs!);
    expect(deltas).toEqual([295, 1, 40]);
    expect(
      bootstrap(
        deltas.map((delta) => [delta]),
        42,
      ),
    ).toEqual({
      n: 3,
      batches: 3,
      p50: 40,
      p95: 295,
      p50Ci95: [1, 295],
      p95Ci95: [1, 295],
    });
  });

  it('keeps a whole concurrency batch when bootstrapping and counts functional successes separately', () => {
    const options = optionsFrom(
      args.concat('--warmup', '0', '--runs', '8', '--concurrency', '4'),
    );
    const samples = Array.from({ length: 8 }, (_, index) =>
      (['native-dsh', 'allrice'] as const).map((engine) => ({
        ...run(
          engine,
          index,
          engine === 'allrice' ? (index < 4 ? 105 : 200) : 100,
        ),
        concurrency: 4,
        width: 4,
        concurrentSubmissions: true,
      })),
    ).flat();
    expect(
      report(options, samples, [], true).groups[0]?.firstTextDeltaMs,
    ).toMatchObject({
      batches: 2,
      n: 8,
      p95Ci95: [5, 100],
    });
    for (const sample of samples.filter(
      ({ engine, index }) => engine === 'allrice' && index < 4,
    )) {
      sample.concurrentSubmissions = false;
      if (sample.index === 0) sample.status = 'timeout';
    }
    expect(report(options, samples, [], true).groups[0]).toMatchObject({
      matched: 4,
      engines: {
        allrice: {
          ok: 7,
          successRate: 7 / 8,
          concurrentSubmissionsUnconfirmed: 4,
        },
      },
    });
  });

  it('keeps timeouts, missing legs and mismatched histories in the denominator', () => {
    const timeout = {
      ...run('allrice', 0, 100),
      browser: {
        actionEpochMs: 1000,
        nativeTurnBound: true,
        foreground: true,
        firstTextMs: 100,
        observedElapsedMs: 42000,
      },
      status: 'timeout' as const,
      failure: 'timeout',
    };
    const drift = run('allrice', 1, 100);
    drift.provider[0]!.historyDigest = 'different-dialog';
    const gate = report(
      optionsFrom(args),
      [
        run('native-dsh', 0, 10),
        timeout,
        run('native-dsh', 1, 11),
        drift,
        run('native-dsh', 2, 12),
      ],
      [],
      true,
    );
    expect(gate.status).toBe('fail');
    expect(gate.firstFailure).toBe(timeout);
    expect(gate.groups[0]).toMatchObject({
      matched: 0,
      expected: 3,
      engines: {
        allrice: {
          successRate: 1 / 3,
          firstText: {
            n: 2,
            p50: 100,
            unfinished: 1,
            censored: 0,
            notSubmitted: 1,
            timeoutLowerBound: { p95: 100 },
          },
          finished: {
            unfinished: 2,
            censored: 1,
            notSubmitted: 1,
            timeoutLowerBound: { p95: 42000 },
          },
        },
      },
    });
    expect(gate.pairs.map(({ firstDeltaMs }) => firstDeltaMs)).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('keeps the three-pair profile out of the formal gate', () => {
    const gate = report(
      optionsFrom(args),
      [
        { ...run('native-dsh', 3, 10), phase: 'warmup' },
        { ...run('allrice', 3, 1010), phase: 'warmup' },
        ...[0, 1, 2].flatMap((i) => [
          run('native-dsh', i, 10),
          run('allrice', i, 1010),
        ]),
      ],
      [],
      true,
    );
    expect(gate.status).toBe('smoke');
    expect(gate.gateProfile).toBe(false);
    expect(
      report(
        optionsFrom(args),
        gate.pairs.flatMap((pair) => [pair.native!, pair.allrice!]),
        [],
        true,
      ).status,
    ).toBe('fail');
  });

  it('sends a formal endpoint to review when a censored value can change the gate', () => {
    const options = optionsFrom(
      args.concat('--warmup', '30', '--runs', '200', '--concurrency', '1,4'),
    );
    const engines = ['native-dsh', 'allrice'] as const;
    const warmup: Sample[] = [1, 4].flatMap((concurrency) =>
      Array.from({ length: 30 }, (_, index) =>
        engines.map((engine) => ({
          ...run(engine, index, 100),
          phase: 'warmup' as const,
          concurrency,
          width: concurrency,
          concurrentSubmissions: true,
        })),
      ).flat(),
    );
    const measured = Array.from({ length: 200 }, (_, index) =>
      engines.map((engine) => {
        const sample = run(engine, index, 100);
        sample.browser!.finishedMs = index >= 189 ? 7000 : 400;
        if (engine === 'allrice') {
          sample.a4 = {
            state: 'succeeded',
            commits: [],
            claims: 1,
            enqueueToClaimMs: 1,
          };
          if (index === 199) {
            sample.status = 'timeout';
            sample.browser!.finishedMs = undefined;
            sample.browser!.observedElapsedMs = 5000;
          }
        }
        return sample;
      }),
    ).flat();
    const pg = [
      {
        concurrency: 1,
        width: 1,
        engine: 'allrice',
        phase: 'measure',
        before: 1,
        opened: 1,
        closed: 0,
        after: 2,
        physical: 2,
        peak: 2,
      },
    ] satisfies PgWindow[];
    const gate = report(options, [...warmup, ...measured], pg, true);
    expect(
      gate.groups.find(({ concurrency }) => concurrency === 1),
    ).toMatchObject({
      state: 'review',
      matched: 199,
      engines: {
        allrice: {
          finished: {
            p95: 7000,
            plannedLowerBound: { p95: 5000 },
            plannedUpperBound: { p95: 7000 },
          },
        },
      },
    });

    for (const sample of measured) {
      const browser = sample.browser!;
      browser.finishedMs = 400;
      if (sample.engine !== 'allrice') continue;
      if (sample.index < 198)
        sample.a4!.enqueueToClaimMs = sample.index >= 189 ? 150 : 20;
      else {
        sample.a4 = undefined;
        sample.status = 'timeout';
        browser.nativeTurnBound = false;
        browser.finishedMs = undefined;
        browser.observedElapsedMs = 45000;
      }
    }
    expect(
      report(options, [...warmup, ...measured], pg, true).groups[0],
    ).toMatchObject({
      state: 'review',
      matched: 198,
      engines: {
        allrice: {
          a4EnqueueToClaim: {
            p95: 20,
            plannedLowerBound: { p95: 20 },
            plannedUpperBound: { p95: 150 },
          },
          finished: { n: 198, censored: 0, plannedLowerBound: { p95: 400 } },
        },
      },
    });
    for (const [high, p95] of [
      [10, 10],
      [12, 510],
    ] as const) {
      for (const sample of measured) {
        const browser = sample.browser!;
        browser.nativeTurnBound = true;
        browser.finishedMs = 1000;
        sample.status = 'ok';
        if (sample.engine !== 'allrice') continue;
        browser.firstTextMs = sample.index >= 200 - high ? 610 : 110;
        sample.a4 = {
          state: 'succeeded',
          commits: [],
          claims: 1,
          enqueueToClaimMs: 1,
        };
      }
      expect(
        report(options, [...warmup, ...measured], pg, true).groups[0],
      ).toMatchObject({
        state: 'review',
        firstTextDeltaMs: { p95, p95Ci95: [10, 510] },
      });
    }
  });

  it('excludes background observations from exact endpoint latency', () => {
    const sample = run('allrice', 0, 10);
    sample.status = 'failed';
    sample.browser!.foreground = false;
    const gate = report(
      optionsFrom(args),
      [sample, run('allrice', 1, 500)],
      [],
      true,
    );
    expect(gate.groups[0]?.engines.allrice.firstText).toMatchObject({
      n: 1,
      p50: 500,
    });
  });

  it('counts an observed first text and right-censors a final frame received after the deadline', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'timeout';
    sample.browser!.finishedMs = 1010;
    sample.browser!.observedElapsedMs = 1020;
    const gate = report(
      optionsFrom(args.concat('--timeout-ms', '1000')),
      [sample],
      [],
      true,
    );
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, censored: 1, timeoutLowerBound: { p50: 1000 } },
    });
  });

  it('keeps an early painted terminal out of the exact completion distribution when the leg timed out', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'timeout';
    sample.failure = 'timeout';
    sample.browser!.observedElapsedMs = 1030;
    const gate = report(
      optionsFrom(args.concat('--timeout-ms', '1000')),
      [sample],
      [],
      true,
    );
    expect(gate.firstFailure).toBe(sample);
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      ok: 0,
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, censored: 0, timeoutLowerBound: { p50: null } },
    });
    const [header, row] = pairedCsv(gate.pairs, 1000).split('\n');
    expect(
      row?.split(',')[header!.split(',').indexOf('allrice_final_ms')],
    ).toBe('');
  });

  it('checks actual overlap for a single-engine concurrency group', () => {
    const options = optionsFrom(
      args.concat(
        '--engine',
        'native-dsh',
        '--warmup',
        '0',
        '--runs',
        '4',
        '--concurrency',
        '4',
      ),
    );
    const samples = Array.from({ length: 4 }, (_, index) => ({
      ...run('native-dsh', index, 100),
      concurrency: 4,
      width: 4,
      concurrentSubmissions: false,
    }));
    const gate = report(options, samples, [], true);
    expect(gate.status).toBe('fail');
    expect(gate.groups[0]?.engines['native-dsh']).toMatchObject({
      ok: 4,
      concurrentSubmissionsUnconfirmed: 4,
    });
    for (const sample of samples) sample.concurrentSubmissions = true;
    expect(report(options, samples, [], true).status).toBe('diagnostic');
  });

  it('omits late and background first-text marks from the paired export', () => {
    const options = optionsFrom(args.concat('--timeout-ms', '1000'));
    const late = run('allrice', 0, 1010);
    late.status = 'timeout';
    const background = run('allrice', 1, 100);
    background.browser!.foreground = false;
    background.status = 'failed';
    const gate = report(options, [late, background], [], true);
    const [header, ...rows] = pairedCsv(gate.pairs, options.timeoutMs)
      .trimEnd()
      .split('\n');
    const firstText = header!.split(',').indexOf('allrice_first_ms');
    expect(rows.length).toBe(2);
    expect(rows.map((row) => row.split(',')[firstText])).toEqual(['', '']);
    expect(gate.groups[0]?.engines.allrice.firstText.n).toBe(0);
  });

  it('keeps a failed terminal out of the exact completion distribution', () => {
    const sample = run('allrice', 0, 100);
    sample.status = 'failed';
    sample.failure = 'native-turn-unconfirmed';
    const gate = report(optionsFrom(args), [sample], [], true);
    expect(gate.groups[0]?.engines.allrice).toMatchObject({
      firstText: { n: 1, p50: 100 },
      finished: { n: 0, unfinished: 3 },
    });
  });
});

it('selects the claim that armed the accepted dispatch after an earlier claim was replaced', () => {
  const row = (stage: string, claimId: string, atEpochMs: number) => ({
    stage,
    claimId,
    atEpochMs,
  });
  const rows = [
    row('a4.claim_commit', 'first', 10),
    row('a4.arm_commit', 'first', 12),
    row('a4.claim_commit', 'second', 30),
    row('a4.arm_commit', 'second', 40),
    row('a4.recovery_claim_commit', 'recovery', 50),
    row('a4.native_receipt_commit', 'second', 70),
    row('a4.terminal_commit', '', 70),
  ];
  expect(dispatchClaim(rows)?.atEpochMs).toBe(30);
});

it('counts physical provider connections even when TLS or request admission fails', () => {
  expect(
    connectionSummary([
      { id: 1, openedMonoMs: 1, closedMonoMs: 2, requests: 0 },
      {
        id: 2,
        openedMonoMs: 2,
        closedMonoMs: 7,
        tls: { alpn: 'http/1.1', resumed: false, readyMonoMs: 3 },
        requests: 0,
      },
      {
        id: 3,
        openedMonoMs: 3,
        closedMonoMs: 9,
        tls: { alpn: 'http/1.1', resumed: true, readyMonoMs: 4 },
        requests: 2,
        engine: 'allrice',
      },
    ]),
  ).toMatchObject({
    all: {
      physicalTcpConnections: 3,
      tlsHandshakes: 2,
      requests: 2,
      withoutRequest: 2,
    },
    unattributed: { physicalTcpConnections: 2 },
  });
});

it('matches model, effort and the single submitted prompt while retaining runtime context size', () => {
  const content = promptFor('chat-short', 'a'.repeat(32));
  const input = [
    { role: 'user', content },
    {
      role: 'user',
      content:
        'Time sampled while preparing turn 1, step 1: 2026-12-04T08:00:00-08:00\nBrowser time zone for this request: Asia/Shanghai.\nElapsed since the preceding model-visible message: 0s.',
    },
  ];
  const make = (effort: string, instructions: string, messages = input) =>
    Buffer.from(
      JSON.stringify({
        model: 'gpt-6.2-sol',
        stream: true,
        reasoning: { effort },
        input: messages,
        instructions,
      }),
    );
  const witness = (messages: typeof input, kinds: string[]) =>
    messages.map(({ content }, index) => [
      kinds[index],
      createHash('sha256').update(content).digest('hex'),
    ]);
  const original = witness(input, ['user', 'time-context']);
  const native = requestShape(make('high', 'Native'), original);
  const accountInput = input.concat({
    role: 'user',
    content: 'Account environment projection.',
  });
  const accountWitness = witness(accountInput, [
    'user',
    'time-context',
    'skill-catalog',
  ]);
  const allrice = requestShape(
    make('high', 'AllRice composition', accountInput),
    accountWitness,
  );
  expect(native.latest).toBe(content);
  expect(native.historyDigest).toBe(allrice.historyDigest);
  expect(native.historyBytes).toBe(Buffer.byteLength(content));
  expect(allrice.projections.map(({ kind }) => kind)).toEqual([
    'time-context',
    'skill-catalog',
  ]);
  expect(native.decodedBytes).toBeLessThan(allrice.decodedBytes);
  expect(() => requestShape(make('medium', 'Wrong effort'), original)).toThrow(
    'provider-route-drift',
  );
  expect(() =>
    requestShape(
      make(
        'high',
        'Past reply',
        input.concat({ role: 'assistant', content: 'Earlier reply' }),
      ),
      original,
    ),
  ).toThrow('provider-dialog-has-prior-turn');
  const spoof = input.concat({
    role: 'user',
    content:
      'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\nEarlier ordinary user input.',
  });
  const spoofBody = make('high', 'Past prompt', spoof);
  const previousTurn = requestShape(
    spoofBody,
    witness(spoof, ['user', 'time-context', 'user']),
  );
  expect(previousTurn.historyMessages).toBe(2);
  expect(previousTurn.historyDigest).not.toBe(native.historyDigest);
  const unidentified = requestShape(
    make('high', 'Unclassified source', accountInput),
    witness(accountInput, ['user', 'time-context', 'unknown-source']),
  );
  expect(unidentified.unexpectedSources).toEqual(['unknown-source']);
  expect(unidentified.historyMessages).toBe(2);
  expect(() => requestShape(spoofBody, accountWitness)).toThrow(
    'provider-native-source-drift',
  );
});

it('reconciles every authenticated provider request, including requests without a sample', () => {
  const samples = [run('native-dsh', 0, 10), run('allrice', 0, 15)];
  const accepted = samples.map(({ engine, provider, trace }) => ({
    engine,
    wire: provider[0]!.wire,
    trace,
  }));
  const unbound = { engine: 'allrice' as const, wire: 'b'.repeat(32) };
  expect(
    accountForProviderRequests(
      samples,
      accepted,
      [...accepted, unbound],
      [...accepted, unbound],
    ),
  ).toEqual({
    nativeDsh: {
      accepted: 1,
      written: 1,
      started: 1,
      attributed: 1,
      balanced: true,
    },
    allrice: {
      accepted: 1,
      written: 2,
      started: 2,
      attributed: 1,
      balanced: false,
    },
    balanced: false,
  });
  expect(
    accountForProviderRequests(
      samples,
      [...accepted, unbound],
      [...accepted, unbound],
      [...accepted, unbound],
    ).balanced,
  ).toBe(false);
  expect(
    accountForProviderRequests(samples, accepted, accepted, [
      ...accepted,
      unbound,
    ]).balanced,
  ).toBe(false);
  expect(
    accountForProviderRequests(samples, accepted, accepted, accepted).balanced,
  ).toBe(true);
  const noTrace = accepted.map(({ engine, wire }) => ({ engine, wire }));
  expect(
    accountForProviderRequests(samples, accepted, noTrace, noTrace).balanced,
  ).toBe(false);
});

it('counts authenticated PostgreSQL backend lifetimes by session identity, excluding observation connections', () => {
  const mark = (session: string, pid: number, app: string, action: string) =>
    [
      session,
      pid,
      'bench',
      app,
      '2026-12-04 12:00:00.000 UTC',
      'LOG:  ' + action,
    ].join('|') + '\n';
  const before =
    mark(
      'a.1',
      1,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=allrice-worker',
    ) +
    mark(
      'a.2',
      2,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=bench-observer',
    );
  const after =
    before +
    mark(
      'b.1',
      1,
      '[unknown]',
      'connection authorized: user=qa database=bench application_name=allrice-app',
    ) +
    mark(
      'a.1',
      1,
      'allrice-worker',
      'disconnection: session time: 0:01 user=qa database=bench',
    );
  expect(connectionWindow(before, after, 'bench')).toEqual({
    before: 1,
    opened: 1,
    closed: 1,
    after: 1,
    physical: 2,
    peak: 2,
  });
});

function scheduledRecord() {
  return {
    id: 'schedule-b42',
    sessionId: 'root-1',
    title: schedule.title,
    prompt: schedule.prompt,
    kind: 'after',
    afterSeconds: schedule.delaySeconds,
    scheduledAt: new Date(
      Date.now() + schedule.delaySeconds * 1000,
    ).toISOString(),
  };
}

it('binds a native tool receipt to a unique stored task and the same confirmation history', () => {
  const task = scheduledRecord();
  const output = JSON.stringify([{ type: 'text', text: JSON.stringify(task) }]);
  expect(scheduleReceipt(output, 'root-2')).toBeUndefined();
  expect(scheduleReceipt(schedule.reply)).toBeUndefined();
  const receipt = scheduleReceipt(output, 'root-1')!;
  expect(verifyScheduleList([task], 'root-1', receipt)).toBe(1);
  const { sessionId, ...scopedTask } = task;
  expect(verifyScheduleList([scopedTask], sessionId, receipt)).toBe(1);
  expect(() => verifyScheduleList([task], 'root-2', receipt)).toThrow(
    'schedule-list-binding-mismatch',
  );
  expect(() => verifyScheduleList([], 'root-1', receipt)).toThrow(
    'schedule-list-not-unique',
  );
  expect(() => verifyScheduleList([task, task], 'root-1', receipt)).toThrow(
    'schedule-list-not-unique',
  );
  expect(() =>
    verifyScheduleList([{ ...task, id: 'schedule-other' }], 'root-1', receipt),
  ).toThrow('schedule-list-binding-mismatch');
  const call = {
    type: 'function_call',
    name: schedule.tool,
    call_id: 'proof',
    id: 'fc-proof',
    arguments: JSON.stringify({
      title: schedule.title,
      prompt: schedule.prompt,
      after_seconds: schedule.delaySeconds,
    }),
  };
  const result = {
    type: 'function_call_output',
    call_id: call.call_id,
    output,
  };
  const issued = { callId: call.call_id, itemId: call.id };
  expect(scheduleProviderInput([call, result], undefined, 2, issued)).toEqual(
    receipt,
  );
  expect(() =>
    scheduleProviderInput(
      [call, { ...result, call_id: 'another' }],
      undefined,
      2,
      issued,
    ),
  ).toThrow('schedule-provider-tool-chain');
  expect(() =>
    scheduleProviderInput([call, result, result], undefined, 2, issued),
  ).toThrow('schedule-provider-tool-chain');
  expect(() =>
    scheduleProviderInput(
      [
        { ...call, call_id: 'forged' },
        { ...result, call_id: 'forged' },
      ],
      undefined,
      2,
      issued,
    ),
  ).toThrow('schedule-provider-tool-chain');
  expect(() => scheduleProviderInput([], [], 1)).toThrow(
    'schedule-provider-initial-shape',
  );
});

const readTask = (elapsedMs: number, concurrent = true) => ({
  count: 1,
  startedEpochMs: 1000,
  endedEpochMs: 1000 + elapsedMs,
  elapsedMs,
  concurrent,
});

it('keeps every planned schedule endpoint in its denominator after a partial result', () => {
  const task = scheduledRecord();
  const opts = optionsFrom([
    ...args,
    '--case',
    'schedule-create',
    '--runs',
    '2',
    '--warmup',
    '0',
  ]);
  const samples = [0, 1]
    .flatMap((i) => [run('native-dsh', i, 300), run('allrice', i, 500)])
    .map((sample) => ({
      ...sample,
      schedule: {
        receiptBound: true as const,
        receipt: { ...task, elapsedMs: 200, toolCallId: 'proof' },
        paintedMs: 300,
        reconnected: readTask(50),
        restarted:
          sample.engine === 'allrice' && sample.index === 1
            ? undefined
            : readTask(60),
      },
    }));
  expect(report(opts, samples, [], true).groups[0]?.schedule).toEqual([
    expect.objectContaining({ endpoint: 'toolResult', state: 'pass' }),
    expect.objectContaining({ endpoint: 'cardPainted', state: 'pass' }),
    expect.objectContaining({ endpoint: 'reconnected', state: 'pass' }),
    expect.objectContaining({
      endpoint: 'restarted',
      state: 'fail',
      engines: expect.objectContaining({
        allrice: expect.objectContaining({ n: 1, missing: 1 }),
      }),
    }),
  ]);
  expect(report(opts, samples, [], true).status).toBe('fail');
  const failedConfirmation = samples.map((sample) =>
    sample.engine === 'allrice' && sample.index === 0
      ? { ...sample, status: 'failed' as const }
      : sample,
  );
  expect(
    report(opts, failedConfirmation, [], true).groups[0]?.schedule?.[0],
  ).toMatchObject({
    engines: { allrice: { n: 2 } },
    delta: { n: 2 },
  });
});

it('prices absolute and paired schedule latency independently', () => {
  const opts = optionsFrom([
    ...args,
    '--case',
    'schedule-create',
    '--runs',
    '1',
    '--warmup',
    '0',
  ]);
  const task = scheduledRecord();
  const runs = [run('native-dsh', 0, 300), run('allrice', 0, 500)].map(
    (sample) => ({
      ...sample,
      schedule: {
        receiptBound: true as const,
        receipt: {
          ...task,
          toolCallId: 'proof',
          elapsedMs: sample.engine === 'allrice' ? 1500 : 200,
        },
        paintedMs: sample.engine === 'allrice' ? 12001 : 11000,
      },
    }),
  );
  const result = report(opts, runs, [], true).groups[0]?.schedule;
  expect(result?.[0]).toMatchObject({ state: 'fail', delta: { p95: 1300 } });
  expect(result?.[1]).toMatchObject({ state: 'fail', delta: { p95: 1001 } });
  const unbound = runs.map((sample) =>
    sample.engine === 'allrice'
      ? { ...sample, schedule: { ...sample.schedule, receiptBound: undefined } }
      : sample,
  );
  expect(
    report(opts, unbound, [], true).groups[0]?.schedule?.[0],
  ).toMatchObject({
    engines: { allrice: { n: 0, missing: 1 } },
    delta: { n: 0 },
  });
});

it('gates the paired schedule creation median separately at 500 ms', () => {
  const opts = optionsFrom([
    ...args,
    '--case',
    'schedule-create',
    '--runs',
    '2',
    '--warmup',
    '0',
  ]);
  const task = scheduledRecord();
  const samples = (delta: number) =>
    [0, 1]
      .flatMap((i) => [run('native-dsh', i, 300), run('allrice', i, 500)])
      .map((sample) => ({
        ...sample,
        schedule: {
          receiptBound: true as const,
          receipt: {
            ...task,
            elapsedMs: 1000 + (sample.engine === 'allrice' ? delta : 0),
            toolCallId: 'proof',
          },
          paintedMs: 2000,
          reconnected: readTask(60),
          restarted: readTask(60),
        },
      }));
  const gate = report(opts, samples(501), [], true);
  expect(gate.groups[0]?.schedule?.[0]).toMatchObject({
    endpoint: 'toolResult',
    delta: { p50: 501, p95: 501 },
    p95State: 'pass',
    deltaP50State: 'fail',
    state: 'fail',
  });
  expect(summary(gate, opts, 'test')).toContain('501.000 · fail');
  expect(
    report(opts, samples(500), [], true).groups[0]?.schedule?.[0],
  ).toMatchObject({
    deltaP50LimitMs: 500,
    deltaP50State: 'pass',
    state: 'pass',
  });
});

it('attributes observed SQL by physical connection even when a backend PID is reused', () => {
  const rows = postgresAttribution(
    [
      {
        stage: 'pg.physical_open',
        atMonoMs: 100,
        workerPid: 1,
        connectionId: 1,
        backendPid: 7,
        purpose: 'account-host-default-proof',
        factory: 'createDedicatedPostgresClient',
        callerStack: ['packages/person-vm/dist/store.js:20:5'],
      },
      {
        stage: 'pg.sql_ready',
        atMonoMs: 120,
        workerPid: 1,
        connectionId: 1,
        backendPid: 7,
      },
      {
        stage: 'pg.physical_close',
        atMonoMs: 130,
        workerPid: 1,
        connectionId: 1,
        backendPid: 7,
        reason: 'client-end',
      },
      {
        stage: 'pg.physical_open',
        atMonoMs: 140,
        workerPid: 1,
        connectionId: 2,
        backendPid: 7,
        purpose: 'short-read-pool',
      },
      {
        stage: 'pg.sql_ready',
        atMonoMs: 150,
        workerPid: 1,
        connectionId: 2,
        backendPid: 7,
        shortReadId: 3,
        shortReadTransactionId: 8,
      },
      {
        stage: 'pg.short_read_acquire',
        atMonoMs: 160,
        workerPid: 1,
        startedMonoMs: 149,
        queued: true,
        outcome: 'ok',
        shortReadId: 3,
        sessionKey: 'known-session',
        logicalOrigin: '$events',
        endpoint: '$events',
        logicalKind: 'item',
        callerStack: ['apps/worker/dist/native-web/example.js:20:5'],
      },
      {
        stage: 'pg.short_read_acquire',
        atMonoMs: 165,
        workerPid: 1,
        startedMonoMs: 164,
        queued: false,
        outcome: 'queue-full',
        shortReadId: 4,
        a4WriteId: 6,
        requestKey: 'known-request',
        logicalOrigin: 'session/follow',
        endpoint: 'session/follow',
        logicalKind: 'renewal',
        callerStack: [],
      },
      {
        stage: 'pg.sql_ready',
        atMonoMs: 168,
        workerPid: 2,
        shortReadId: 3,
        shortReadTransactionId: 8,
      },
      {
        stage: 'pg.short_read_acquire',
        atMonoMs: 169,
        workerPid: 1,
        shortReadId: 5,
        outcome: 'ok',
        referenceAttemptKey: 'multiple-requests',
        sessionKey: 'known-session',
      },
      ...['request-one', 'request-two'].map((requestKey) => ({
        stage: 'worker.native_call_bound',
        atMonoMs: 170,
        workerPid: 1,
        referenceAttemptKey: 'multiple-requests',
        requestKey,
      })),
      { stage: 'pg.short_read_retire', atMonoMs: 171, workerPid: 1 },
    ],
    [
      {
        engine: 'allrice',
        phase: 'measure',
        concurrency: 1,
        width: 1,
        before: 1,
        opened: 2,
        closed: 1,
        after: 2,
        physical: 3,
        peak: 2,
        fromMonoMs: 99,
        toMonoMs: 175,
      },
    ],
  );
  expect(rows[0]).toMatchObject({
    workerPhysical: 2,
    pgLogBefore: 1,
    pgLogOpened: 2,
    pgLogPhysical: 3,
    sources: [
      {
        purpose: 'account-host-default-proof',
        opened: 1,
        closed: 1,
        singleSql: 1,
        closeReasons: { 'client-end': 1 },
      },
      { purpose: 'short-read-pool', opened: 1, closed: 0, singleSql: 0 },
    ],
    shortRead: {
      attempts: 3,
      acquired: 2,
      queued: 1,
      rejected: 1,
      retired: 1,
      waitMs: { p50: 11 },
      withReadIdentity: 3,
      withIdentityInQueue: 1,
      withRequestScope: 1,
      ambiguousRequestScope: 1,
      withoutRequestInSession: 1,
      withA4Writer: 1,
      observedTransactions: 2,
      sampledCallers: 2,
      resolvedCallers: 1,
      topCallers: [
        {
          caller: 'apps/worker/dist/native-web/example.js:20:5',
          sampled: 1,
          queued: 1,
          rejected: 0,
        },
      ],
    },
  });
  const shortRead = rows[0]!.shortRead;
  expect(shortRead.logicalOrigins).toMatchObject([
    {
      logicalOrigin: '$events',
      logicalKind: 'item',
      attempts: 1,
      queued: 1,
      rejected: 0,
    },
    {
      logicalOrigin: 'session/follow',
      logicalKind: 'renewal',
      attempts: 1,
      queued: 0,
      rejected: 1,
    },
    { logicalOrigin: 'unknown', attempts: 1, queued: 0, rejected: 0 },
  ]);
  for (const field of ['attempts', 'queued', 'rejected'] as const) {
    expect(
      shortRead.logicalOrigins.reduce((sum, row) => sum + row[field], 0),
    ).toBe(shortRead[field]);
  }
});

it('preserves other concurrent read proofs when one overlapping response fails validation', () => {
  const good = readTask(40);
  const bad = {
    ...readTask(50),
    count: undefined,
    failure: 'schedule-list-not-unique',
  };
  expect(concurrentScheduleReads(4, [good, bad, good, good])).toBe(true);
  expect(concurrentScheduleReads(4, [good, good, good])).toBe(false);
  expect(
    concurrentScheduleReads(4, [
      good,
      good,
      good,
      {
        startedEpochMs: 1000,
        activeThroughEpochMs: 1001,
        failure: 'aborted',
      },
    ]),
  ).toBe(true);
  expect(
    concurrentScheduleReads(4, [
      good,
      { ...bad, startedEpochMs: 1040 },
      good,
      good,
    ]),
  ).toBe(false);
});

it('requires the same schedule pair to pass both durable reads, including concurrency proof', () => {
  const opts = optionsFrom([
    ...args,
    '--case',
    'schedule-create',
    '--runs',
    '200',
    '--warmup',
    '0',
    '--concurrency',
    '4',
  ]);
  expect(scheduleDelay(opts)).toBeGreaterThan(7200);
  expect(
    scheduleDelay(optionsFrom([...args, '--case', 'schedule-create'])),
  ).toBe(7200);
  const task = scheduledRecord();
  const cases = Array.from({ length: 200 }, (_, index) => [
    run('native-dsh', index, 100),
    run('allrice', index, 110),
  ])
    .flat()
    .map((sample) => ({
      ...sample,
      width: 4,
      concurrency: 4,
      concurrentSubmissions: true,
      schedule: {
        receiptBound: true as const,
        receipt: { ...task, elapsedMs: 180, toolCallId: 'proof' },
        paintedMs: 220,
        reconnected: readTask(
          40,
          sample.engine !== 'allrice' || sample.index >= 2,
        ),
        restarted: readTask(
          40,
          sample.engine !== 'allrice' || sample.index < 2 || sample.index >= 4,
        ),
      },
    }));
  const result = report(opts, cases, [], true);
  const group = result.groups[0];
  expect(group?.schedule?.map((endpoint) => endpoint.state)).toEqual([
    'pass',
    'pass',
    'pass',
    'pass',
  ]);
  expect(group).toMatchObject({
    matched: 196,
    state: 'fail',
    completeSchedules: { allrice: 196 },
  });
  expect(result.pairs.filter((pair) => pair.matched)).toHaveLength(196);
});

it('uses causal bounds across monotonic clock domains and rejects inconsistent ordering', () => {
  expect(guestFrameBounds(250, 320, 100, 180, 345)).toEqual({
    workerToGuestMs: { lower: 0, upper: 10 },
    guestToBrowserMs: { lower: 15, upper: 25 },
    guestToHostOffsetMs: { lower: 140, upper: 150 },
  });
  expect(guestFrameBounds(250, 330, 100, 160, 345)).toBeUndefined();
  expect(() => guestEvents('{"stage":"guest.frame"}')).toThrow(
    'guest-trace-truncated',
  );
  expect(() => guestEvents('{"stage":"guest.frame"}\n')).toThrow(
    'guest-trace-invalid',
  );
});

it('splits the reference request without imposing a common Guest and Host epoch', () => {
  expect(referenceClockBounds(1000, 1530, 1544, 220, 246)).toEqual({
    guestToHostOffsetMs: { lower: 1298, upper: 1310 },
    ackToGuestSendMs: { lower: 518, upper: 530 },
    guestSendToHostEnterMs: { lower: 0, upper: 12 },
  });
  expect(referenceClockBounds(1000, 1530, 1544, 220, 226)).toBeUndefined();
  expect(referenceClockBounds(1000, 1530, 1520, 220, 246)).toBeUndefined();
  expect(
    referenceClockBounds(1550, 1530, 1544, 220, 246)?.ackToGuestSendMs?.upper,
  ).toBe(-20);
});

it('joins reference headers by attempt and Guest nonce digest, including before provider fetch', () => {
  const sample = run('allrice', 0, 60);
  sample.requestKey = 'a'.repeat(24);
  sample.sessionKey = 'd'.repeat(24);
  const requestKey = sample.requestKey!;
  const turn = {
    requestKey,
    sessionKey: sample.sessionKey,
    turnKey: 'e'.repeat(24),
  };
  const ref = 'c'.repeat(24);
  const other = 'b'.repeat(24);
  const event = (stage: string, atMonoMs: number) => ({
    stage,
    atMonoMs,
    workerPid: 23,
    referenceAttemptKey: 'attempt',
  });
  const worker = [
    {
      ...event('host.reference_enter', 1531),
      referenceAttemptKey: 'other-attempt',
    },
    event('host.reference_enter', 1530),
    { ...event('worker.reference_selected', 1541), referenceRequestKey: ref },
    {
      ...event('worker.native_call_bound', 1542),
      nativeCallKey: 'call',
      requestKey,
    },
    {
      ...event('worker.reference_issued', 1544),
      nativeCallKey: 'call',
      requestKey,
    },
  ];
  const guest = guestEvents(
    [
      {
        stage: 'guest.reference_send',
        atGuestMonoMs: 221,
        referenceRequestKey: other,
      },
      {
        ...turn,
        stage: 'guest.reference_send',
        atGuestMonoMs: 220,
        referenceRequestKey: ref,
      },
      {
        stage: 'guest.reference_recv',
        atGuestMonoMs: 246,
        referenceRequestKey: ref,
      },
      ...(
        [
          ['read-turn-prep', 'start', '1', 190],
          ['read-turn-prep', 'end', '1', 198],
          ['read-turn-dispatch', 'start', '2', 204],
          ['read-turn-dispatch', 'end', '2', 211],
        ] as const
      ).map(([command, phase, id, atGuestMonoMs]) => ({
        ...turn,
        stage: 'guest.turn_read',
        command,
        phase,
        readKey: id.repeat(24),
        atGuestMonoMs,
      })),
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
  );
  const wire = [
    { stage: 'guest.inbox.accepted', requestId: requestKey, atMonoMs: 1000 },
  ];
  const observed = (guestTrace: typeof guest, workerTrace = worker) =>
    segmentedTraces([sample], wire, workerTrace, guestTrace, [], new Map())
      .rows[0]?.referenceAttempts[0];
  expect(observed(guest)).toMatchObject({
    nativeCallKey: 'call',
    referenceRequestKey: ref,
    ackToSelectionMs: 541,
    hostEnterToSelectionMs: 11,
    guestRoundTripMs: 26,
    clockBounds: { guestSendToHostEnterMs: { lower: 0, upper: 12 } },
    guestPreparation: {
      prepMs: 8,
      prepToDispatchMs: 6,
      dispatchMs: 7,
      dispatchToReferenceSendMs: 9,
      ackToPrepMs: { lower: 488, upper: 500 },
    },
  });
  expect(observed([...guest, guest[3]!])?.guestPreparation).toBeUndefined();
  const incomplete = {
    ...turn,
    stage: 'guest.turn_read',
    command: 'read-turn-dispatch',
    phase: 'start',
    readKey: 'f'.repeat(24),
    atGuestMonoMs: 214,
  } as const;
  expect(observed([...guest, incomplete])?.guestPreparation).toBeUndefined();
  expect(
    observed([...guest, { ...incomplete, atGuestMonoMs: 221 }])
      ?.guestPreparation?.dispatchMs,
  ).toBe(7);
  const unrelatedRead = guest
    .slice(3)
    .map((event) => ({ ...event, sessionKey: 'f'.repeat(24) }));
  expect(observed([...guest, ...unrelatedRead])?.guestPreparation?.prepMs).toBe(
    8,
  );
  expect(
    observed([...guest.slice(0, 3), ...unrelatedRead])?.guestPreparation,
  ).toBeUndefined();
  expect(observed([...guest, guest[1]!])?.clockBounds).toBeUndefined();
  expect(
    observed(guest, [
      ...worker,
      { ...event('host.reference_enter', 1530), workerPid: 22 },
    ])?.hostEnterMonoMs,
  ).toBe(1530);
  expect(
    observed(guest, [...worker, event('host.reference_enter', 1530)])
      ?.clockBounds,
  ).toBeUndefined();
  expect(() =>
    guestEvents('{"stage":"guest.reference_send","atGuestMonoMs":1}\n'),
  ).toThrow('guest-trace-invalid');
});

it('joins A4 and first-write authorization by exact identity and counts TLS setup once', () => {
  const sample = run('allrice', 0, 60);
  sample.sessionKey = 'shared-session';
  const claimKey = 'c'.repeat(16);
  sample.a4 = {
    state: 'succeeded',
    claims: 2,
    commits: [
      {
        stage: 'a4.arm_commit',
        claim: 'old-claim',
        atEpochMs: 1005,
        backendPid: 42,
      },
      {
        stage: 'a4.arm_commit',
        claim: claimKey,
        atEpochMs: 1010,
        backendPid: 42,
      },
      {
        stage: 'a4.native_receipt_commit',
        claim: claimKey,
        atEpochMs: 1020,
        backendPid: 42,
      },
    ],
  };
  const provider = sample.provider[0]!;
  provider.tcpAcceptedMonoMs = 33;
  provider.tlsReadyMonoMs = 42;
  const attempt = {
    nativeCallKey: 'call',
    wireAttemptId: 5,
    referenceAttemptKey: 'bound-attempt',
  };
  const headers = {
    stage: 'provider.headers_ready',
    atMonoMs: 40,
    tlsReadyMonoMs: 38,
    clientReused: false,
  };
  const wire: WireEvent[] = [
    { stage: 'provider.fetch_started', atMonoMs: 30 },
    headers,
    { stage: 'provider.first_body_write', atMonoMs: 60 },
  ].map((event) => ({
    ...event,
    engine: sample.engine,
    trace: sample.trace,
    wire: provider.wire,
    ...attempt,
  }));
  const requestKey = sample.requestKey;
  wire.push({
    stage: 'guest.inbox.accepted',
    requestId: requestKey,
    atMonoMs: 20,
  });
  const offer = {
    stage: 'a4.inbox_offer',
    requestKey,
    sessionKey: sample.sessionKey,
    claimKey,
  };
  const write = {
    a4WriteId: 2,
    enqueuedMonoMs: 1,
    atMonoMs: 10,
    stage: 'a4.write_started',
  };
  const authorize = (
    authorizationId: number,
    phase: string,
    atMonoMs: number,
  ) => ({
    ...attempt,
    authorizationId,
    stage: 'gateway.first_write_authorization',
    wire: provider.wire,
    phase,
    atMonoMs,
  });
  const worker = [
    write,
    { ...offer, phase: 'start', atMonoMs: 12 },
    { ...offer, phase: 'invoke', atMonoMs: 16 },
    { ...offer, claimKey: 'old-claim', phase: 'start', atMonoMs: 6 },
    { ...offer, claimKey: 'old-claim', phase: 'invoke', atMonoMs: 8 },
    { ...write, stage: 'a4.write_task', requestKey },
    { ...write, a4WriteId: 3, stage: 'a4.write_task', requestKey: 'other' },
    { ...write, a4WriteId: 4, kind: 'observation', requestKey, atMonoMs: 15 },
    { ...write, a4WriteId: 5, kind: 'finish', requestKey, atMonoMs: 85 },
    {
      stage: 'pg.sql_ready',
      atMonoMs: 18,
      referenceAttemptKey: attempt.referenceAttemptKey,
      sessionKey: sample.sessionKey,
      shortReadId: 2,
      shortReadTransactionId: 3,
    },
    {
      stage: 'pg.sql_ready',
      atMonoMs: 19,
      referenceAttemptKey: 'separate-attempt',
      sessionKey: sample.sessionKey,
      shortReadId: 3,
      shortReadTransactionId: 4,
    },
    {
      stage: 'pg.short_read_acquire',
      atMonoMs: 19.5,
      referenceAttemptKey: 'sibling-attempt',
      sessionKey: sample.sessionKey,
      shortReadId: 4,
    },
    {
      stage: 'worker.native_call_bound',
      atMonoMs: 20,
      referenceAttemptKey: 'sibling-attempt',
      requestKey: 'other-request',
      nativeCallKey: 'sibling-call',
    },
    {
      stage: 'worker.native_call_bound',
      atMonoMs: 20.5,
      referenceAttemptKey: 'sibling-attempt',
      requestKey: 'another-request',
      nativeCallKey: 'different-call',
    },
    { stage: 'worker.native_call_bound', requestKey, atMonoMs: 20, ...attempt },
    { stage: 'worker.reference_issued', requestKey, atMonoMs: 25, ...attempt },
    authorize(1, 'start', 41),
    {
      ...authorize(1, 'error', 46),
      code: 'LEASE_CONFLICT',
      causeCode: '55P03',
    },
    {
      ...authorize(1, 'retry', 47),
      retryReason: 'authority-retry-budget',
      code: 'LEASE_CONFLICT',
    },
    {
      ...authorize(1, 'retry', 48),
      retryReason: 'foreign-attempt',
      wireAttemptId: 8,
    },
    authorize(2, 'start', 51),
    authorize(2, 'release', 59),
    authorize(2, 'guard', 62),
    authorize(2, 'end', 65),
    { ...authorize(1, 'end', 54), wireAttemptId: 8 },
  ].map((row) => ({ ...row, workerPid: 7 }));
  const read = (wireEvents = wire, workerEvents = worker) =>
    segmentedTraces(
      [sample],
      wireEvents,
      [...workerEvents, { ...write, workerPid: 8, atMonoMs: 99 }],
      [],
      [],
      new Map([
        ['run', { hostEpochMs: 1000, hostMonoMs: 0, uncertaintyMs: 1 }],
      ]),
    ).rows[0];
  expect(read()).toMatchObject({
    a4InboxOfferSplit: {
      claimKey,
      armToOfferMs: 2,
      offerToInvokeMs: 4,
      invokeToAckMs: 4,
      armClockUncertaintyMs: 1,
      armToOfferBoundsMs: { lower: 1, upper: 3 },
    },
    a4InboxOffers: [
      { claimKey, armToOfferMs: 2, startToInvokeMs: 4 },
      { claimKey: 'old-claim', armToOfferMs: 1, startToInvokeMs: 2 },
    ],
    a4WriterWait: [
      { a4WriteId: 2, workerPid: 7, waitMs: 9 },
      { a4WriteId: 4, kind: 'observation', waitMs: 14 },
      { a4WriteId: 5, kind: 'finish', waitMs: 84 },
    ],
    postgres: {
      shortReads: 1,
      shortReadTransactions: 1,
      shortReadsSessionOnly: 1,
    },
    timelines: [
      {
        socket: {
          fetchToTcpMs: 3,
          tcpToTlsMs: 9,
          fetchToClientTlsMs: 8,
          clientTlsToHeadersMs: 2,
        },
        firstWriteAuthorization: [
          {
            outcome: 'error',
            durationMs: 5,
            code: 'LEASE_CONFLICT',
            causeCode: '55P03',
            retryReason: 'authority-retry-budget',
            retryMonoMs: 47,
          },
          {
            outcome: 'end',
            guardOutcome: 'passed',
            durationMs: 14,
            authorizationToReleaseMs: 8,
            releaseToGuardMs: 3,
            guardToSettlementMs: 3,
          },
        ],
      },
    ],
  });
  expect(
    read(wire, [
      ...worker,
      { ...offer, phase: 'start', atMonoMs: 13, workerPid: 7 },
    ])?.a4InboxOfferSplit,
  ).toBeUndefined();
  const arm = sample.a4.commits[1]!;
  const originalArm = arm.atEpochMs;
  arm.atEpochMs = 1012.4;
  expect(read()?.a4InboxOfferSplit?.armToOfferBoundsMs?.lower).toBe(0);
  expect(read()?.a4InboxOfferSplit?.armToOfferBoundsMs?.upper).toBeCloseTo(0.6);
  arm.atEpochMs = originalArm;
  provider.reused = true;
  wire[1] = { ...wire[1]!, clientReused: true };
  const socket = read()?.timelines[0]?.socket;
  expect(socket?.tcpAcceptedMonoMs).toBe(33);
  expect(socket?.tcpToTlsMs).toBeUndefined();
  expect(socket?.fetchToClientTlsMs).toBeUndefined();

  const failedSettlement = worker.map((row) =>
    row.stage === 'gateway.first_write_authorization' &&
    'authorizationId' in row &&
    row.authorizationId === 2 &&
    row.phase === 'end'
      ? { ...row, phase: 'error', code: 'LEASE_CONFLICT' }
      : row,
  );
  expect(
    read(wire, failedSettlement)?.timelines[0]?.firstWriteAuthorization[1],
  ).toMatchObject({
    guardOutcome: 'passed',
    outcome: 'error',
    guardToSettlementMs: 3,
  });

  sample.provider = [];
  expect(
    read(
      [
        wire[0]!,
        {
          ...wire[1]!,
          stage: 'provider.socket_bound',
          clientReused: false,
          peerKey: 'test-peer',
        },
        { ...wire[2]!, stage: 'provider.fetch_rejected', atMonoMs: 70 },
      ],
      failedSettlement.map((row) =>
        row.stage === 'gateway.first_write_authorization' &&
        'authorizationId' in row &&
        row.authorizationId === 2 &&
        row.phase === 'guard'
          ? { ...row, phase: 'guard-error', code: 'AUTHORIZATION_DENIED' }
          : row,
      ),
    )?.timelines[0],
  ).toMatchObject({
    socket: {
      clientReused: false,
      clientTlsReadyMonoMs: 38,
      fetchToClientTlsMs: 8,
      peerKey: 'test-peer',
    },
    firstWriteAuthorization: [
      { outcome: 'error' },
      {
        outcome: 'error',
        guardOutcome: 'error',
        guardCode: 'AUTHORIZATION_DENIED',
        releasedMonoMs: 59,
        endedMonoMs: 65,
      },
    ],
  });
});

it('correlates failure and transfer by exact proofs when traces overlap in time', () => {
  const sample = run('allrice', 0, 60);
  const browser = sample.browser!;
  browser.nativeTerminalElapsedMs = 220;
  sample.sessionKey = 'observed-session';
  const provider = sample.provider[0]!;
  provider.firstResponseBodyMonoMs = 90;
  provider.firstDeltaMonoMs = 110;
  provider.eofMonoMs = 160;
  const key = 'e'.repeat(24);
  const referenceRequestKey = 'a'.repeat(24);
  const request = sample.requestKey!;
  const event = (stage: string, atMonoMs: number) => ({
    stage,
    atMonoMs,
    workerPid: 123,
    nativeCallKey: 'call-1',
    referenceKey: key,
    referenceAttemptKey: 'attempt-1',
  });
  const input = [
    event('host.reference_enter', 9.2),
    { ...event('worker.reference_selected', 9.5), referenceRequestKey },
    { ...event('worker.native_call_bound', 10), requestKey: request },
    { ...event('worker.reference_issued', 22), requestKey: request },
    {
      ...event('worker.failure', 23),
      requestKey: request,
      checkpoint: 'egress_authorization',
      errorType: 'TimeoutError',
    },
    {
      ...event('worker.failure', 24),
      nativeCallKey: 'unrelated',
      checkpoint: 'memory-context',
      code: 'TIMEOUT',
    },
    event('worker.stream_fetch', 30),
    { ...event('gateway.seal_branch', 31), kind: 'prepared' },
    {
      ...event('gateway.timing', 38),
      kind: 'seal-reader',
      durationMs: 7,
      ok: true,
    },
    {
      ...event('gateway.timing', 39),
      nativeCallKey: 'unrelated',
      kind: 'seal-reader',
      durationMs: 1,
      ok: true,
    },
    { ...event('worker.first_frame', 120), kind: 'text-delta' },
    event('worker.terminal_join', 170),
  ];
  browser.actionEpochMs = 1000;
  browser.firstTextMs = 150;
  const clock = new Map([
    [
      'allrice:' + sample.trace,
      { hostEpochMs: 1000, hostMonoMs: 0, uncertaintyMs: 1 },
    ],
  ]);
  const wire = [
    { stage: 'guest.inbox.accepted', requestId: request, atMonoMs: 9 },
    {
      stage: 'provider.fetch_started',
      engine: 'allrice' as const,
      trace: sample.trace,
      nativeCallKey: 'call-1',
      wire: provider.wire,
      atMonoMs: 40,
    },
    {
      stage: 'provider.first_body_write',
      engine: 'allrice' as const,
      trace: sample.trace,
      nativeCallKey: 'call-1',
      wire: provider.wire,
      atMonoMs: 80,
    },
  ];
  const guest = guestEvents(
    [
      {
        stage: 'guest.reference_send',
        referenceRequestKey,
        atGuestMonoMs: 80,
      },
      {
        stage: 'guest.reference_recv',
        referenceRequestKey,
        atGuestMonoMs: 96,
      },
      { stage: 'guest.stream_fetch', referenceKey: key, atGuestMonoMs: 100 },
      {
        stage: 'guest.frame',
        kind: 'text-delta',
        referenceKey: key,
        atGuestMonoMs: 205,
      },
    ]
      .map((row) => JSON.stringify(row) + '\n')
      .join(''),
  );
  const result = segmentedTraces([sample], wire, input, guest, [], clock);
  expect(traceSummary(result, 'heavy')).toContain(
    '| prepared | seal-reader | 1 / 1 | 7.000 / 7.000 |',
  );
  expect(result.rows[0]?.failures).toMatchObject([
    { checkpoint: 'egress_authorization' },
  ]);
  expect(result.rows[0]?.timelines).toMatchObject([
    {
      complete: true,
      clickToAckMs: 9,
      ackToFetchMs: 31,
      fetchToFirstBodyWriteMs: 40,
      eofToTerminalJoinMs: 10,
    },
  ]);
  const withoutHostEnter = input.filter(
    (event) => event.stage !== 'host.reference_enter',
  );
  const withoutGuestSend = guest.filter(
    (event) => event.stage !== 'guest.reference_send',
  );
  const duplicateGuestSend = [...guest, guest[0]!];
  for (const [workerProof, guestProof] of [
    [withoutHostEnter, guest],
    [input, withoutGuestSend],
    [input, duplicateGuestSend],
  ] as const) {
    const incomplete = segmentedTraces(
      [sample],
      wire,
      workerProof,
      guestProof,
      [],
      clock,
    );
    expect(incomplete.coverage.allrice.complete).toBe(0);
    expect(incomplete.rows[0]?.timelines[0]).toMatchObject({
      complete: false,
      ackToFetchMs: 31,
      eofToTerminalJoinMs: 10,
    });
  }
  expect(result.unboundFailures).toMatchObject([
    { checkpoint: 'memory-context', code: 'TIMEOUT' },
  ]);
  const partial = segmentedTraces(
    [{ ...sample, status: 'failed', provider: [] }],
    wire.slice(0, 2),
    [
      ...input,
      {
        ...event('worker.failure', 26),
        nativeCallKey: undefined,
        checkpoint: 'stream_reference',
      },
    ],
    [],
    [],
    clock,
  );
  expect(partial.rows[0]?.timelines[0]).toMatchObject({
    complete: false,
    ackToFetchMs: 31,
    nativeCallKey: 'call-1',
    firstBodyWriteMonoMs: undefined,
  });
  expect(
    partial.rows[0]?.failures.some(
      (failure) => failure.checkpoint === 'stream_reference',
    ),
  ).toBe(true);
  const wrong = segmentedTraces(
    [sample],
    wire.map((row) =>
      row.stage === 'provider.fetch_started'
        ? { ...row, nativeCallKey: 'different-call' }
        : row,
    ),
    input,
    guest,
    [],
    clock,
  );
  expect(wrong.rows[0]?.timelines[0]).toMatchObject({
    fetchMonoMs: 40,
    linked: false,
    ackToFetchMs: undefined,
    firstDeltaToBrowserMs: undefined,
  });
  const mixed = segmentedTraces(
    [sample],
    [
      ...wire,
      {
        ...wire[1]!,
        wire: 'early-foreign',
        nativeCallKey: 'foreign',
        atMonoMs: 22,
      },
    ],
    input,
    guest,
    [],
    clock,
  );
  expect(
    mixed.rows[0]?.timelines.map((row) => [row.leg, row.ackToFetchMs]),
  ).toEqual([
    [undefined, undefined],
    [1, 31],
  ]);
  const retry = { ...provider, wire: 'retry-wire' };
  const retried = segmentedTraces(
    [{ ...sample, status: 'failed', provider: [provider, retry] }],
    [
      ...wire,
      ...wire.slice(1).map((event) => ({
        ...event,
        wire: retry.wire,
        atMonoMs: event.atMonoMs + 80,
      })),
    ],
    input,
    guest,
    [],
    clock,
  );
  expect(
    retried.rows[0]?.timelines.map((timeline) => ({
      ack: timeline.ackToFetchMs,
      paint: timeline.firstDeltaToBrowserMs,
      terminal: timeline.eofToNativeTerminalBrowserMs,
    })),
  ).toEqual([
    { ack: 31, paint: undefined, terminal: undefined },
    { ack: undefined, paint: undefined, terminal: undefined },
  ]);
  const preWrite = {
    ...wire[1]!,
    wire: 'pre-write',
    atMonoMs: 25,
  };
  const rejected = {
    ...preWrite,
    stage: 'provider.fetch_rejected',
    atMonoMs: 34,
  };
  const survivingBrowser = { ...browser, finishedMs: undefined };
  const bufferedWrite = {
    ...preWrite,
    stage: 'provider.first_body_write',
    atMonoMs: 27,
  };
  for (const maybeWrite of [[], [bufferedWrite]]) {
    const surviving = segmentedTraces(
      [{ ...sample, status: 'failed', browser: survivingBrowser }],
      [...wire, preWrite, ...maybeWrite, rejected],
      input,
      guest,
      [],
      clock,
    );
    expect(surviving.rows[0]?.timelines).toMatchObject([
      {
        wire: preWrite.wire,
        ackToFetchMs: 16,
        fetchToFirstBodyWriteMs: maybeWrite.length ? 2 : undefined,
        guest: undefined,
        eofToTerminalJoinMs: undefined,
      },
      {
        wire: provider.wire,
        firstDeltaToBrowserMs: 40,
        guest: expect.objectContaining({ workerToGuestMs: expect.anything() }),
        eofToNativeTerminalBrowserMs: 60,
      },
    ]);
  }
  const previousCall = 'previous-call';
  const previousEvents = [
    ...input,
    {
      ...event('worker.native_call_bound', 13),
      nativeCallKey: previousCall,
      requestKey: request,
    },
    {
      ...event('worker.reference_issued', 17),
      nativeCallKey: previousCall,
      requestKey: request,
    },
  ];
  const rawRetry = [
    { ...preWrite, nativeCallKey: previousCall },
    { ...rejected, nativeCallKey: previousCall },
  ];
  for (const receipts of [[], [provider]]) {
    const attempts = segmentedTraces(
      [{ ...sample, status: 'failed', provider: receipts }],
      [
        ...rawRetry,
        ...wire.filter(
          (entry) =>
            receipts.length || entry.stage !== 'provider.first_body_write',
        ),
      ],
      previousEvents,
      guest,
      [],
      clock,
    );
    expect(
      attempts.rows[0]?.timelines.map((timeline) => timeline.ackToFetchMs),
    ).toEqual([16, undefined]);
  }
  const visibleBeforeDisconnect = segmentedTraces(
    [
      {
        ...sample,
        status: 'failed',
        browser: { ...browser, nativeTerminalElapsedMs: undefined },
        provider: [
          { ...provider, status: 'interrupted', eofMonoMs: undefined },
        ],
      },
    ],
    wire,
    input,
    guest,
    [],
    clock,
  );
  expect(visibleBeforeDisconnect.rows[0]?.timelines[0]).toMatchObject({
    firstDeltaToBrowserMs: 40,
    eofToNativeTerminalBrowserMs: undefined,
    complete: false,
  });
  provider.deltaKind = 'tool';
  sample.scenario = 'schedule-create';
  sample.schedule = {
    receipt: { ...scheduledRecord(), elapsedMs: 150, toolCallId: 'foreign' },
  };
  expect(
    segmentedTraces([sample], wire, input, guest, [], clock).rows[0]
      ?.timelines[0]?.firstDeltaToBrowserMs,
  ).toBeUndefined();
  expect(
    segmentedTraces([sample], wire, input, guest, [], clock).rows[0]
      ?.timelines[0]?.eofToNativeTerminalBrowserMs,
  ).toBeUndefined();
  const beforeFetch = segmentedTraces(
    [{ ...sample, provider: [], status: 'failed' }],
    [wire[0]!],
    input,
    [],
    [],
    clock,
  );
  expect(traceSummary(beforeFetch, 'heavy')).toContain(
    '| 点击 → ACK | 0 · — / — | 1 · 9.000 / 9.000 |',
  );
  expect(
    segmentedTraces([sample], wire, input, [], [], clock).rows[0]?.timelines[0]
      ?.complete,
  ).toBe(false);
});

it('records only the safe lock timing and pid from the isolated PostgreSQL log', () => {
  expect(
    pgLockEvents(
      '3dd1|102|bench|allrice-worker|2026-12-04 12:00:00.000 UTC|LOG:  process 102 acquired ShareLock on transaction 33 after 1562.145 ms\n' +
        '3dd1|102|other|allrice-worker|2026-12-04 12:00:00.000 UTC|LOG:  process 102 still waiting for ShareLock on transaction 33 after 1000.012 ms\n',
      'bench',
    ),
  ).toEqual([
    {
      backendPid: 102,
      atEpochMs: Date.parse('2026-12-04T12:00:00.000Z'),
      waitedMs: 1562.145,
      acquired: true,
    },
  ]);
});

it('retains a lock matched to unscoped background SQL among unassigned locks', () => {
  const background = {
    stage: 'pg.sql_ready',
    atMonoMs: 400,
    startedMonoMs: 100,
    workerPid: 3,
    backendPid: 7,
  };
  const lock = {
    backendPid: 7,
    atEpochMs: 1200,
    waitedMs: 1400,
    acquired: true,
  };
  const clock = new Map([
    ['run', { hostEpochMs: 1000, hostMonoMs: 0, uncertaintyMs: 1 }],
  ]);
  const result = segmentedTraces(
    [run('allrice', 0, 100)],
    [],
    [background],
    [],
    [lock],
    clock,
  );
  expect(result.unmappedLocks).toEqual([lock]);
});
