import { createHash, randomUUID } from 'node:crypto';
import { IncomingMessage, ServerResponse } from 'node:http';
import { Socket } from 'node:net';
import type { DEntryAccountHostKey, RequestContext } from '@allrice/contracts';
import * as database from '@allrice/database';
import * as subagents from '@allrice/database/subagent-plugin';
import * as teams from '@allrice/database/team-task-plugin';
import { accountRootModelRoutingProof } from '@allrice/model-gateway';
import { PersonVmError, PostgresPersonVmStore } from '@allrice/person-vm';
import { deferred } from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { AccountAuthorityLeaseBusy } from '../../d-entry/account-stream-authority.js';
import type { BusinessTransaction } from '../../person-vm/production-dentry-business.js';
import * as nativeWeb from '../owner.js';
import type { NativeWebOwner } from '../owner.js';
import { createAccountHostSupervisor } from '../account-host-supervisor.js';
import { accountModelSyncCapability } from '../account-capabilities/model-wire.js';
import { accountTurnPreparationCapability } from '../account-capabilities/turn-context-wire.js';
import { accountGuestProviderProof } from '../account-terminal-provider.js';
import { accountEmployeeToolPromptProof } from '../account-employee-tool-guard.js';
import { accountTeamHistoryExclusionLimit } from '../account-capabilities/team-lease-wire.js';
import { createAccountHostCapabilityHandler } from './capabilities.js';
import { createAccountHostInbox } from './inbox.js';
import { createAccountHostLifecycle } from './lifecycle.js';
import { createAccountHostNative } from './native.js';
import {
  createAccountHostReverseService,
  type AccountHostReverseCall,
} from './reverse-envelope.js';
import type { AccountHostInput, AccountHostUploads, Entry } from './state.js';
import {
  noteAccountTeamHistoryRevoked,
  noteAccountTeamReturnVerified,
  notifyAccountToolGrantTaskWake,
  readAccountToolLease,
  streamAccountToolGrants,
  touchAccountToolGrants,
} from './team-lease.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function entry(previous?: DEntryAccountHostKey): Entry {
  const host = {
    organizationId: previous?.organizationId ?? randomUUID(),
    personId: previous?.personId ?? randomUUID(),
    vmId: previous?.vmId ?? randomUUID(),
    instanceId: previous?.instanceId ?? randomUUID(),
    leaseEpoch: (previous?.leaseEpoch ?? 0) + 1,
    generation: randomUUID(),
  };
  return {
    host,
    secret: 'a'.repeat(64),
    launch: {} as Entry['launch'],
    web: {} as Entry['web'],
    profiles: new Map(),
    stop: new AbortController(),
    job: {
      binding: host,
      jobId: randomUUID(),
      wait: vi.fn(),
      cancelAndWait: vi.fn(),
    },
  };
}

it('reports a Guest metadata receipt awaiting projection as active work', async () => {
  const current = entry();
  const signal = current.stop.signal;
  const entries = new Map([[current.host.personId, current]]);
  const input = {} as AccountHostInput;
  const native = createAccountHostNative(input, entries);
  const pending = vi.spyOn(native, 'antActivity');
  const owner = {
    revoked: signal,
    readNativeActivity: vi.fn(async () => ({
      complete: true,
      work: new Set(),
    })),
  } as unknown as NativeWebOwner;
  current.owner = owner;
  const guest = createAccountHostInbox(input, entries, native).guestControl(
    current,
    current.job!,
    owner,
  );
  pending.mockResolvedValueOnce({
    busy: false,
    revision: 0,
    metadataPending: true,
  });
  await expect(guest.activity(signal)).resolves.toMatchObject({
    state: 'known',
    activeJobs: 1,
  });
  pending.mockResolvedValueOnce({
    busy: false,
    revision: 0,
    metadataPending: false,
  });
  await expect(guest.activity(signal)).resolves.toMatchObject({
    state: 'known',
    activeJobs: 0,
  });
});

it('passes delegated root authorization through to the Guest write boundary', async () => {
  const current = entry();
  const signal = current.stop.signal;
  const entries = new Map([[current.host.personId, current]]);
  const input = {} as AccountHostInput;
  const native = createAccountHostNative(input, entries);
  const request = {
    sessionId: randomUUID(),
    workspaceId: randomUUID(),
    agentPreset: 'employee-preset',
  };
  const write = vi.fn();
  const owner = {
    revoked: signal,
    async readAccountControl(
      _secret,
      body,
      _check,
      _active,
      _beforeSend,
      authorizeSend,
    ) {
      expect(JSON.parse(body)).toEqual({
        generation: current.host.generation,
        command: 'create-session',
        args: request,
      });
      if (!authorizeSend) throw Error('Missing delegated write authorization');
      await authorizeSend(write);
      return {
        value: {
          sessionId: request.sessionId,
          agentPreset: request.agentPreset,
        },
      };
    },
  } satisfies Pick<NativeWebOwner, 'revoked' | 'readAccountControl'>;
  const { sessions } = createAccountHostInbox(
    input,
    entries,
    native,
  ).guestControl(current, current.job!, owner as NativeWebOwner);
  const revoked = new Error('sender revoked before native write');
  await expect(
    sessions.createAuthorized!(request, signal, async () => {
      throw revoked;
    }),
  ).rejects.toBe(revoked);
  expect(write).not.toHaveBeenCalled();
  await expect(
    sessions.createAuthorized!(request, signal, async (send) => send()),
  ).resolves.toMatchObject({
    sessionId: request.sessionId,
  });
  expect(write).toHaveBeenCalledOnce();
});

it.each([true, false])(
  'reads only the original metadata receipt after a post-dispatch 503 (confirmed = %s)',
  async (confirmed) => {
    const current = entry();
    const signal = current.stop.signal;
    const entries = new Map([[current.host.personId, current]]);
    const input = {} as AccountHostInput;
    const native = createAccountHostNative(input, entries);
    const inbox = createAccountHostInbox(input, entries, native);
    const commands: {
      command: string;
      args: { id: string; operationId: string };
    }[] = [];
    const checkWrite = vi.fn(async () => {});
    const lost = new PersonVmError('PROVIDER_FAILED', {
      cause: Object.assign(Error('unavailable after dispatch'), {
        name: 'NativeAccountControlHttpError',
        status: 503,
      }),
    });
    const readAccountControl: NativeWebOwner['readAccountControl'] = async (
      _secret,
      body,
      check,
      active,
      beforeSend,
    ) => {
      await check(active);
      beforeSend?.();
      const request = JSON.parse(body);
      commands.push(request);
      if (request.command === 'metadata-write') throw lost;
      if (request.command === 'metadata-ack') return { value: null };
      expect(request.command).toBe('metadata-receipt');
      expect(request.args).toEqual({
        id: 'root',
        operationId: commands[0]?.args.operationId,
      });
      await check(active);
      return {
        value: confirmed
          ? { state: 'written', value: { archived: true } }
          : { state: 'missing' },
      };
    };
    const owner = { revoked: signal, readAccountControl } as NativeWebOwner;
    current.owner = owner;
    const { history } = inbox.guestControl(current, current.job!, owner);
    const write = history!.archive('root', true, false, signal, checkWrite);
    if (confirmed)
      await expect(write).resolves.toMatchObject({
        archived: true,
        acknowledge: expect.any(Function),
      });
    else await expect(write).rejects.toBe(lost);
    expect(commands.map(({ command }) => command)).toEqual([
      'metadata-write',
      'metadata-receipt',
    ]);
    expect(checkWrite).toHaveBeenCalledOnce();
    if (confirmed) {
      await (await write).acknowledge?.();
      expect(commands.at(-1)).toMatchObject({
        command: 'metadata-ack',
        args: commands[1]?.args,
      });
    }
  },
);

it('keeps a canceled lease read in its root slot until the pool operation settles', async () => {
  const host = entry();
  const id = randomUUID();
  const first = new AbortController();
  const queued = deferred<void>();
  const initial = readAccountToolLease(
    host,
    id,
    first.signal,
    () => queued.promise,
  );
  const lost = Error('fixture subscriber disconnected');
  first.abort(lost);
  await expect(initial).rejects.toBe(lost);

  const followup = vi.fn(async () => 'ready');
  const current = new AbortController().signal;
  await expect(
    readAccountToolLease(host, id, current, followup),
  ).rejects.toBeInstanceOf(AccountAuthorityLeaseBusy);
  expect(followup).not.toHaveBeenCalled();
  queued.resolve();
  await queued.promise;
  await expect(readAccountToolLease(host, id, current, followup)).resolves.toBe(
    'ready',
  );
  expect(followup).toHaveBeenCalledOnce();
});

it('does not start a Host short read after cancellation races a busy VM read', async () => {
  const current = entry();
  const vm = {
    ...current.host,
    phase: 'running',
    diskRetained: true,
    nativeCreated: true,
    leaseOwner: 'fixture-lease-holder',
    leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    egressReceipt: {},
  };
  const pending = deferred<typeof vm>();
  const readHost = vi.fn();
  const proofRead = vi.spyOn(PostgresPersonVmStore, 'withProofReadSignal');
  const input = {
    vmStore: { read: () => pending.promise },
    store: { read: readHost },
  } as unknown as AccountHostInput;
  const native = createAccountHostNative(
    input,
    new Map([[current.host.personId, current]]),
  );
  const active = new AbortController();
  const canceled = Error('the workbench document closed');
  const checking = native.assertExact(
    current,
    active.signal,
    false,
    undefined,
    {
      shortRead: true,
    },
  );

  pending.resolve(vm);
  active.abort(canceled);

  await expect(checking).rejects.toBe(canceled);
  expect(proofRead).not.toHaveBeenCalled();
  expect(readHost).not.toHaveBeenCalled();
});

it('revokes the default Guest proof while its shared VM reader is waiting', async () => {
  const current = entry();
  const started = deferred<AbortSignal>();
  const finished = deferred<null>();
  const readHost = vi.fn();
  const native = createAccountHostNative(
    {
      vmStore: {
        read(_personId: string, active: AbortSignal) {
          started.resolve(active);
          return finished.promise;
        },
      },
      store: { read: readHost },
    } as unknown as AccountHostInput,
    new Map([[current.host.personId, current]]),
  );
  const caller = new AbortController();
  const owner: Pick<NativeWebOwner, 'revoked' | 'readAccountControl'> = {
    revoked: caller.signal,
    async readAccountControl(_secret, _body, check, active) {
      await check(active);
      throw Error('Guest should not be reached');
    },
  };
  const pending = native.call(
    current,
    'read-title',
    {},
    caller.signal,
    owner as NativeWebOwner,
  );
  const reason = Error('Host generation retired');
  try {
    const active = await started.promise;
    current.stop.abort(reason);
    expect(active.reason).toBe(reason);
    expect(caller.signal.aborted).toBe(false);
    await expect(pending).rejects.toBe(reason);
    expect(readHost).not.toHaveBeenCalled();
  } finally {
    finished.resolve(null);
    caller.abort();
    await pending.catch(() => {});
  }
});

it('keeps a nested dedicated read owner active after its parent settles', async () => {
  const personId = randomUUID();
  const signal = new AbortController().signal;
  const resume = deferred<void>();
  let child!: Promise<void>;
  await PostgresPersonVmStore.withDedicatedReads(async () => {
    child = PostgresPersonVmStore.withDedicatedReads(async () => {
      await resume.promise;
      await PostgresPersonVmStore.withProofReadSignal(
        personId,
        signal,
        async () => {
          expect(
            PostgresPersonVmStore.proofReadSignalFor(personId),
          ).toBeUndefined();
        },
      );
    });
  });
  resume.resolve();
  await child;
  await PostgresPersonVmStore.withProofReadSignal(
    personId,
    signal,
    async () => {
      expect(PostgresPersonVmStore.proofReadSignalFor(personId)?.aborted).toBe(
        false,
      );
    },
  );
});

it('cleans up just the old entry when its confirmed job join returns after replacement', async () => {
  const old = entry();
  const replacement = entry(old.host);
  const entries = new Map([[old.host.personId, old]]);
  const uploads: AccountHostUploads = new Map();
  const input = {
    configuration: { cleanupTimeoutMs: 1000 },
  } as AccountHostInput;
  const native = createAccountHostNative(input, entries);
  const inbox = createAccountHostInbox(input, entries, native);
  const { control } = createAccountHostLifecycle(
    input,
    entries,
    uploads,
    native,
    inbox,
  );
  const signal = new AbortController().signal;
  let joined!: () => void;
  let started!: () => void;
  const startedJoining = new Promise<void>((resolve) => {
    started = resolve;
  });
  const join = new Promise<void>((resolve) => {
    joined = resolve;
  });
  const retireAfterConfirmedJobExit = vi.fn(() => {
    started();
    return join;
  });
  old.owner = { retireAfterConfirmedJobExit } as unknown as NativeWebOwner;

  const context: RequestContext = {
    requestId: randomUUID(),
    sessionId: randomUUID(),
    actor: { type: 'user', id: old.host.personId },
    organizationId: old.host.organizationId,
    workspaceId: null,
    memberships: [],
    authenticatedAt: new Date().toISOString(),
  };
  const grant = {
    sessionId: 'native-root',
    context,
    lifetime: signal,
    settling: false,
  };
  uploads.set('original', { ...grant, entry: old });
  const retiring = control.retireAfterJobJoin!(
    old.host,
    old.job!.jobId,
    signal,
  );
  await startedJoining;
  expect(old.stop.signal.aborted).toBe(true);
  expect(old.exactStop?.signal.aborted).toBe(true);
  entries.set(old.host.personId, replacement);
  uploads.set('replacement', { ...grant, entry: replacement });

  joined();
  await retiring;
  expect(retireAfterConfirmedJobExit).toHaveBeenCalledExactlyOnceWith(
    old.host,
    old.job!.jobId,
    signal,
  );
  expect(entries.get(old.host.personId)).toBe(replacement);
  expect(replacement.stop.signal.aborted).toBe(false);
  expect(uploads.has('original')).toBe(false);
  expect(uploads.get('replacement')?.entry).toBe(replacement);
});

it('joins exact Guest retirement when its proof arrives during a failed shutdown', async () => {
  const current = entry();
  const entries = new Map([[current.host.personId, current]]);
  const input = {
    configuration: { cleanupTimeoutMs: 2000 },
  } as AccountHostInput;
  const native = createAccountHostNative(input, entries);
  const lifecycle = createAccountHostLifecycle(
    input,
    entries,
    new Map(),
    native,
    createAccountHostInbox(input, entries, native),
  );
  const entering = deferred(),
    joining = deferred();
  const close = vi.fn(async () => {
    entering.resolve();
    await joining.promise;
    throw Error('ordinary close has no Guest join');
  });
  const retireAfterNativeStop = vi.fn(async () => {});
  current.owner = {
    close,
    retireAfterNativeStop,
    retireAfterJobExit: () => undefined,
    releasedAccountCarrier: () => false,
  } as unknown as NativeWebOwner;
  const first = lifecycle.close();
  const failed = expect(first).rejects.toMatchObject({
    message: 'D_ENTRY_ACCOUNT_GUEST_CONTROL_UNJOINED',
  });
  await entering.promise;
  await lifecycle.control.retireAfterPhysicalStop(
    { ...current.host, instanceId: randomUUID() },
    AbortSignal.timeout(2000),
  );
  expect(retireAfterNativeStop).not.toHaveBeenCalled();
  const exact = lifecycle.control.retireAfterPhysicalStop(
    current.host,
    AbortSignal.timeout(2000),
  );
  joining.resolve();
  await failed;
  await exact;
  await expect(lifecycle.close()).resolves.toBeUndefined();
  expect(retireAfterNativeStop).toHaveBeenCalledExactlyOnceWith(
    current.host,
    expect.any(AbortSignal),
  );
  expect(close).toHaveBeenCalledOnce();
  expect(entries.has(current.host.personId)).toBe(false);
});

it('withholds the recovered Host until its mismatched picker job has joined', async () => {
  const { host, secret, job: previous } = entry();
  const signal = AbortSignal.timeout(3000);
  const joined = deferred<{ exitCode: number; timedOut: boolean }>();
  const stopStarted = deferred<void>();
  const job = {
    ...previous!,
    cancelAndWait: vi.fn(() => {
      stopStarted.resolve();
      return joined.promise;
    }),
  };
  const origin = 'http://127.0.0.1:40831/';
  const capability = 'fixture';
  const installed = {
    origin,
    capability,
    provider: 'openai-codex',
    model: 'sol',
    modelInfo: { provider: 'openai-codex', id: 'sol', name: 'Sol' },
    accountModelSelection: { connectionId: randomUUID() },
    scoped: { rules: [], models: [] },
  };
  const adapterId = 'b'.repeat(64);
  const owner = {
    revoked: signal,
    jobExited: signal,
    rootModelRouting: accountRootModelRoutingProof(installed, true),
    managedStreamCarrier: {
      adapterId,
      carrier: randomUUID(),
      version: 2,
      worker: randomUUID(),
      offer: 'c'.repeat(43),
      jobId: job.jobId,
      host,
    },
    releaseUnpublishedAccountCarrier: vi.fn(),
  } as unknown as NativeWebOwner;
  vi.spyOn(nativeWeb, 'openNativeWebOwner').mockResolvedValue(owner);
  vi.spyOn(database, 'getDatabase').mockReturnValue({
    begin: (read: (tx: object) => Promise<unknown>) => read({}),
  } as unknown as ReturnType<typeof database.getDatabase>);
  vi.spyOn(database, 'readCurrentPersonVmWakeRoster').mockResolvedValue({
    personId: host.personId,
    organizationId: host.organizationId,
    entries: [],
    digest: '',
  });
  const replacement = { ...host, generation: randomUUID() };
  const replacementJob = randomUUID();
  const record: database.DEntryAccountHostRecord = {
    key: host,
    phase: 'running',
    jobId: job.jobId,
    stopReason: null,
    stopId: null,
    stopFreezeOwner: null,
    stopDispatched: false,
    lastActivityAt: new Date(),
  };
  const confirmStopped = vi.fn(async () => true);
  const store = {
    reserve: vi
      .fn<AccountHostInput['store']['reserve']>()
      .mockResolvedValueOnce({ kind: 'existing', record })
      .mockResolvedValueOnce({
        kind: 'launch',
        record: { ...record, key: replacement, phase: 'starting', jobId: null },
      }),
    confirmStopped,
    registerJob: vi.fn(),
    readRecoveryCandidates: vi.fn(async () => []),
    publishReady: vi.fn(),
  } as unknown as AccountHostInput['store'];
  const input = {
    store,
    lifetime: signal,
    native: {
      openAccountWebGuest: async () => ({
        receipt: {
          slots: [{ hostPort: 40831, guestPort: 40831 }],
          endpoints: [],
        },
        readRetainedControl: async () => ({
          host,
          egressOrigin: origin,
          egressDigest: createHash('sha256').update(capability).digest('hex'),
          secret,
          nonce: randomUUID(),
          modelAdapterId: adapterId,
          modelSelection: true,
          origin,
        }),
      }),
    },
    readEgress: async () => ({ origin, capability }),
    prepareGuestModelAdapter: async () => ({
      ...installed,
      scoped: {
        ...installed.scoped,
        rules: [
          {
            provider: installed.provider,
            model: installed.model,
            sessionId: randomUUID(),
          },
        ],
      },
    }),
    configuration: { startupTimeoutMs: 3000 },
  } as unknown as AccountHostInput;
  const entries = new Map<string, Entry>();
  const native = {
    ...createAccountHostNative(input, entries),
    assertOpening: vi.fn(),
    call: vi.fn(async () => ({
      host,
      providers: accountGuestProviderProof,
      toolPrompt: accountEmployeeToolPromptProof,
      modelSync: accountModelSyncCapability,
    })),
  };
  const inbox = createAccountHostInbox(input, entries, native);
  const { control } = createAccountHostLifecycle(
    input,
    entries,
    new Map(),
    native,
    inbox,
  );
  const launch = vi.fn(async () => ({
    kind: 'ready' as const,
    host: replacement,
    jobId: replacementJob,
  }));
  const onReady = vi.fn();
  const supervisor = createAccountHostSupervisor({
    store,
    lifetime: signal,
    onReady,
    process: {
      launch,
      async observe() {
        const proof = await control.recoverRetained!(
          host,
          job.jobId,
          signal,
          async () => ({
            scope: { binding: host, signal, assertCurrent: async () => {} },
            mount: '/isolated-mount',
            job,
          }),
        );
        return proof ? { kind: 'stopped', proof } : { kind: 'waiting' };
      },
      recover: vi.fn(),
      withIdleFence: vi.fn(),
    },
  });
  const open = supervisor.acquire(host, signal);
  void open.catch(() => {});
  try {
    await Promise.race([
      stopStarted.promise,
      open.then(() => {
        throw Error('Host became ready before exact job join');
      }),
    ]);
    expect(entries.get(host.personId)?.guest).toBeUndefined();
    expect(onReady).not.toHaveBeenCalled();
    expect(confirmStopped).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    joined.resolve({ exitCode: 0, timedOut: false });
    await open.catch(() => {});
  }
  await expect(open).resolves.toEqual({ kind: 'ready', host: replacement });
  expect(confirmStopped).toHaveBeenCalledExactlyOnceWith({
    kind: 'job-joined',
    host,
    jobId: job.jobId,
    receiptId: job.jobId,
  });
  expect(onReady).toHaveBeenCalledExactlyOnceWith(
    replacement,
    replacementJob,
    expect.any(AbortSignal),
  );
  expect(entries.get(host.personId)).toBeUndefined();
});

it.each([
  { command: 'read-session', pinsJob: true },
  { command: 'read-sessions', pinsJob: true },
  { command: 'read-ant-collab-grant', pinsJob: true },
  { command: 'read-subagent-grant', pinsJob: true },
  { command: 'watch-tool-grants', pinsJob: true },
  { command: 'read-model', pinsJob: true },
])(
  'opts $command into a bounded physical VM proof',
  async ({ command, pinsJob }) => {
    const current = entry();
    const rejected = Error('physical proof rejected');
    const assertExact = vi.fn().mockRejectedValue(rejected);
    const transaction = {} as BusinessTransaction;
    vi.spyOn(database, 'getDatabase').mockReturnValue(
      {} as ReturnType<typeof database.getDatabase>,
    );
    const snapshot = vi
      .spyOn(database, 'withDatabaseShortRead')
      .mockImplementation((signal, read) => read(transaction, signal));
    const dispatch = vi.fn();
    const service = createAccountHostReverseService(
      new Map([[current.host.personId, current]]),
      { assertExact },
      dispatch,
    );
    const signal = new AbortController().signal;
    const id = 'native-root';
    const request = new IncomingMessage(new Socket());
    request.headers = { 'x-allrice-account-control': current.secret };
    request.push(
      JSON.stringify({
        command,
        generation: current.host.generation,
        args: command === 'read-sessions' ? { ids: [id] } : { id },
      }),
    );
    request.push(null);

    await expect(service.resolve(request, current.host, signal)).rejects.toBe(
      rejected,
    );

    expect(assertExact).toHaveBeenCalledExactlyOnceWith(
      current,
      expect.any(AbortSignal),
      true,
      pinsJob ? current.job!.jobId : undefined,
      { transaction },
    );
    expect(snapshot).toHaveBeenCalledOnce();
    expect(dispatch).not.toHaveBeenCalled();
  },
);

it('rejects read-sessions payloads exceeding the batch cap before touching PG', async () => {
  const current = entry();
  const assertExact = vi.fn();
  const dispatch = vi.fn();
  const service = createAccountHostReverseService(
    new Map([[current.host.personId, current]]),
    { assertExact },
    dispatch,
  );
  const request = new IncomingMessage(new Socket());
  request.headers = { 'x-allrice-account-control': current.secret };
  request.push(
    JSON.stringify({
      command: 'read-sessions',
      generation: current.host.generation,
      args: { ids: Array.from({ length: 65 }, (_, i) => `session-${i}`) },
    }),
  );
  request.push(null);
  await expect(
    service.resolve(request, current.host, new AbortController().signal),
  ).rejects.toThrow();
  expect(assertExact).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});

it('resolves, verifies, and dispatches read-sessions in a single short-read transaction while returning frozenIds', async () => {
  const current = entry();
  const entries = new Map([[current.host.personId, current]]);
  const transaction = {} as BusinessTransaction;
  const assertExact = vi.fn().mockResolvedValue(undefined);
  vi.spyOn(database, 'getDatabase').mockReturnValue(
    {} as ReturnType<typeof database.getDatabase>,
  );
  const snapshot = vi
    .spyOn(database, 'withDatabaseShortRead')
    .mockImplementation((signal, read) => read(transaction, signal));
  const readActive = vi
    .spyOn(database, 'readDEntryActiveDelegationSessions')
    .mockResolvedValue({ allowedIds: ['sess-ok'], frozenIds: ['sess-frozen'] });
  const input = {} as AccountHostInput;
  const native = { ...createAccountHostNative(input, entries), assertExact };
  const dispatch = createAccountHostCapabilityHandler(
    input,
    { entries, uploads: new Map() },
    native,
    vi.fn().mockRejectedValue(new Error('Unexpected delegation')),
  );
  const service = createAccountHostReverseService(entries, native, dispatch);
  const signal = new AbortController().signal;
  const request = new IncomingMessage(new Socket());
  request.headers = { 'x-allrice-account-control': current.secret };
  request.push(
    JSON.stringify({
      command: 'read-sessions',
      generation: current.host.generation,
      args: { ids: ['sess-ok', 'sess-frozen', 'sess-denied'] },
    }),
  );
  request.push(null);

  const resolved = await service.resolve(request, current.host, signal);
  await resolved.assertCurrent(signal);
  const response = new ServerResponse(request);
  let body = '';
  vi.spyOn(response, 'end').mockImplementation(((chunk?: unknown) => {
    if (chunk) body += String(chunk);
    return response;
  }) as typeof response.end);
  await resolved.dispatch(response, signal);

  expect(response.statusCode).toBe(200);
  expect(JSON.parse(body)).toEqual({
    allowedIds: ['sess-ok'],
    frozenIds: ['sess-frozen'],
  });
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(assertExact).toHaveBeenCalledTimes(1);
  expect(readActive).toHaveBeenCalledTimes(1);

  // If the Host entry is revoked before a follow-up assertCurrent, fail closed.
  entries.delete(current.host.personId);
  await expect(resolved.assertCurrent(signal)).rejects.toThrow();
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(assertExact).toHaveBeenCalledTimes(1);
  request.socket.destroy();
});

it('keeps a reverse grant proof off the short-read queue during its Team preference write', async () => {
  const current = entry();
  const marker = { rootId: 'native-root' };
  const writes = (current.teamPreferenceWrites = new Set([marker]));
  const rejected = Error('stop after selecting the proof reader');
  const dedicated: boolean[] = [];
  const transaction = {} as BusinessTransaction;
  const source = {} as ReturnType<typeof database.getDatabase>;
  vi.spyOn(database, 'getDatabase').mockReturnValue(source);
  const normalProof = vi
    .spyOn(database, 'withDatabaseShortRead')
    .mockImplementation((active, read) => read(transaction, active));
  const reservedProof = vi.fn();
  function withDedicatedRead<T>(
    active: AbortSignal,
    read: (tx: BusinessTransaction) => Promise<T>,
  ) {
    reservedProof(active, read);
    return read(transaction);
  }
  const assertExact = vi.fn(async () => {
    dedicated.push(PostgresPersonVmStore.usesDedicatedReads() === true);
    throw rejected;
  });
  const service = createAccountHostReverseService(
    new Map([[current.host.personId, current]]),
    { assertExact, withDedicatedRead },
    vi.fn(),
  );
  const signal = new AbortController().signal;
  async function grant(id: string, forExecution?: true) {
    const request = new IncomingMessage(new Socket());
    request.headers = { 'x-allrice-account-control': current.secret };
    request.push(
      JSON.stringify({
        command: 'read-ant-collab-grant',
        generation: current.host.generation,
        args: { id, forExecution },
      }),
    );
    request.push(null);
    try {
      await expect(service.resolve(request, current.host, signal)).rejects.toBe(
        rejected,
      );
    } finally {
      request.socket.destroy();
    }
  }
  await grant(marker.rootId);
  await grant('other-root');
  await grant(marker.rootId, true);
  writes.delete(marker);
  await grant(marker.rootId);
  expect(dedicated).toEqual([true, false, false, false]);
  expect(reservedProof).toHaveBeenCalledExactlyOnceWith(
    expect.any(AbortSignal),
    expect.any(Function),
  );
  expect(normalProof).toHaveBeenCalledTimes(3);
});

it('rejects a pooled model proof when the Host is revoked while the read is pending', async () => {
  const current = entry();
  const proofStarted = deferred<AbortSignal>();
  const transaction = {} as BusinessTransaction;
  vi.spyOn(database, 'withDatabaseShortRead').mockImplementation(
    (active, read) => read(transaction, active),
  );
  const proofFinished = deferred<void>();
  const assertExact = async (_entry: Entry, checking: AbortSignal) => {
    proofStarted.resolve(checking);
    await proofFinished.promise;
  };
  const reverse = createAccountHostReverseService(
    new Map([[current.host.personId, current]]),
    { assertExact },
    vi.fn(),
  );
  const request = new IncomingMessage(new Socket());
  request.headers = { 'x-allrice-account-control': current.secret };
  request.push(
    JSON.stringify({
      command: 'read-model',
      generation: current.host.generation,
      args: { id: 'native-root' },
    }),
  );
  request.push(null);
  const caller = new AbortController();
  const rejected = Error('Host revoked during the physical read');
  const checked = reverse
    .resolve(request, current.host, caller.signal)
    .catch((error: unknown) => error);
  try {
    const checking = await Promise.race([
      proofStarted.promise,
      checked.then(() => {
        throw Error('Model proof did not start');
      }),
    ]);
    current.stop.abort(rejected);
    expect(caller.signal.aborted).toBe(false);
    expect(checking.reason).toBe(rejected);
    proofFinished.resolve(undefined);
    await expect(checked).resolves.toBe(rejected);
  } finally {
    proofFinished.resolve(undefined);
    await checked;
    request.socket.destroy();
  }
});

it('admits original finish receipts during retirement and fences writes and replaced jobs', async () => {
  const old = entry();
  const entries = new Map([[old.host.personId, old]]);
  const frozen = new AccountAuthorityLeaseBusy();
  const assertExact = vi.fn().mockRejectedValue(frozen);
  const input = {} as AccountHostInput;
  const native = { ...createAccountHostNative(input, entries), assertExact };
  const dispatch = createAccountHostCapabilityHandler(
    input,
    { entries, uploads: new Map() },
    native,
    vi.fn().mockRejectedValue(new Error('Unexpected delegation')),
  );
  const service = createAccountHostReverseService(entries, native, dispatch);
  const transaction = {} as Parameters<typeof database.finishDEntryA2Write>[0];
  const begin = vi.fn(
    async (apply: (tx: typeof transaction) => Promise<void>) => {
      await apply(transaction);
    },
  );
  vi.spyOn(database, 'getDatabase').mockReturnValue({
    begin,
  } as unknown as ReturnType<typeof database.getDatabase>);
  const finish = vi
    .spyOn(database, 'finishDEntryA2Write')
    .mockResolvedValue(undefined);
  const signal = new AbortController().signal;
  const args = { id: 'native-root', operationId: randomUUID() };
  old.stop.abort();
  function request(command: string) {
    const message = new IncomingMessage(new Socket());
    message.headers = { 'x-allrice-account-control': old.secret };
    message.push(
      Buffer.from(
        JSON.stringify({ command, generation: old.host.generation, args }),
      ),
    );
    message.push(null);
    return message;
  }

  const receipt = request('finish-a2-write');
  const resolved = await service.resolve(receipt, old.host, signal);
  await resolved.assertCurrent(signal);
  const response = new ServerResponse(receipt);
  await resolved.dispatch(response, signal);
  expect(finish).toHaveBeenCalledExactlyOnceWith(
    transaction,
    old.host,
    old.job!.jobId,
    args.id,
    args.operationId,
    undefined,
  );
  expect(response.statusCode).toBe(204);
  expect(response.writableEnded).toBe(true);

  const failed = request('finish-a2-write');
  const uncommitted = await service.resolve(failed, old.host, signal);
  const failedResponse = new ServerResponse(failed);
  const rejectedWrite = new Error('Could not write the finish receipt');
  finish.mockRejectedValueOnce(rejectedWrite);
  await expect(uncommitted.dispatch(failedResponse, signal)).rejects.toBe(
    rejectedWrite,
  );
  expect(failedResponse.headersSent).toBe(false);
  expect(failedResponse.writableEnded).toBe(false);
  expect(assertExact).not.toHaveBeenCalled();
  await expect(
    service.resolve(request('begin-a2-write'), old.host, signal),
  ).rejects.toBe(frozen);
  expect(assertExact).toHaveBeenCalledExactlyOnceWith(old, signal, true);

  old.job = { ...old.job!, jobId: randomUUID() };
  await expect(resolved.assertCurrent(signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
  const current = await service.resolve(
    request('finish-ant-collab'),
    old.host,
    signal,
  );
  entries.set(old.host.personId, entry(old.host));
  await expect(current.assertCurrent(signal)).rejects.toMatchObject({
    code: 'authorization_denied',
  });
});

it('pushes committed root grants after the feed barrier and fences a disconnected renewal', async () => {
  const owner = entry();
  const binding = {
    organizationId: owner.host.organizationId,
    personId: owner.host.personId,
    vmId: owner.host.vmId,
    workspaceId: randomUUID(),
    employeeInstanceId: randomUUID(),
    threadId: randomUUID(),
    nativeSessionId: 'native-root',
    parentNativeSessionId: null,
    nativeWorkspaceId: 'workspace',
    cwd: '/work/root',
    preset: {
      agentPreset: 'native-employee-preset',
      employeeRevision: 1,
      employeeVersionId: randomUUID(),
    },
  };
  const hold = deferred<void>();
  const throughCommit = vi
    .fn()
    .mockReturnValueOnce(hold.promise)
    .mockResolvedValue(undefined);
  const changes: (() => void)[] = [];
  const close = vi.fn();
  vi.spyOn(database, 'subscribeDEntryScopedChanges').mockImplementation(
    async (_root, _login, _signal, change) => {
      changes.push(change);
      return { close, throughCommit };
    },
  );
  let delegating: string | undefined;
  const query = vi.fn(async (strings: TemplateStringsArray) =>
    delegating &&
    strings.join('').includes('from allrice_d_entry_task_queue') &&
    strings.join('').includes("source='delegation'")
      ? [{ id: delegating, teamReturn: false }]
      : [],
  );
  const sql = Object.assign(query, {
    savepoint: async (read: (tx: typeof query) => Promise<unknown>) =>
      read(query),
  });
  const begin = vi.fn(async (read: (tx: typeof sql) => Promise<unknown>) =>
    read(sql),
  );
  vi.spyOn(database, 'getDatabase').mockReturnValue({
    begin,
  } as unknown as ReturnType<typeof database.getDatabase>);
  vi.spyOn(database, 'assertDEntryAccountHostReader').mockResolvedValue(
    undefined,
  );
  const assertOpen = vi
    .spyOn(database, 'assertDEntryA2WriteOpen')
    .mockResolvedValue(undefined);
  const epoch = randomUUID();
  const subagent = randomUUID();
  const teamRead = vi
    .spyOn(teams, 'readTeamTaskPluginGrant')
    .mockResolvedValue(epoch);
  const subagentRead = vi
    .spyOn(subagents, 'readSubagentPluginGrant')
    .mockResolvedValue(subagent);
  const response = new ServerResponse(new IncomingMessage(new Socket()));
  const write = vi.spyOn(response, 'write').mockReturnValue(true);
  const call = {
    entry: owner,
    job: owner.job!,
    id: binding.nativeSessionId,
    receivedAt: performance.now(),
    origin: { binding },
    readWithCurrentHost: <T>(
      signal: AbortSignal,
      read: (active: AbortSignal) => Promise<T>,
    ) => read(signal),
  } as AccountHostReverseCall;
  const active = new AbortController();
  const watch = streamAccountToolGrants(call, response, active.signal);
  const failure = Error('Fixture authority transaction lost its connection');
  const disconnected = deferred<never>();
  const lateMarker = deferred<void>();
  const heldWindowCommit = deferred<void>();
  void watch.catch(() => {});
  try {
    await vi.waitFor(() => expect(throughCommit).toHaveBeenCalledOnce());
    expect(begin).not.toHaveBeenCalled();
    expect(assertOpen).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    teamRead.mockResolvedValue(null);
    changes[0]!();
    expect(write).not.toHaveBeenCalled();
    hold.resolve();
    await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(assertOpen).toHaveBeenCalledWith(sql, binding, {
      pinRoot: true,
      publication: true,
      signal: expect.any(AbortSignal),
    });
    expect(JSON.parse(String(write.mock.calls[0]![0]))).toMatchObject({
      type: 'snapshot',
      generation: owner.host.generation,
      team: null,
      subagent,
      binding: { nativeSessionId: binding.nativeSessionId },
    });
    subagentRead.mockRejectedValueOnce(
      Error('Fixture subagent projection failure'),
    );
    changes[0]!();
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(2));
    const isolated = JSON.parse(String(write.mock.calls[1]![0]));
    expect(isolated).toMatchObject({ type: 'snapshot', team: null });
    expect(isolated).not.toHaveProperty('subagent');

    const realNow = performance.now.bind(performance);
    let advanceMs = 0;
    vi.spyOn(performance, 'now').mockImplementation(
      () => realNow() + advanceMs,
    );
    for (const rescan of [false, true]) {
      const taskId = randomUUID();
      delegating = taskId;
      const first = write.mock.calls.length;
      touchAccountToolGrants(owner, binding.nativeSessionId, taskId);
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(first + 1));
      expect(JSON.parse(String(write.mock.calls[first]![0]))).toMatchObject({
        type: 'snapshot',
        delegationActive: true,
        subagent: null,
      });
      if (!rescan)
        begin.mockImplementationOnce(async (read) => {
          await read(sql);
          await heldWindowCommit.promise;
        });
      advanceMs += 29_000;
      changes[0]!();
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(first + 2));
      const lastActive = JSON.parse(String(write.mock.calls[first + 1]![0]));
      expect(lastActive).toMatchObject({ type: 'snapshot' });
      expect(lastActive.expiresAt - performance.now()).toBeLessThan(1_500);
      touchAccountToolGrants(owner, binding.nativeSessionId);
      if (!rescan) heldWindowCommit.resolve();
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(first + 3));
      const extended = JSON.parse(String(write.mock.calls[first + 2]![0]));
      expect(extended).toMatchObject({ type: 'snapshot' });
      expect(extended.expiresAt - performance.now()).toBeGreaterThan(1_500);
      advanceMs += 31_000;
      changes[0]!();
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(first + 4));
      expect(JSON.parse(String(write.mock.calls[first + 3]![0]))).toEqual({
        type: 'heartbeat',
      });
      const reads = begin.mock.calls.length;
      delegating = undefined;
      notifyAccountToolGrantTaskWake(owner, randomUUID());
      await Promise.resolve();
      expect(begin).toHaveBeenCalledTimes(reads);
      notifyAccountToolGrantTaskWake(owner, rescan ? undefined : taskId);
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(first + 5));
      expect(JSON.parse(String(write.mock.calls[first + 4]![0]))).toMatchObject(
        {
          type: 'snapshot',
          delegationActive: false,
          subagent,
        },
      );
    }

    teamRead.mockResolvedValue(epoch);
    const freshRun = randomUUID();
    const overflow = write.mock.calls.length;
    for (let i = 0; i <= accountTeamHistoryExclusionLimit; i++)
      noteAccountTeamHistoryRevoked(
        owner,
        binding.nativeSessionId,
        epoch,
        'returns',
        randomUUID(),
      );
    noteAccountTeamReturnVerified(
      owner,
      binding.nativeSessionId,
      epoch,
      freshRun,
    );
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(overflow + 1));
    expect(JSON.parse(String(write.mock.calls[overflow]![0]))).toMatchObject({
      teamHistory: {
        returns: [],
        allReturns: true,
        verifiedReturns: [freshRun],
      },
    });
    noteAccountTeamHistoryRevoked(
      owner,
      binding.nativeSessionId,
      epoch,
      'returns',
      freshRun,
    );
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(overflow + 2));
    expect(
      JSON.parse(String(write.mock.calls[overflow + 1]![0])),
    ).toMatchObject({
      teamHistory: { returns: [], allReturns: true, verifiedReturns: [] },
    });

    const sent = write.mock.calls.length;
    const passes = throughCommit.mock.calls.length;
    const queuedRead = deferred<void>();
    assertOpen.mockImplementationOnce(async () => {
      queuedRead.resolve();
      await lateMarker.promise;
    });
    begin.mockImplementationOnce((read) =>
      Promise.race([read(sql), disconnected.promise]),
    );
    touchAccountToolGrants(owner, binding.nativeSessionId);
    changes[0]!();
    await queuedRead.promise;
    expect(throughCommit).toHaveBeenCalledTimes(passes + 1);
    disconnected.reject(failure);
    await expect(watch).rejects.toBe(failure);
    lateMarker.resolve();
    await Promise.resolve();
    expect(write).toHaveBeenCalledTimes(sent);
    expect(close).toHaveBeenCalledOnce();
    expect(response.writableEnded).toBe(true);
  } finally {
    active.abort(failure);
    hold.resolve();
    heldWindowCommit.resolve();
    lateMarker.resolve();
    await watch.catch(() => {});
  }
});

it('returns a settle promise from adopt() that resolves after entry.reattaching cleanup on both success and failure', async () => {
  // 1. Failure path: resolves cleanly (never rejects) AFTER .catch() sets nextAttachAt
  //    and .finally() clears entry.reattaching.
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const failing = entry();
  const failingJob = failing.job!;
  failing.job = undefined;
  const failingEntries = new Map([[failing.host.personId, failing]]);
  const lifetime = new AbortController();
  const attachGate = deferred<void>();
  const failingInput = {
    lifetime: lifetime.signal,
    configuration: { startupTimeoutMs: 5_000, cleanupTimeoutMs: 1_000 },
  } as AccountHostInput;
  const failingNative = {
    ...createAccountHostNative(failingInput, failingEntries),
    assertExact: vi.fn(async () => {
      await attachGate.promise;
      throw new Error('transient-assert-exact-failure');
    }),
  };
  const failingInbox = createAccountHostInbox(
    failingInput,
    failingEntries,
    failingNative,
  );
  const { control: failingControl } = createAccountHostLifecycle(
    failingInput,
    failingEntries,
    new Map(),
    failingNative,
    failingInbox,
  );

  const failingSettled = failingControl.adopt!(
    failing.host,
    failingJob,
    lifetime.signal,
  );
  expect(failingSettled).toBeInstanceOf(Promise);
  expect(failing.reattaching).toBe(failingSettled);

  const beforeFailure = Date.now();
  attachGate.resolve();
  await expect(failingSettled).resolves.toBeUndefined();
  expect(failing.reattaching).toBeUndefined();
  expect(failing.nextAttachAt).toBeGreaterThanOrEqual(beforeFailure + 1_000);
  expect(warn).toHaveBeenCalledOnce();

  // 2. Success path: resolves ONLY AFTER openControl sets entry.guest and .finally() clears entry.reattaching.
  const succeeding = entry();
  const succeedingJob = succeeding.job!;
  succeeding.job = undefined;
  const installedAdapter = {
    origin: 'http://127.0.0.1:41999/',
    capability: 'fixture-cap',
    provider: 'openai-codex',
    model: 'sol',
    modelInfo: { provider: 'openai-codex', id: 'sol', name: 'Sol' },
    scoped: { rules: [], models: [] },
  };
  succeeding.adapter = installedAdapter as Entry['adapter'];
  succeeding.web = {
    readNativeWebGuestAddress: async () => '127.0.0.1:41999',
    readNativeWebAuth: async () => ({ token: 'tok' }),
  } as unknown as Entry['web'];
  const ownerGate = deferred<NativeWebOwner>();
  const fakeOwner = {
    revoked: new AbortController().signal,
    jobExited: new AbortController().signal,
    legacyModelCarrier: true,
    rootModelRouting: accountRootModelRoutingProof(installedAdapter, false),
    nativeActivityRevision: () => 0,
    releaseUnpublishedAccountCarrier: vi.fn(async () => {}),
    releasedAccountCarrier: () => false,
    retireAfterJobExit: () => undefined,
    retireAfterNativeStop: vi.fn(async () => {}),
    retireAfterConfirmedJobExit: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as NativeWebOwner;
  vi.spyOn(nativeWeb, 'openNativeWebOwner').mockReturnValueOnce(
    ownerGate.promise,
  );
  const succeedingEntries = new Map([[succeeding.host.personId, succeeding]]);
  const succeedingInput = {
    lifetime: lifetime.signal,
    configuration: { startupTimeoutMs: 5_000, cleanupTimeoutMs: 1_000 },
  } as AccountHostInput;
  const succeedingNative = {
    ...createAccountHostNative(succeedingInput, succeedingEntries),
    assertExact: vi.fn(async () => {}),
    assertOpening: vi.fn(async () => {}),
    call: vi.fn(async () => ({
      host: succeeding.host,
      providers: accountGuestProviderProof,
      toolPrompt: accountEmployeeToolPromptProof,
      turnPreparation: accountTurnPreparationCapability,
    })),
  };
  const succeedingInbox = createAccountHostInbox(
    succeedingInput,
    succeedingEntries,
    succeedingNative,
  );
  const { control: succeedingControl } = createAccountHostLifecycle(
    succeedingInput,
    succeedingEntries,
    new Map(),
    succeedingNative,
    succeedingInbox,
  );

  const successSettled = succeedingControl.adopt!(
    succeeding.host,
    succeedingJob,
    lifetime.signal,
  );
  expect(successSettled).toBeInstanceOf(Promise);
  expect(succeeding.reattaching).toBe(successSettled);
  expect(succeeding.guest).toBeUndefined();

  ownerGate.resolve(fakeOwner);
  await expect(successSettled).resolves.toBeUndefined();
  expect(succeeding.reattaching).toBeUndefined();
  expect(succeeding.guest).toBeDefined();
  expect(succeeding.guest?.jobId).toBe(succeedingJob.jobId);
});
