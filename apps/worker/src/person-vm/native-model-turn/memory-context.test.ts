import { afterEach, expect, it, vi } from 'vitest';
import {
  createOwnedModelTransport,
  ModelGatewayError,
} from '@allrice/model-gateway';
import {
  FixtureStore,
  gatewayFixture,
  modelBinding,
  nativeProviderFixture,
  upstreamFixture,
} from '../../../../../packages/model-gateway/src/gateway.fixture.ts';
import type { NativeRequestObservation } from '../../native-web/prompt-observation.js';
import type {
  BusinessTransaction,
  NativeModelBusinessAdmission,
} from '../production-dentry-business.js';
import * as evidence from '../production-native-execution-evidence.js';
import { createTurnDelivery } from './delivery.js';
import type { EvidenceReceipt } from './execution-record.js';
import { createTurnMemoryContext } from './memory-context.js';
import type {
  NativeTurnCall,
  PromptOwner,
  ReadAuthorizedCall,
} from './types.js';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  try {
    for (const close of cleanup.splice(0).reverse()) await close();
  } finally {
    vi.restoreAllMocks();
  }
});

function fixture() {
  const base = modelBinding();
  const workspaceId = 'fixture-workspace';
  const call = {
    ...base,
    context: { ...base.context, workspaceId },
    native: {
      ...base.native,
      attemptId: 'attempt',
      attemptKind: 'assistant' as const,
    },
  };
  const ownerLifetime = new AbortController();
  const delivery = new AbortController();
  const scope: PromptOwner = {
    binding: call.vm,
    context: call.context,
    identity: {
      workspaceId,
      organizationId: call.vm.organizationId,
      personId: call.vm.personId,
      employeeInstanceId: call.employeeInstanceId,
      employeeVersionId: call.employeeRelease,
      employeeRevision: 1,
      threadId: call.allriceThreadRef,
    },
    runId: call.execution.runId,
    requestId: call.context.requestId,
    scopeId: call.context.requestId,
    adapterId: call.native.profile,
    sessionId: call.native.sessionId,
    root: call.native.rootSessionId,
    authorityKey: call.context.sessionId,
    revoked: ownerLifetime.signal,
    assertObserved: vi.fn(async (signal) => signal.throwIfAborted()),
    assertObservedNow: () => ownerLifetime.signal.throwIfAborted(),
    async assertCurrent(signal) {
      signal.throwIfAborted();
    },
    async assertClaimed() {},
  };
  const human = {
    occurrence: {
      requestId: scope.requestId,
      sessionId: scope.sessionId,
      scopeId: scope.scopeId,
      turn: 1,
      messageId: 'message',
    },
    kind: 'ordinary-human-message' as const,
    sequence: 1,
    digest: 'sha256:' + 'a'.repeat(64),
  };
  const toolVersions = { memory_read: 'v1', memory_remember: 'v1' };
  const receipt = {
    run: {
      runId: call.execution.runId,
      organizationId: call.vm.organizationId,
      workspaceId,
      ownerId: call.vm.personId,
    },
    origin: {
      moduleConfigRevisionRef: 'memory-revision',
      vm: call.vm,
      originalExecutionId: call.execution.executionId,
      originalRequestId: scope.requestId,
      rootSessionRef: scope.root,
      nativeOwnerRef: call.native.instanceId,
      nativeProfileRef: call.native.profile,
      human,
    },
    request: {
      executionId: call.execution.executionId,
      nativeAttemptId: call.native.attemptId,
      human,
    },
    firstIssue: true,
  } as EvidenceReceipt;
  const guest: Awaited<ReturnType<ReadAuthorizedCall>>['owner'] = {
    async readManagedModelImageFor() {
      throw Error('Unexpected image read');
    },
  };
  const entry: NativeTurnCall = {
    call,
    scope,
    revoke: () => delivery.abort(),
    revokedAt: delivery.signal,
    redeemed: true,
    route: ownerLifetime.signal,
    delivery: delivery.signal,
    account: { guest } as NativeTurnCall['account'],
    memoryEvidence: receipt,
    memoryAuthor: scope,
    delegated: false,
    prompts: [human.occurrence],
    inheritedPromptIndexes: [],
  };
  const observation: NativeRequestObservation = {
    proofState: 'adopted',
    human,
    request: null,
    memoryToolVersions: toolVersions,
  };
  const readAuthorizedCall = vi.fn<ReadAuthorizedCall>(async () => ({
    owner: guest,
    attempt: {
      id: call.native.attemptId,
      kind: call.native.attemptKind,
      recipient: 'invocation',
      observation,
    },
  }));
  const root = vi.fn(async () => ({
    executionRef: call.execution.runId,
    memoryIndexDocument: 'confirmed index',
  }));
  const bind = vi
    .spyOn(evidence, 'bindNativeMemoryExecutionRef')
    .mockResolvedValue(true);
  const calls = new Map([[call.native.callId, entry]]);
  const receipts = new Map([[call.native.attemptId, receipt]]);
  const { readMemoryIndex } = createTurnMemoryContext({
    allowsPersonalMemory: () => true,
    memory: {
      toolVersions,
      moduleConfigRevisionRef: receipt.origin.moduleConfigRevisionRef!,
      publication: { root, call: vi.fn() },
    },
    calls,
    toolRequests: new WeakMap([[scope, receipts]]),
    run: async (signal, operation) => operation(signal),
    vocational: undefined,
    readAuthorizedCall,
  });
  return {
    call,
    calls,
    entry,
    delivery,
    ownerLifetime,
    scope,
    root,
    bind,
    readAuthorizedCall,
    readMemoryIndex,
  };
}

it('consumes the live adopted attempt once, with independent checks around memory publication', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  const read = await f.readMemoryIndex.prepareSeal(
    f.call,
    signal,
    f.delivery.signal,
  );
  expect(f.readAuthorizedCall).toHaveBeenCalledOnce();
  expect(f.readAuthorizedCall).toHaveBeenCalledWith(
    f.call,
    expect.any(AbortSignal),
  );
  expect(f.root).not.toHaveBeenCalled();
  await expect(read!()).resolves.toBe('confirmed index');
  expect(f.readAuthorizedCall).toHaveBeenCalledOnce();
  expect(f.scope.assertObserved).toHaveBeenCalledTimes(2);
  expect(f.root).toHaveBeenCalledOnce();
  expect(f.bind).toHaveBeenCalledOnce();
  expect(() => read!()).toThrow('AUTHORIZATION_DENIED');
});

it.each(['owner-revoked', 'caller-canceled', 'call-retired'] as const)(
  'does not publish the sealed memory when its prepared read is %s',
  async (reason) => {
    const f = fixture();
    const caller = new AbortController();
    const read = await f.readMemoryIndex.prepareSeal(
      f.call,
      caller.signal,
      f.delivery.signal,
    );
    if (reason === 'owner-revoked') f.ownerLifetime.abort();
    if (reason === 'caller-canceled') caller.abort();
    if (reason === 'call-retired') f.calls.delete(f.call.native.callId);
    await expect(read!()).rejects.toBeDefined();
    expect(f.root).not.toHaveBeenCalled();
    expect(f.bind).not.toHaveBeenCalled();
  },
);

it('does not lend a proof to a different delivery owner', async () => {
  const f = fixture();
  const signal = new AbortController().signal;
  await expect(
    f.readMemoryIndex.prepareSeal(f.call, signal, signal),
  ).resolves.toBeUndefined();
  expect(f.readAuthorizedCall).not.toHaveBeenCalled();
  await expect(f.readMemoryIndex(f.call, signal, 'seal')).resolves.toBe(
    'confirmed index',
  );
  expect(f.readAuthorizedCall).toHaveBeenCalledOnce();
});

it.each([true, undefined] as const)(
  'does not read or dispatch an index when the certified turn has a schedule receipt (schedule-only %s)',
  async (scheduledOnly) => {
    const f = fixture();
    delete f.entry.memoryEvidence;
    const withConfirmedMemory = vi.fn((): never => {
      throw Error('Unexpected confirmed memory read');
    });
    f.entry.business = {
      withConfirmedMemory,
    } as unknown as NativeModelBusinessAdmission;
    const call = {
      ...f.call,
      native: {
        ...f.call.native,
        scheduledOnly,
        scheduledMessageIds: ['schedule-occurrence'],
      },
    };
    const signal = new AbortController().signal;
    await expect(
      f.readMemoryIndex(call, signal, 'seal'),
    ).resolves.toBeUndefined();
    const start = vi.fn();
    await expect(
      f.readMemoryIndex(call, signal, 'dispatch', {
        authority: { assertCurrent: () => signal.throwIfAborted() },
        start,
      }),
    ).rejects.toThrow('AUTHORIZATION_DENIED');
    expect(withConfirmedMemory).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  },
);

it.each(['different Guest', 'retired route'] as const)(
  'rejects the owned Gateway seal for a %s before provider dispatch',
  async (changed) => {
    const f = fixture();
    f.entry.observationStop = new AbortController();
    const read = f.readAuthorizedCall.getMockImplementation()!;
    f.readAuthorizedCall
      .mockImplementationOnce(read)
      .mockImplementationOnce(async (call, active) => {
        const proof = await read(call, active);
        if (changed === 'different Guest')
          return { ...proof, owner: { ...proof.owner } };
        f.ownerLifetime.abort(new ModelGatewayError('AUTHORIZATION_DENIED'));
        return proof;
      });
    const assertCall = async (...args: Parameters<ReadAuthorizedCall>) => {
      await f.readAuthorizedCall(...args);
    };
    const delivery = createTurnDelivery({
      calls: f.calls,
      run: async (active, work) => work(active),
      assertCall,
      host: { startup: null as never },
    });
    const stream = vi.fn(() => {
      throw Error('Unexpected provider stream');
    });
    const gateway = await gatewayFixture({
      nextBinding: () => f.call,
      readTrustedContext: f.readMemoryIndex,
      authority: {
        ...delivery,
        assertCall,
        async authorizeUsage() {
          throw Error('Unexpected usage query');
        },
        async confirmOwnerStopped() {
          throw Error('Unexpected reconciliation');
        },
      },
      provider: { classify: () => null, stream },
    });
    cleanup.push(gateway.close);
    await gateway.collect();
    expect(f.readAuthorizedCall).toHaveBeenCalledTimes(2);
    expect(f.root).not.toHaveBeenCalled();
    expect(gateway.store.calls.size).toBe(0);
    expect(gateway.store.rows.size).toBe(0);
    expect(stream).not.toHaveBeenCalled();
  },
);

it.each(['changed index', 'lost transaction'] as const)(
  'protects the actual socket body with an empty confirmed memory index (%s)',
  async (outcome) => {
    const f = fixture();
    delete f.entry.memoryEvidence;
    let document = '';
    const reads: string[] = [];
    const disconnected = new AbortController();
    const withConfirmedMemory: NativeModelBusinessAdmission['withConfirmedMemory'] =
      async (active, use) => {
        active.throwIfAborted();
        reads.push(document);
        return use(
          document,
          {} as BusinessTransaction,
          AbortSignal.any([active, disconnected.signal]),
          'sealed-memory-proof',
        );
      };
    f.entry.business = { withConfirmedMemory } as NativeModelBusinessAdmission;

    const upstream = await upstreamFixture();
    cleanup.push(upstream.close);
    const native = await nativeProviderFixture(upstream.url);
    cleanup.push(native.close);
    const transport = createOwnedModelTransport('confirmed-memory-fixture');
    cleanup.push(transport.close);
    const store = new FixtureStore();
    store.beforeStart = async () => {
      if (outcome === 'changed index') document = 'newly confirmed memory';
      else disconnected.abort(new ModelGatewayError('AUTHORIZATION_DENIED'));
    };
    const gateway = await gatewayFixture({
      nextBinding: () => f.call,
      store,
      provider: {
        ...native.provider,
        fetchOwned: transport.fetchOwned,
        async assertDispatchCurrent(active) {
          return { assertCurrent: () => active.throwIfAborted() };
        },
      },
      readTrustedContext: f.readMemoryIndex,
      async withTrustedContext(call, active, authority, start) {
        if (!authority) throw Error('Missing dispatch proof');
        await f.readMemoryIndex(call, active, 'dispatch', { authority, start });
      },
    });
    cleanup.push(gateway.close);
    await gateway.collect();
    expect(reads).toEqual([
      '',
      outcome === 'changed index' ? 'newly confirmed memory' : '',
    ]);
    expect(upstream.requests).toHaveLength(0);
    expect([...store.rows.values()]).toMatchObject([
      { dispatchObserved: false, httpStatus: null, outcome: 'failed' },
    ]);
  },
);
