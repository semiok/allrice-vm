import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  DEntryAccountDirectory,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import * as profile from '../d-entry/released-profile.js';
import {
  createProductionAccountCarrier,
  projectAccountCatalog,
  projectAccountJobRows,
} from './production-account-carrier.js';

const root = {
  organizationId: 'org',
  workspaceId: 'current-business-space',
  personId: 'person',
  vmId: 'vm',
  employeeInstanceId: 'current-employee',
  threadId: 'current-thread',
  nativeWorkspaceId: 'owned-native-workspace',
  nativeSessionId: 'owned-native-session',
};
const allowed = { roots: [root] } satisfies Pick<
  DEntryAccountDirectory,
  'roots'
>;
const foreignId = 'foreign-native-session';
const nativeWorkspace = {
  workspaceId: root.nativeWorkspaceId,
  sessionIds: [root.nativeSessionId, foreignId],
};

describe('account browser directory', () => {
  afterEach(() => vi.restoreAllMocks());

  it('republishes both catalog entries for a selected root on the open mux', async () => {
    const colleague = {
      ...root,
      employeeInstanceId: 'colleague-employee',
      threadId: 'colleague-thread',
      nativeWorkspaceId: 'colleague-workspace',
      nativeSessionId: 'colleague-session',
    };
    const workspace = {
      workspaceId: colleague.nativeWorkspaceId,
      sessionIds: [colleague.nativeSessionId],
    };
    const session = {
      sessionId: colleague.nativeSessionId,
      agentAvailable: true,
      blank: false,
      running: false,
      updatedAt: 1,
    };
    const childId = 'owned-direct-child';
    const child = {
      ...session,
      sessionId: childId,
      parentSessionId: root.nativeSessionId,
      origin: 'subagent',
      running: true,
    };
    const childWithPrivatePath = { ...child, cwd: '/private' };
    const idleChild = { ...child, running: false };
    const withdrawnChild = {
      ...childWithPrivatePath,
      sessionId: 'withdrawn-child',
      parentSessionId: colleague.nativeSessionId,
    };
    const lateWithdrawalId = 'child-withdrawn-at-delivery';
    const ownedStatus = {
      type: 'emit',
      event: 'api-session/status',
      args: [childId, true],
    };
    const settledStatus = { ...ownedStatus, args: [childId, false] };
    const foreignStatus = { ...ownedStatus, args: [foreignId, true] };
    const added = {
      type: 'emit',
      event: 'api-session/added',
      args: [childWithPrivatePath],
    };
    const staleAdded = { ...added, args: [withdrawnChild] };
    const lateStatus = { ...ownedStatus, args: [lateWithdrawalId, true] };
    const reminderChanged = {
      type: 'emit',
      event: 'schedule/changed',
      args: [],
    };
    const lifetime = new AbortController();
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let childRegistered = false;
    const attached = new Set<string>();
    async function* events(scopeId: string) {
      yield {
        scopeId,
        value: { type: 'ready', clientId: 'client', host: { home: '/work' } },
      };
      yield { scopeId, value: staleAdded };
      expect(roots).toEqual([root]);
      roots = [root, colleague];
      yield { scopeId, value: lateStatus };
      expect(roots).toEqual([root]);
      roots = [root, colleague];
      yield { scopeId, value: added };
      childRegistered = true;
      for (const value of [
        foreignStatus,
        ownedStatus,
        added,
        settledStatus,
        reminderChanged,
      ])
        yield { scopeId, value };
      attached.add('$events');
      await finished;
    }
    async function* frame(scopeId: string, endpoint: string, value: object) {
      yield { scopeId, value };
      // The carrier registers the observer before pulling the next frame.
      attached.add(endpoint);
      await finished;
    }
    let workspaceReads = 0;
    type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
    const native = {
      host: root,
      revoked: lifetime.signal,
      assertCurrent: vi.fn(),
      owner: {
        acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
          async run() {
            return {
              revoked: lifetime.signal,
              stream: () => events(scopeId),
              streamPage: () =>
                frame(scopeId, 'workspace/follow', {
                  type: 'baseline',
                  value: {
                    items: [workspaceReads++ ? workspace : nativeWorkspace],
                    archivedSessionIds: [],
                    pinnedSessionIds: [],
                  },
                }),
              async invokePage() {
                return {
                  value: {
                    items: [session, { ...idleChild, cwd: '/private' }],
                  },
                  attachments: [],
                };
              },
            };
          },
          async close() {},
        }),
      },
    } as unknown as Awaited<ReturnType<OpenNative>>;
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'sealed-fixture',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    let roots = [root, colleague];
    let withdrawDuringChildProof = false;
    const observations = new Map<string, () => void>();
    vi.spyOn(database, 'subscribeDEntryScopedChanges').mockImplementation(
      async (_identity, _login, _signal, changed, _lost, threadId) => {
        if (!threadId)
          throw Error('Expected a root-scoped sidebar observation');
        observations.set(threadId, changed);
        return {
          async throughCommit() {},
          close() {
            return observations.delete(threadId);
          },
        };
      },
    );
    const readDirectory = vi
      .spyOn(database, 'readDEntryAccountDirectory')
      .mockImplementation(
        async () =>
          ({ roots }) as Awaited<
            ReturnType<typeof database.readDEntryAccountDirectory>
          >,
      );
    vi.spyOn(database, 'readDEntryEmployeeSessionOrigin').mockImplementation(
      async ({ nativeSessionId }) => {
        if (
          nativeSessionId === withdrawnChild.sessionId ||
          nativeSessionId === lateWithdrawalId ||
          nativeSessionId === colleague.nativeSessionId
        ) {
          const isChild = nativeSessionId !== colleague.nativeSessionId;
          if (nativeSessionId === withdrawnChild.sessionId) roots = [root];
          return {
            binding: {
              ...colleague,
              nativeSessionId,
              parentNativeSessionId: isChild ? colleague.nativeSessionId : null,
              preset: { agentPreset: 'employee-v2' },
            },
          } as Awaited<
            ReturnType<typeof database.readDEntryEmployeeSessionOrigin>
          >;
        }
        if (
          (nativeSessionId !== childId || !childRegistered) &&
          nativeSessionId !== root.nativeSessionId
        )
          return null;
        if (nativeSessionId === childId && withdrawDuringChildProof)
          roots = [root];
        return {
          binding: {
            ...root,
            nativeSessionId,
            parentNativeSessionId:
              nativeSessionId === childId ? root.nativeSessionId : null,
            preset: { agentPreset: 'employee-v1' },
          },
        } as Awaited<
          ReturnType<typeof database.readDEntryEmployeeSessionOrigin>
        >;
      },
    );
    const pin = vi
      .spyOn(database, 'requireDEntryAccountSessionChangeRoot')
      .mockImplementation(
        async (_context, target) =>
          ({
            rootNativeSessionId:
              target.threadId === colleague.threadId
                ? colleague.nativeSessionId
                : root.nativeSessionId,
            rootOriginDigest: 'fixture-origin',
          }) as Awaited<
            ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
          >,
      );
    const open = createProductionAccountCarrier(async () => native);
    const input = {
      initial: root,
      workspaceId: root.workspaceId,
      context: { sessionId: 'sidebar-login' },
      signal: lifetime.signal,
    } as Parameters<typeof open>[0];
    const received: unknown[] = [];
    const carrier = await open(input);
    const publishDirectory = (revision: number, roots: (typeof root)[]) =>
      carrier.didPublishDirectory?.({
        revision,
        roots,
      } as Parameters<NonNullable<typeof carrier.didPublishDirectory>>[0]);
    publishDirectory(1, [root]);
    let pausedStart = false;
    const mux = carrier
      .mux({
        signal: lifetime.signal,
        current: async () => input.context,
        publish: vi.fn(),
        send: async (value, guard) => {
          const frame = JSON.parse(value);
          if (
            !pausedStart &&
            JSON.stringify(frame.value) === JSON.stringify(ownedStatus)
          ) {
            pausedStart = true;
            observations.get(root.threadId)!();
          }
          if (value.includes(lateWithdrawalId)) {
            // The login and A stay valid while B loses its grant at delivery.
            roots = [root];
            const change = observations.get(colleague.threadId);
            expect(change).toBeDefined();
            change!();
          }
          guard?.();
          received.push(frame);
        },
        incoming: (async function* () {
          for (const endpoint of ['$events', 'workspace/follow']) {
            yield {
              type: 'open' as const,
              streamId: endpoint,
              endpoint,
              payload: { args: {} },
            };
          }
          await finished;
        })(),
      })
      .catch((error) => {
        if (!lifetime.signal.aborted) throw error;
      });
    try {
      await expect.poll(() => attached.size).toBe(2);
      // The two scopes are admitted once. Child activity on an open stream
      // must not acquire the same PG row locks again on each update.
      expect(pin).toHaveBeenCalledTimes(2);
      expect(pausedStart).toBe(true);
      const eventItem = (value: object) => ({
        type: 'item',
        streamId: '$events',
        value,
      });
      expect(
        received.filter((frame) => JSON.stringify(frame).includes(childId)),
      ).toEqual([
        eventItem({ ...added, args: [{ ...child, updatedAt: 0 }] }),
        eventItem(ownedStatus),
        eventItem({ ...added, args: [child] }),
        eventItem(settledStatus),
      ]);
      expect(received).toContainEqual(eventItem(reminderChanged));
      expect(received).not.toContainEqual(eventItem(foreignStatus));
      expect(observations.size).toBe(0);
      expect(
        received.some((frame) =>
          [withdrawnChild.sessionId, lateWithdrawalId].some((id) =>
            JSON.stringify(frame).includes(id),
          ),
        ),
      ).toBe(false);
      const scheduleNotices = () =>
        received.filter(
          (frame) =>
            JSON.stringify(frame) ===
            JSON.stringify(eventItem(reminderChanged)),
        ).length;
      expect(scheduleNotices()).toBe(1);
      // Restoring a second employee's root invalidates the already-mounted
      // shared catalog even when the Host did not mutate any schedule.
      publishDirectory(2, [root, colleague]);
      await expect.poll(scheduleNotices).toBe(2);
      publishDirectory(3, [colleague, root]);
      publishDirectory(1, [root]);
      const catalog = async () => {
        const reply = await carrier.rpc(
          input.context,
          {
            endpoint: 'session/list',
            accountId: 'test-account',
            envelope: JSON.stringify({
              type: 'client-request',
              rpcId: 'sidebar-catalog',
              method: 'session/list',
              payload: { args: {} },
            }),
          },
          lifetime.signal,
        );
        expect(reply.status).toBe(200);
        return (await reply.json()).result;
      };
      readDirectory.mockRejectedValueOnce(
        new DOMException('Temporary account directory timeout', 'TimeoutError'),
      );
      expect(await catalog()).toEqual({
        ok: true,
        value: { items: [session, idleChild] },
      });
      // session/list takes one scope admission, independent of child count.
      expect(pin).toHaveBeenCalledTimes(3);
      expect(scheduleNotices()).toBe(2);
      withdrawDuringChildProof = true;
      expect(await catalog()).toEqual({
        ok: true,
        value: { items: [idleChild] },
      });
      roots = [root, colleague];
      carrier.setSelection?.(colleague);
      await expect
        .poll(() => received)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: { type: 'emit', event: 'api-session/added', args: [session] },
        });
      await expect
        .poll(() => received)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: { type: 'upsert', workspace },
        });
    } finally {
      lifetime.abort();
      finish();
      await mux;
      await carrier.close();
    }
  });

  it('projects Host-wide Workspace and Session catalogs against current A1 origins', () => {
    for (const type of ['baseline', 'replace']) {
      expect(
        projectAccountCatalog(
          'workspace/follow',
          {
            type,
            value: {
              items: [
                nativeWorkspace,
                { workspaceId: 'foreign-workspace', sessionIds: [foreignId] },
              ],
              archivedSessionIds: [foreignId],
              pinnedSessionIds: [foreignId, root.nativeSessionId],
            },
          },
          allowed,
        ),
      ).toEqual({
        type,
        value: {
          items: [{ ...nativeWorkspace, sessionIds: [root.nativeSessionId] }],
          archivedSessionIds: [],
          pinnedSessionIds: [root.nativeSessionId],
        },
      });
    }
    expect(
      projectAccountCatalog(
        'session/list',
        {
          items: [
            { sessionId: root.nativeSessionId },
            { sessionId: foreignId },
          ],
        },
        allowed,
      ),
    ).toEqual({ items: [{ sessionId: root.nativeSessionId }] });
    expect(
      projectAccountCatalog(
        'workspace/follow',
        {
          type: 'remove',
          workspaceId: 'foreign-workspace',
        },
        allowed,
      ),
    ).toBeUndefined();
  });

  it('retains native model history while managed roots use the Worker selection', () => {
    const id = root.nativeSessionId;
    const lastUsed = {
      provider: 'openai-codex',
      model: 'gpt-6.1-sol',
      reasoningEffort: 'medium',
    };
    const managed = (sessionId: string) => sessionId === id;
    const modelSelection = { next: lastUsed, lastUsed };
    const snapshot = {
      asOfSeq: 12,
      values: { modelSelection, status: { running: false } },
    };
    const frame = {
      type: 'baseline',
      value: { projections: { [id]: snapshot, [foreignId]: snapshot } },
    };
    const projected = { ...modelSelection, next: null };
    expect(
      projectAccountCatalog('session/control', frame, allowed, managed),
    ).toEqual({
      type: 'baseline',
      value: {
        projections: {
          [id]: {
            ...snapshot,
            values: { ...snapshot.values, modelSelection: projected },
          },
        },
      },
    });
    const update = {
      type: 'projection',
      sessionId: id,
      key: 'modelSelection',
      seq: 13,
      value: modelSelection,
    };
    expect(
      projectAccountCatalog('session/control', update, allowed, managed),
    ).toEqual({ ...update, value: projected });
    expect(projectAccountCatalog('session/control', update, allowed)).toEqual(
      update,
    );
  });

  it('rejects incomplete or extra facts in a Remote Event ready frame', () => {
    const frame = {
      type: 'ready',
      clientId: 'remote-client',
      host: { home: '/work' },
    };
    for (const invalid of [
      { type: 'ready' },
      { ...frame, clientId: '' },
      { ...frame, host: { home: '/work', extra: 'wrong scope' } },
      { ...frame, extra: 'wrong scope' },
      JSON.parse(
        '{"type":"ready","clientId":"client","host":{"home":"/work","__proto__":null}}',
      ),
      JSON.parse(
        '{"type":"ready","clientId":"client","host":{"home":"/work"},"__proto__":null}',
      ),
    ])
      expect(() =>
        projectAccountCatalog('$events', invalid, allowed),
      ).toThrow();
  });

  it('does not deliver title, activity or grants for a withdrawn root', () => {
    const event = {
      type: 'emit',
      event: 'api-session/status',
      args: [root.nativeSessionId, true],
    };
    expect(projectAccountCatalog('$events', event, allowed)).toEqual(event);
    expect(
      projectAccountCatalog('$events', event, { roots: [] }),
    ).toBeUndefined();
    expect(
      projectAccountCatalog(
        'session/control',
        {
          type: 'projection',
          sessionId: foreignId,
          key: 'title',
          value: 'Other scope',
          seq: 1,
        },
        allowed,
      ),
    ).toBeUndefined();
    const grant = {
      resource: { kind: 'session', id: root.nativeSessionId },
      actions: ['session/follow'],
    };
    expect(
      projectAccountCatalog(
        'remoteAccess/follow',
        {
          type: 'baseline',
          owner: false,
          grants: [
            { ...grant, resource: { kind: 'session', id: foreignId } },
            grant,
          ],
        },
        allowed,
      ),
    ).toEqual({ type: 'baseline', owner: false, grants: [grant] });
    expect(() =>
      projectAccountCatalog(
        'remoteAccess/follow',
        {
          type: 'baseline',
          owner: true,
        },
        allowed,
      ),
    ).toThrow();
  });

  it('forwards only the empty native schedule-change invalidation', () => {
    const event = { type: 'emit', event: 'schedule/changed', args: [] };
    expect(projectAccountCatalog('$events', event, allowed)).toEqual(event);
    expect(
      projectAccountCatalog(
        '$events',
        { ...event, args: [foreignId] },
        allowed,
      ),
    ).toBeUndefined();
  });
});

it('rejects an owned child Job catalog in the account mux before acquiring a Guest scope', async () => {
  const childId = 'owned-child';
  const source = { ...root, preset: { agentPreset: 'employee-v1' } };
  const acquirePrincipal = vi.fn();
  const stop = new AbortController();
  const openNative =
    vi.fn<Parameters<typeof createProductionAccountCarrier>[0]>();
  openNative.mockResolvedValue({
    host: root,
    revoked: stop.signal,
    assertCurrent: vi.fn(async () => {}),
    owner: { acquirePrincipal },
  } as unknown as Awaited<ReturnType<typeof openNative>>);
  const open = createProductionAccountCarrier(openNative);
  const input = {
    initial: root,
    workspaceId: root.workspaceId,
    signal: stop.signal,
  } as Parameters<typeof open>[0];
  vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
    directory: 'sealed-fixture',
  } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
  vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
    injections: [],
  } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
  vi.spyOn(database, 'readDEntryAccountDirectory').mockResolvedValue(
    allowed as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
  );
  const origins = vi.spyOn(database, 'readDEntryEmployeeSessionOrigin');
  origins.mockImplementation(
    async ({ nativeSessionId }) =>
      ({
        binding: {
          ...source,
          nativeSessionId,
          parentNativeSessionId:
            nativeSessionId === childId ? root.nativeSessionId : null,
        },
      }) as Awaited<
        ReturnType<typeof database.readDEntryEmployeeSessionOrigin>
      >,
  );
  const pin = vi
    .spyOn(database, 'requireDEntryAccountSessionChangeRoot')
    .mockResolvedValue({
      rootNativeSessionId: root.nativeSessionId,
      rootOriginDigest: 'root-origin',
    } as Awaited<
      ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
    >);
  try {
    const carrier = await open(input);
    let replied!: () => void;
    const reply = new Promise<void>((resolve) => {
      replied = resolve;
    });
    const send = vi.fn<(frame: string) => Promise<void>>(async () => replied());
    await expect(
      carrier.mux({
        signal: stop.signal,
        current: vi.fn(async () => input.context),
        publish: vi.fn(),
        send,
        incoming: (async function* () {
          yield {
            type: 'open' as const,
            streamId: 'child-job-catalog',
            endpoint: 'job/list',
            payload: { args: { request: { sessionId: childId } } },
          };
          await reply;
        })(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(
      origins.mock.calls.map(([address]) => address.nativeSessionId),
    ).toEqual([childId, root.nativeSessionId]);
    expect(pin).toHaveBeenCalledOnce();
    expect(acquirePrincipal).not.toHaveBeenCalled();
    expect(JSON.parse(send.mock.calls[0]![0])).toMatchObject({
      type: 'error',
      streamId: 'child-job-catalog',
      error: { code: 'gateway/forbidden' },
    });
    await carrier.close();
  } finally {
    stop.abort();
    vi.restoreAllMocks();
  }
});

it('opens a fresh terminal scope for the same login after a lost close acknowledgement', async () => {
  const oldStop = new AbortController();
  const nextStop = new AbortController();
  const stop = new AbortController();
  const context = {
    requestId: 'request',
    sessionId: 'same-login',
    actor: { type: 'user', id: root.personId },
    organizationId: root.organizationId,
    workspaceId: root.workspaceId,
    authenticatedAt: new Date().toISOString(),
    memberships: [],
  } satisfies RequestContext;
  const host = {
    organizationId: root.organizationId,
    personId: root.personId,
    vmId: root.vmId,
    instanceId: 'same-vm-instance',
    leaseEpoch: 1,
    generation: 'same-generation',
  };
  function makeOwner(controller: AbortController, lostClose: boolean) {
    const close = vi.fn(async () => {
      if (lostClose) throw Error('PRINCIPAL_JOIN_UNKNOWN');
    });
    const invokePage = vi.fn(
      async (
        call: { endpoint: string; args: { request?: { id: string } } },
        signal: AbortSignal,
      ) => {
        signal.throwIfAborted();
        return {
          value:
            call.endpoint === 'terminal/list'
              ? [{ id: 'terminal' }]
              : { id: call.args.request?.id },
          attachments: [],
        };
      },
    );
    const acquirePrincipal = vi.fn(() => ({
      async run() {
        return { revoked: controller.signal, invokePage };
      },
      close,
    }));
    return { close, owner: { acquirePrincipal } };
  }
  const prior = makeOwner(oldStop, true);
  const replacement = makeOwner(nextStop, false);
  const openNative =
    vi.fn<Parameters<typeof createProductionAccountCarrier>[0]>();
  type Native = Awaited<ReturnType<typeof openNative>>;
  for (const [controller, state] of [
    [oldStop, prior],
    [nextStop, replacement],
  ] as const) {
    openNative.mockResolvedValueOnce({
      host,
      revoked: controller.signal,
      assertCurrent: async (_context: RequestContext, signal: AbortSignal) =>
        signal.throwIfAborted(),
      owner: state.owner,
    } as unknown as Native);
  }
  const open = createProductionAccountCarrier(openNative);
  vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
    directory: 'sealed-fixture',
  } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
  vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
    injections: [],
  } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
  vi.spyOn(database, 'readDEntryAccountDirectory').mockResolvedValue(
    allowed as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
  );
  vi.spyOn(database, 'readDEntryEmployeeSessionOrigin').mockResolvedValue({
    binding: { ...root, parentNativeSessionId: null },
  } as Awaited<ReturnType<typeof database.readDEntryEmployeeSessionOrigin>>);
  vi.spyOn(database, 'requireDEntryAccountSessionChangeRoot').mockResolvedValue(
    {
      identity: root,
      rootNativeSessionId: root.nativeSessionId,
      rootOriginDigest: 'same-root',
      rootBindingRef: 'same-binding',
    } as unknown as Awaited<
      ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
    >,
  );
  vi.spyOn(database, 'watchDEntryIdentityAuthority').mockImplementation(
    async (_context, _input, _identity, signal) =>
      ({
        revoked: signal,
        async close() {},
      }) as Awaited<ReturnType<typeof database.watchDEntryIdentityAuthority>>,
  );
  const input = {
    host,
    jobId: 'same-job',
    context,
    initial: root,
    workspaceId: root.workspaceId,
    signal: stop.signal,
  } satisfies Parameters<typeof open>[0];
  const create = (carrier: Awaited<ReturnType<typeof open>>) =>
    carrier.rpc(
      context,
      {
        accountId: 'account',
        endpoint: 'terminal/create',
        envelope: JSON.stringify({
          type: 'client-request',
          rpcId: 'create',
          method: 'terminal/create',
          payload: {
            args: {
              agentId: root.nativeSessionId,
              request: { id: 'terminal', rows: 24, cols: 80 },
            },
          },
        }),
      },
      stop.signal,
    );
  const carriers: Awaited<ReturnType<typeof open>>[] = [];
  try {
    const first = await open(input);
    carriers.push(first);
    await expect((await create(first)).json()).resolves.toMatchObject({
      result: { ok: true },
    });
    oldStop.abort();
    expect(prior.close).toHaveBeenCalledOnce();

    const next = await open(input);
    carriers.push(next);
    await expect((await create(next)).json()).resolves.toMatchObject({
      result: { ok: true },
    });
    expect(prior.owner.acquirePrincipal).toHaveBeenCalledOnce();
    expect(replacement.owner.acquirePrincipal).toHaveBeenCalledOnce();
  } finally {
    oldStop.abort();
    nextStop.abort();
    stop.abort();
    await Promise.all(carriers.map((carrier) => carrier.close()));
    vi.restoreAllMocks();
  }
});

it('projects native Job rows only for the authorized session with no private spill path', () => {
  const job = {
    id: 'example-job',
    kind: 'bash',
    label: 'Owned command',
    owner: root.nativeSessionId,
    status: 'running',
    startedAt: 1,
    output: { earliest: 0, total: 1, spillPaths: ['/private/log'] },
  };
  const wire = {
    type: 'rows',
    jobs: [
      job,
      { ...job, id: 'global', owner: undefined },
      { ...job, id: 'foreign', owner: foreignId },
    ],
  };
  expect(projectAccountJobRows(wire, root.nativeSessionId)).toEqual({
    type: 'rows',
    jobs: [{ ...job, output: { earliest: 0, total: 1 } }],
  });
  expect(projectAccountJobRows(wire, 'other-empty-session')).toEqual({
    type: 'rows',
    jobs: [],
  });
});

describe('sealed account Goal RPC', () => {
  afterEach(() => vi.restoreAllMocks());

  async function open(enabled: boolean) {
    const life = new AbortController();
    const host = { ...root, generation: 'epoch' };
    const get = vi.fn(async () => null);
    const mutate = vi.fn<(...args: unknown[]) => Promise<unknown>>(
      async () => ({ id: 'goal-1', revision: 1 }),
    );
    const command = vi.fn(async () => ({
      kind: 'mutation',
      mutation: { operation: 'create', objective: 'Check progress' },
    }));
    const pause = vi.fn();
    const origin = { ...root, parentNativeSessionId: null };
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: '/fixture',
      manifestSha256: 'a'.repeat(64),
    });
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      manifestSha256: 'a'.repeat(64),
      graph: {},
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    vi.spyOn(database, 'readDEntryAccountDirectory').mockResolvedValue(
      allowed as Awaited<
        ReturnType<typeof database.readDEntryAccountDirectory>
      >,
    );
    vi.spyOn(database, 'readDEntryEmployeeSessionOrigin').mockResolvedValue({
      binding: origin,
    } as Awaited<ReturnType<typeof database.readDEntryEmployeeSessionOrigin>>);
    vi.spyOn(
      database,
      'requireDEntryAccountSessionChangeRoot',
    ).mockResolvedValue({
      rootNativeSessionId: root.nativeSessionId,
      rootOriginDigest: 'root-origin',
    } as Awaited<
      ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
    >);
    const native = {
      host,
      jobId: 'job-1',
      assertCurrent: vi.fn(),
      revoked: life.signal,
      ...(enabled && { goal: { get, mutate, command, pause } }),
    } as unknown as Awaited<
      ReturnType<Parameters<typeof createProductionAccountCarrier>[0]>
    >;
    const context = {
      actor: { type: 'user', id: root.personId },
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
    } as RequestContext;
    const carrier = await createProductionAccountCarrier(async () => native)({
      host: native.host,
      jobId: native.jobId,
      context,
      workspaceId: root.workspaceId,
      initial: root,
      signal: life.signal,
    });
    const rpc = async (method: string, args: object) => {
      const response = await carrier.rpc(
        context,
        {
          accountId: 'test-account',
          endpoint: method,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'goal-rpc',
            method,
            payload: { args },
          }),
        },
        life.signal,
      );
      return (await response.json()).result;
    };
    return { carrier, command, get, mutate, rpc };
  }

  it('keeps both native mutation entrances closed when Goal is disabled', async () => {
    const { carrier, command, mutate, rpc } = await open(false);
    try {
      const agentId = root.nativeSessionId;
      expect(
        await rpc('goals/create', {
          agentId,
          request: { objective: 'Check progress' },
        }),
      ).toMatchObject({ ok: false });
      expect(
        await rpc('commands/execute', {
          agentId,
          line: '/goal Check progress',
          submittedAttachments: [],
        }),
      ).toMatchObject({ ok: false });
      expect(command).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      await carrier.close();
    }
  });

  it('sends the native slash command through sealed Goal admission', async () => {
    const { carrier, command, mutate, rpc } = await open(true);
    const agentId = root.nativeSessionId;
    const line = '/goal Check progress';
    const result = { commandId: 'goal-command', result: { kind: 'success' } };
    command.mockImplementationOnce(async () => {
      carrier.setSelection?.({ ...root });
      return {
        kind: 'mutation',
        mutation: { operation: 'create', objective: 'Check progress' },
      };
    });
    mutate.mockResolvedValueOnce(result);
    try {
      expect(
        await rpc('commands/execute', {
          agentId,
          line,
          submittedAttachments: [],
        }),
      ).toEqual({ ok: true, value: result });
      expect(command).toHaveBeenCalledWith(
        expect.any(Object),
        agentId,
        line,
        expect.any(AbortSignal),
        'plan',
      );
      expect(mutate).toHaveBeenCalledWith(
        expect.any(Object),
        agentId,
        'goal-rpc',
        { operation: 'create', objective: 'Check progress' },
        expect.any(AbortSignal),
        line,
        expect.any(Function),
      );
    } finally {
      await carrier.close();
    }
  });

  it('cannot grant a mutation for a nonselected root or a cap over 16', async () => {
    const { carrier, get, mutate, rpc } = await open(true);
    try {
      const agentId = root.nativeSessionId;
      expect(
        await rpc('goals/create', {
          agentId,
          request: { objective: 'Check progress', maxGoalRounds: 17 },
        }),
      ).toMatchObject({ ok: false });
      expect(await rpc('goals/get', { agentId: foreignId })).toMatchObject({
        ok: false,
      });
      expect(get).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
      expect(
        await rpc('goals/create', {
          agentId,
          request: { objective: 'Check progress', maxGoalRounds: 2 },
        }),
      ).toEqual({ ok: true, value: { ref: { id: 'goal-1', revision: 1 } } });
      expect(mutate).toHaveBeenCalledOnce();
    } finally {
      await carrier.close();
    }
  });
});
