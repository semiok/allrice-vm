import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DEntryAccountDirectory,
  RequestContext,
} from '@allrice/contracts';
import * as database from '@allrice/database';
import { PLATFORM_MODEL_DEFAULT_EFFORT } from '@allrice/contracts/platform-model-api';
import { readPlatformModelCatalog } from '@allrice/model-gateway/platform-model-catalog';
import { deferred } from '../../../../packages/d-entry-principal/test/host-fixture.js';
import * as profile from '../d-entry/released-profile.js';
import type { BusinessTransaction } from '../person-vm/production-dentry-business.js';
import { createAccountStreamPublication } from './account-carrier/stream-publication.js';
import { accountResponseGuard } from './account-response-guard.js';
import { accountPreviewPath } from './account-workspace-preview.js';
import type { NativeWebModelAdapter } from './launch.js';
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
  threadId: '1dd67473-72ff-43d3-b836-bce9596eacf0',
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

beforeEach(() => {
  const tx = {} as BusinessTransaction;
  vi.spyOn(database, 'getDatabase').mockReturnValue(
    {} as ReturnType<typeof database.getDatabase>,
  );
  vi.spyOn(database, 'withDatabaseShortRead').mockImplementation(
    (signal, read) => read(tx, signal),
  );
});
afterEach(() => vi.restoreAllMocks());

it.each(['source', 'target', 'same-workspace source'] as const)(
  'fences cross-workspace history on %s changes',
  async (changedScope) => {
    const stop = new AbortController();
    const peer = {
      ...root,
      workspaceId:
        changedScope === 'same-workspace source'
          ? root.workspaceId
          : 'colleague-business-space',
      employeeInstanceId: 'colleague-employee',
      threadId: 'colleague-thread',
      nativeWorkspaceId: 'colleague-native-workspace',
      nativeSessionId: 'colleague-native-session',
    };
    const unrelated = {
      ...peer,
      threadId: 'unrelated',
      nativeSessionId: foreignId,
    };
    const team = {
      lead: { ...root, employeeName: '产品策划' },
      leadRunning: false,
      tasks: [
        {
          ...peer,
          id: 'delegation',
          employeeName: '数据分析',
          description: '核对报告',
          state: 'running' as const,
        },
      ],
    };
    const catalogRow = (sessionId: string) => ({
      sessionId,
      running: false,
      agentAvailable: true,
      blank: false,
      updatedAt: 1,
    });
    const allowedRows = [root, peer, unrelated].map(({ nativeSessionId }) =>
      catalogRow(nativeSessionId),
    );
    const child = {
      ...catalogRow(root.nativeSessionId + '-child'),
      origin: 'subagent' as const,
      parentSessionId: root.nativeSessionId,
      running: true,
    };
    const invokePage = vi.fn(async (call: { endpoint: string }) => ({
      value:
        call.endpoint === 'session/list'
          ? { items: [...allowedRows, child] }
          : { messages: [] },
      attachments: [],
    }));
    const nextFrame = deferred<void>();
    const authorityChanged = new Set<() => void>();
    const closeAuthority = vi.fn();
    const acquire = vi.fn(({ scopeId }: { scopeId: string }) => ({
      run: async () => ({
        revoked: stop.signal,
        opened: { followWithdrawals: true },
        invokePage,
        streamPage: () =>
          Object.assign(
            (async function* () {
              yield { scopeId, value: { marker: 'permitted' } };
              await nextFrame.promise;
              yield { scopeId, value: { marker: 'withdrawn' } };
            })(),
            { confirmDelivery: async () => performance.now() + 10_000 },
          ),
      }),
      close: async () => {},
    }));
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'sealed-fixture',
      manifestSha256: 'a'.repeat(64),
    });
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const ordinaryRoots =
      peer.workspaceId === root.workspaceId ? [root, peer] : [root];
    const directoryRead = vi
      .spyOn(database, 'readDEntryAccountDirectory')
      .mockResolvedValue({
        roots: ordinaryRoots,
      } as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>);
    const lockDirectory = vi.fn(
      (roots: { threadId: string }[]) =>
        new Set(roots.map(({ threadId }) => threadId)),
    );
    const publishDirectory = vi
      .spyOn(database, 'publishDEntryAccountHistoryCatalog')
      .mockImplementation(async (_context, _host, roots, signal, write) =>
        write(lockDirectory(roots), () => signal.throwIfAborted()),
      );
    const liveBoard: typeof database.readDEntryDelegationTeam = async (
      _context,
      _host,
      _threadId,
      signal,
      delivery,
    ) => {
      signal.throwIfAborted();
      delivery?.write?.(
        team,
        lockDirectory(delivery.directoryRoots ?? []),
        () => signal.throwIfAborted(),
      );
      return team;
    };
    const roster = vi
      .spyOn(database, 'readDEntryDelegationTeam')
      .mockImplementation(liveBoard);
    vi.spyOn(database, 'subscribeDEntryScopedChanges').mockImplementation(
      async (
        identity,
        loginId,
        _signal,
        changed,
        _lost,
        threadId,
        _skills,
        teamAccount,
      ) => {
        expect([root, peer]).toContainEqual(identity);
        expect(loginId).toBe('login');
        expect(threadId).toBe(
          [root, peer].find(
            (person) =>
              person.employeeInstanceId === identity.employeeInstanceId,
          )?.threadId,
        );
        expect(teamAccount).toBe(true);
        authorityChanged.add(changed);
        return {
          close: () => {
            closeAuthority();
            return authorityChanged.delete(changed);
          },
          throughCommit: async () => {},
        };
      },
    );
    const resolveOriginWithRoot = async ({
      nativeSessionId,
    }: {
      nativeSessionId: string;
    }) => {
      const target =
        nativeSessionId === child.sessionId
          ? { ...root, nativeSessionId }
          : [root, peer, unrelated].find(
              (candidate) => candidate.nativeSessionId === nativeSessionId,
            );
      return {
        binding: {
          ...target,
          parentNativeSessionId:
            nativeSessionId === child.sessionId ? root.nativeSessionId : null,
          preset: { agentPreset: 'fixture' },
        },
        rootNativeSessionId:
          nativeSessionId === child.sessionId
            ? root.nativeSessionId
            : (target?.nativeSessionId ?? nativeSessionId),
      } as Awaited<
        ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
      >;
    };
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginWithRoot',
    ).mockImplementation(resolveOriginWithRoot);
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginsWithRoots',
    ).mockImplementation(async (_scope, ids) => {
      const result = new Map();
      for (const id of ids) {
        const entry = await resolveOriginWithRoot({ nativeSessionId: id });
        if (entry) result.set(id, entry);
      }
      return result;
    });
    const pin = vi
      .spyOn(database, 'requireDEntryAccountSessionChangeRoot')
      .mockImplementation(async (context, supplied) => {
        expect(context.workspaceId).toBe(supplied.workspaceId);
        const target = supplied.threadId === peer.threadId ? peer : root;
        return {
          identity: target,
          rootNativeSessionId: target.nativeSessionId,
          rootOriginDigest: target.nativeSessionId,
          rootBindingRef: target.nativeSessionId,
        } as unknown as Awaited<
          ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
        >;
      });
    const context = {
      actor: { type: 'user', id: root.personId },
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      sessionId: 'login',
    } as RequestContext;
    type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
    const host = {
      ...root,
      instanceId: 'fixture-host',
      leaseEpoch: 1,
      generation: 'epoch',
    };
    const open = createProductionAccountCarrier(
      async () =>
        ({
          host,
          jobId: 'job-1',
          revoked: stop.signal,
          assertCurrent: vi.fn(),
          owner: { acquirePrincipal: acquire },
        }) as unknown as Awaited<ReturnType<OpenNative>>,
    );
    const carrier = await open({
      host,
      jobId: 'job-1',
      context,
      workspaceId: root.workspaceId,
      signal: stop.signal,
      initial: root,
    });
    const response = (endpoint: string, args: object, teamThreadId?: string) =>
      carrier.rpc(
        context,
        {
          accountId: 'account',
          endpoint,
          teamThreadId,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'history-rpc',
            method: endpoint,
            payload: { args },
          }),
        },
        stop.signal,
      );
    const historyArgs = (sessionId: string) => ({
      request: { address: { kind: 'session', sessionId }, throughSeq: 4 },
    });
    const history = (sessionId: string, source?: string) =>
      response('session/events', historyArgs(sessionId), source);
    const teamHistory = () => history(peer.nativeSessionId, root.threadId);
    const catalog = () => response('session/list', { _request: {} });
    async function publish(reply: Response, final = stop.signal) {
      let body = await reply.clone().text();
      const guard = accountResponseGuard.get(reply);
      if (guard && 'publish' in guard)
        await guard.publish((value) => {
          body = value ?? body;
        }, final);
      return JSON.parse(body);
    }
    const socketEnd = deferred<void>();
    let mux: Promise<unknown> | undefined;
    try {
      const cross = peer.workspaceId !== root.workspaceId;
      if (cross)
        await expect(history(peer.nativeSessionId)).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      else
        expect(
          await publish(await history(peer.nativeSessionId)),
        ).toMatchObject({ result: { ok: true } });
      expect(roster).not.toHaveBeenCalled();
      const priorPins = pin.mock.calls.length;
      const deliverBoard = vi.fn();
      await carrier.delegationTeam?.(
        context,
        root.threadId,
        stop.signal,
        deliverBoard,
      );
      expect(deliverBoard).toHaveBeenCalledOnce();
      expect(pin).toHaveBeenCalledTimes(priorPins);
      expect(roster.mock.lastCall?.[4]).toMatchObject({
        source: root,
        budget: expect.objectContaining({ start: expect.any(Function) }),
      });
      const beforeCatalog = invokePage.mock.calls.length;
      invokePage.mockRejectedValueOnce(Error('PRINCIPAL_JOIN_UNKNOWN'));
      const initialCatalog = await catalog();
      expect(
        invokePage.mock.calls
          .slice(beforeCatalog)
          .map(([call]) => call.endpoint),
      ).toEqual(['session/list', 'session/list']);
      expect(accountResponseGuard.has(initialCatalog)).toBe(cross);
      expect(await publish(initialCatalog)).toMatchObject({
        result: { value: { items: [...allowedRows.slice(0, 2), child] } },
      });
      if (cross) {
        const calls = publishDirectory.mock.calls.length;
        const lateRead = await catalog();
        const enteringDirectory = deferred<void>();
        const directoryResult =
          deferred<
            Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>
          >();
        const closed = new AbortController();
        directoryRead.mockImplementationOnce(() => {
          enteringDirectory.resolve();
          return directoryResult.promise;
        });
        const late = publish(lateRead, closed.signal);
        void late.catch(() => {});
        try {
          await enteringDirectory.promise;
          const timeout = new DOMException('Caller deadline', 'TimeoutError');
          closed.abort(timeout);
          await expect(late).rejects.toBe(timeout);
          expect(publishDirectory).toHaveBeenCalledTimes(calls);
        } finally {
          directoryResult.resolve({
            roots: ordinaryRoots,
          } as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>);
        }

        const conflict = Object.assign(Error('fixture lock conflict'), {
          code: '55P03',
        });
        const busy = await catalog();
        roster.mockRejectedValueOnce(conflict);
        await expect(publish(busy)).rejects.toBe(conflict);
        expect(publishDirectory).toHaveBeenCalledTimes(calls);

        const denied = new database.DEntryDelegationHistoryUnavailable();
        const exhausted = await catalog();
        roster.mockImplementationOnce(
          async (_context, _host, _thread, _signal, read) => {
            read!.budget!.start();
            read!.budget!.start();
            throw denied;
          },
        );
        await expect(publish(exhausted)).rejects.toBe(denied);
        expect(publishDirectory).toHaveBeenCalledTimes(calls);

        const withdrawn = await catalog();
        roster.mockImplementationOnce(
          async (_context, _host, _thread, _signal, read) => {
            read!.budget!.start();
            throw denied;
          },
        );
        const inventoryReads = directoryRead.mock.calls.length;
        expect(await publish(withdrawn)).toMatchObject({
          result: { value: { items: [allowedRows[0], child] } },
        });
        expect(publishDirectory).toHaveBeenCalledTimes(calls + 1);
        expect(directoryRead).toHaveBeenCalledTimes(inventoryReads + 1);
        expect(publishDirectory.mock.lastCall?.at(-1)).toBe(
          roster.mock.lastCall?.[4]?.budget,
        );
      }
      const pendingHistory = await teamHistory();
      const pendingCatalog = await catalog();
      expect(accountResponseGuard.get(pendingHistory)).toBeDefined();
      expect(await publish(await teamHistory())).toMatchObject({
        result: { ok: true },
      });
      await expect(
        history(peer.nativeSessionId, peer.threadId),
      ).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      if (cross)
        await expect(history(peer.nativeSessionId)).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      expect(pin).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: peer.workspaceId }),
        team.tasks[0],
        host,
      );
      await expect(history(foreignId)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      const dispatched = acquire.mock.calls.length;
      const restore = response('session/create', {
        request: { sessionId: peer.nativeSessionId },
      });
      if (cross)
        await expect(restore).rejects.toMatchObject({
          code: 'authorization_denied',
        });
      else
        expect(await publish(await restore)).toMatchObject({
          result: { ok: true },
        });
      expect(acquire).toHaveBeenCalledTimes(dispatched);

      const withdraw = (notify = true) => {
        if (changedScope !== 'target') {
          roster.mockRejectedValue(
            new database.DEntryDelegationHistoryUnavailable(),
          );
        } else {
          roster.mockImplementation(
            async (_context, _host, _thread, _signal, delivery) => {
              const current = { ...team, tasks: [] };
              delivery?.write?.(
                current,
                lockDirectory(delivery.directoryRoots ?? []),
                () => _signal.throwIfAborted(),
              );
              return current;
            },
          );
        }
        if (notify) for (const change of authorityChanged) change();
      };
      // Commit the withdrawal while the final HTTP guard is pinning A1.
      const guarded = await teamHistory();
      const pinStarted = deferred<void>();
      const pinReleased = deferred<void>();
      const pinRoot = pin.getMockImplementation()!;
      pin.mockImplementationOnce(async (...args) => {
        pinStarted.resolve();
        await pinReleased.promise;
        return pinRoot(...args);
      });
      const write = vi.fn();
      const responseGuard = accountResponseGuard.get(guarded);
      expect(responseGuard && 'publish' in responseGuard).toBe(true);
      if (!responseGuard || !('publish' in responseGuard))
        throw Error('Missing team guard');
      const checkedWrite = expect(
        responseGuard.publish(write, stop.signal),
      ).rejects.toMatchObject({ code: 'authorization_denied' });
      try {
        await pinStarted.promise;
        withdraw();
      } finally {
        pinReleased.resolve();
      }
      await checkedWrite;
      expect(write).not.toHaveBeenCalled();
      roster.mockImplementation(liveBoard);

      const frames: unknown[] = [];
      mux = carrier
        .mux({
          signal: stop.signal,
          current: async () => context,
          publish: async () => {},
          send: async (frame, check, _caller, publish) => {
            const write = () => {
              check?.();
              frames.push(JSON.parse(frame));
            };
            if (publish) await publish(write);
            else write();
          },
          incoming: (async function* () {
            yield {
              type: 'open' as const,
              streamId: 'team-history',
              endpoint: 'session/follow',
              payload: {
                teamThreadId: root.threadId,
                args: {
                  request: {
                    address: {
                      kind: 'session',
                      sessionId: peer.nativeSessionId,
                    },
                  },
                },
              },
            };
            await socketEnd.promise;
          })(),
        })
        .catch((error) => {
          if (!stop.signal.aborted) throw error;
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'team-history',
          value: { marker: 'permitted' },
        });
      // The database withdrawal commits before its LISTEN hint is received.
      withdraw(false);
      nextFrame.resolve();
      await expect.poll(() => authorityChanged.size).toBe(0);
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'team-history',
        value: { marker: 'withdrawn' },
      });
      await expect(teamHistory()).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      if (!cross)
        expect(
          await publish(await history(peer.nativeSessionId)),
        ).toMatchObject({
          result: { ok: true },
        });
      await expect(publish(pendingHistory)).rejects.toMatchObject({
        code: 'authorization_denied',
      });
      expect(await publish(pendingCatalog)).toMatchObject({
        result: {
          value: { items: [...allowedRows.slice(0, cross ? 1 : 2), child] },
        },
      });
      if (cross) {
        lockDirectory.mockReturnValueOnce(new Set());
        expect(await publish(pendingCatalog)).toMatchObject({
          result: { value: { items: [] } },
        });
      }
      if (changedScope === 'target') {
        await carrier.delegationTeam?.(context, root.threadId, stop.signal);
        roster.mockClear();
        const refreshed = await catalog();
        expect(accountResponseGuard.has(refreshed)).toBe(false);
        expect(await publish(refreshed)).toMatchObject({
          result: { value: { items: [...allowedRows.slice(0, 1), child] } },
        });
        expect(roster).not.toHaveBeenCalled();
      }
    } finally {
      stop.abort();
      socketEnd.resolve();
      nextFrame.resolve();
      await mux;
      await carrier.close();
      vi.restoreAllMocks();
    }
  },
);

describe('account browser directory', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['during', 'after'] as const)(
    'reconciles a focus change %s the first access baseline and delivers source-free revocations',
    async (timing) => {
      const next = {
        ...root,
        threadId: randomUUID(),
        nativeSessionId: 'newly-focused-session',
      };
      const final = {
        ...root,
        threadId: randomUUID(),
        nativeSessionId: 'final-focused-session',
      };

      const late = {
        ...root,
        threadId: randomUUID(),
        nativeSessionId: 'late-inflight-session',
      };
      const restoredRoots = [
        late,
        ...Array.from({ length: 69 }, (_, index) => ({
          ...root,
          threadId: randomUUID(),
          nativeSessionId: 'restored-session-' + index,
        })),
      ];
      const grant = (id: string) => ({
        resource: { kind: 'session', id },
        actions: ['session/get'],
      });
      let restored = false;
      const baseline = (id: string) => ({
        type: 'baseline',
        owner: false,
        grants: [
          grant(id),
          ...(restored
            ? restoredRoots.map(({ nativeSessionId }) => grant(nativeSessionId))
            : []),
        ],
      });
      const remove = (id: string) => ({
        type: 'remove',
        resource: grant(id).resource,
      });
      const stop = new AbortController();
      const finish = deferred<void>();
      const waitingForInput = deferred<void>();
      const emit = deferred<void>();
      const emitLate = deferred<void>();
      const lateStarted = deferred<void>();
      const deliverLate = deferred<void>();
      const finalSnapshot = deferred<void>();
      const baselineStarted = deferred<void>();
      const deliverBaseline = deferred<void>();
      const snapshotStarted = deferred<void>();
      const allowSnapshot = deferred<void>();
      let visible = root;
      const directoryRoots = () =>
        visible === next
          ? [root, next, late]
          : restored
            ? [visible, ...restoredRoots]
            : [visible];
      let streams = 0;
      type Open = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host: root,
        revoked: stop.signal,
        assertCurrent: vi.fn(),
        owner: {
          acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
            async run() {
              return {
                revoked: stop.signal,
                async *streamPage() {
                  const read = ++streams;
                  if (read === 1) {
                    yield { scopeId, value: baseline(root.nativeSessionId) };
                    waitingForInput.resolve();
                    await emit.promise;
                    yield { scopeId, value: remove(root.nativeSessionId) };
                    yield {
                      scopeId,
                      value: { type: 'upsert', grant: grant(foreignId) },
                    };
                    await emitLate.promise;
                    yield {
                      scopeId,
                      value: {
                        type: 'upsert',
                        grant: grant(late.nativeSessionId),
                      },
                    };
                    await finish.promise;
                    return;
                  }
                  if (visible === final) finalSnapshot.resolve();
                  if (read === 2) {
                    snapshotStarted.resolve();
                    await allowSnapshot.promise;
                  }
                  yield { scopeId, value: baseline(visible.nativeSessionId) };
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<Open>>;
      vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
        directory: 'sealed-fixture',
      } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
      vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
        injections: [],
      } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
      vi.spyOn(
        database,
        'requireDEntryAccountSessionChangeRoot',
      ).mockImplementation(async (_context, _target, _host, check) => {
        await check?.({} as BusinessTransaction);
        return {
          identity: { employeeVersionId: 'version', employeeRevision: 1 },
          rootNativeSessionId: visible.nativeSessionId,
        } as Awaited<
          ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
        >;
      });
      vi.spyOn(database, 'readDEntryAccountDirectory').mockImplementation(
        async () =>
          ({
            roots: directoryRoots(),
          }) as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
      );
      const context = { sessionId: 'sidebar-login' } as RequestContext;
      const carrier = await createProductionAccountCarrier(async () => native)({
        initial: root,
        host: {
          ...root,
          instanceId: 'fixture-instance',
          generation: 'fixture-generation',
          leaseEpoch: 1,
        },
        jobId: 'fixture-job',
        workspaceId: root.workspaceId,
        context,
        signal: stop.signal,
      });
      const setDirectory = (revision: number) => {
        const directory: DEntryAccountDirectory = {
          revision,
          roots: directoryRoots(),
          workspace: {
            organizationId: root.organizationId,
            viewerId: root.personId,
            workspaceId: root.workspaceId,
            employees: [],
            sessions: [],
          },
          ...(revision === 3 && { nextCursor: 'next-page' }),
        };
        carrier.didPublishDirectory?.(directory);
        return directory;
      };
      setDirectory(1);
      const send = vi.fn<Parameters<typeof carrier.mux>[0]['send']>(
        async (raw) => {
          const frame = JSON.parse(raw);
          if (frame.streamId === 'access' && frame.value?.type === 'baseline') {
            baselineStarted.resolve();
            if (timing === 'during') await deliverBaseline.promise;
          }
          if (frame.value?.grant?.resource?.id === late.nativeSessionId) {
            lateStarted.resolve();
            await deliverLate.promise;
          }
        },
      );
      const frames = () =>
        send.mock.calls
          .map(([raw]) => JSON.parse(raw))
          .filter((frame) => frame.streamId === 'access')
          .map((frame) => frame.value);
      const sendBatch = vi.fn<
        NonNullable<Parameters<typeof carrier.mux>[0]['sendBatch']>
      >(async (rawFrames, _signal, sources) => {
        for (const raw of rawFrames)
          await send(raw, undefined, undefined, undefined, sources);
      });
      const mux = carrier
        .mux({
          signal: stop.signal,
          current: async () => context,
          publication: true,
          publish: vi.fn(),
          send,
          sendBatch,
          incoming: (async function* () {
            yield {
              type: 'open',
              streamId: 'access',
              endpoint: 'remoteAccess/follow',
              payload: { args: {} },
            } as const;
            await finish.promise;
          })(),
        })
        .catch((error: unknown) => {
          if (!stop.signal.aborted) throw error;
        });
      try {
        await baselineStarted.promise;
        const selectNext = () => {
          visible = next;
          setDirectory(2);
          carrier.setSelection?.(next, 2);
        };
        // Waiting for the next Guest frame proves the first baseline send
        // completed and the stream has installed its focus observer.
        if (timing === 'during') {
          selectNext();
          deliverBaseline.resolve();
        } else {
          await waitingForInput.promise;
          selectNext();
        }
        await snapshotStarted.promise;
        emit.resolve();
        await expect.poll(frames).toContainEqual(remove(root.nativeSessionId));
        expect(
          send.mock.calls.find(
            ([raw]) => JSON.parse(raw).value?.type === 'remove',
          )?.[4],
        ).toEqual([]);
        allowSnapshot.resolve();
        await expect.poll(frames).toContainEqual({
          type: 'upsert',
          grant: {
            ...grant(next.nativeSessionId),
            actions: ['session/get', 'schedule/list'],
          },
        });
        expect(streams).toBe(3);
        emitLate.resolve();
        await lateStarted.promise;
        visible = final;
        const firstPage = setDirectory(3);
        carrier.setSelection?.(final, 3, final.threadId, firstPage);
        await finalSnapshot.promise;
        deliverLate.resolve();
        await expect.poll(frames).toContainEqual({
          type: 'upsert',
          grant: {
            ...grant(final.nativeSessionId),
            actions: ['session/get', 'schedule/list'],
          },
        });
        expect(frames().filter((frame) => frame.type === 'remove')).toEqual([
          remove(root.nativeSessionId),
          remove(next.nativeSessionId),
          remove(late.nativeSessionId),
        ]);

        restored = true;
        const afterWithdrawal = frames().length;
        carrier.didPublishDirectory?.(
          {
            revision: 3,
            roots: restoredRoots,
          } as DEntryAccountDirectory,
          'next-page',
        );
        await expect
          .poll(() => frames().slice(afterWithdrawal))
          .toEqual(
            restoredRoots.map(({ nativeSessionId }) => ({
              type: 'upsert',
              grant: {
                ...grant(nativeSessionId),
                actions: ['session/get', 'schedule/list'],
              },
            })),
          );
        expect(frames().filter(({ type }) => type === 'baseline')).toHaveLength(
          1,
        );
        const [restorations, , sources, streamId] = sendBatch.mock.lastCall!;
        expect(restorations).toHaveLength(70);
        expect(sources?.map(({ nativeSessionId }) => nativeSessionId)).toEqual(
          restoredRoots.map(({ nativeSessionId }) => nativeSessionId),
        );
        expect(streamId).toBe('access');
      } finally {
        stop.abort();
        deliverBaseline.resolve();
        deliverLate.resolve();
        emitLate.resolve();
        emit.resolve();
        allowSnapshot.resolve();
        finish.resolve();
        await mux;
        await carrier.close();
      }
    },
  );

  it('keeps an admitted focus in native workspace updates while its directory receipt trails', async () => {
    const focused = {
      ...root,
      threadId: '4debfc3b-77c5-42e6-a262-8368e1e7dbce',
      nativeSessionId: 'newly-focused-session',
    };
    const workspace = {
      ...nativeWorkspace,
      sessionIds: [root.nativeSessionId, focused.nativeSessionId, foreignId],
    };
    const baseline = {
      type: 'baseline',
      value: {
        items: [workspace],
        archivedSessionIds: [],
        pinnedSessionIds: [],
      },
    };
    const stop = new AbortController();
    const update = deferred<void>();
    const finish = deferred<void>();
    const openTransient = deferred<void>();
    const openSurvivor = deferred<void>();
    const terminalWaiting = deferred<void>();
    let streams = 0;
    let focusInNativeWorkspace = false;
    let pendingBaseline: AbortSignal | undefined;
    type Open = Parameters<typeof createProductionAccountCarrier>[0];
    const native = {
      host: root,
      revoked: stop.signal,
      assertCurrent: vi.fn(),
      owner: {
        acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
          async run() {
            return {
              revoked: stop.signal,
              async *streamPage(_call: unknown, signal: AbortSignal) {
                const read = ++streams;
                const original = read === 1;
                if (read === 4) {
                  pendingBaseline = signal;
                  await new Promise<void>((resolve) => {
                    if (signal.aborted) resolve();
                    else
                      signal.addEventListener('abort', () => resolve(), {
                        once: true,
                      });
                  });
                  return;
                }
                yield {
                  scopeId,
                  value:
                    original || focusInNativeWorkspace
                      ? baseline
                      : {
                          ...baseline,
                          value: {
                            ...baseline.value,
                            items: read === 2 ? [] : [nativeWorkspace],
                          },
                        },
                };
                if (original) {
                  await update.promise;
                  yield { scopeId, value: { type: 'upsert', workspace } };
                  await finish.promise;
                }
              },
            };
          },
          async close() {},
        }),
      },
    } as unknown as Awaited<ReturnType<Open>>;
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: 'sealed-fixture',
    } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const pinTransaction = {} as BusinessTransaction;
    vi.spyOn(
      database,
      'requireDEntryAccountSessionChangeRoot',
    ).mockImplementation(async (_context, target, _host, checkCarrier) => {
      await checkCarrier?.(pinTransaction);
      return {
        identity: { employeeVersionId: 'version', employeeRevision: 1 },
        rootNativeSessionId:
          target.threadId === root.threadId
            ? root.nativeSessionId
            : focused.nativeSessionId,
      } as Awaited<
        ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
      >;
    });
    const readDirectory = vi
      .spyOn(database, 'readDEntryAccountDirectory')
      .mockResolvedValue({
        roots: [root, focused],
      } as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>);
    const open = createProductionAccountCarrier(async () => native);
    const context = { sessionId: 'sidebar-login' } as RequestContext;
    const carrier = await open({
      initial: root,
      host: {
        organizationId: root.organizationId,
        personId: root.personId,
        vmId: root.vmId,
        instanceId: 'fixture-instance',
        generation: 'fixture-generation',
        leaseEpoch: 1,
      },
      jobId: 'fixture-job',
      workspaceId: root.workspaceId,
      context,
      signal: stop.signal,
    });
    carrier.didPublishDirectory?.({
      revision: 1,
      roots: [root],
    } as DEntryAccountDirectory);
    let archiveOriginal = false;
    const send = vi
      .fn<Parameters<typeof carrier.mux>[0]['send']>()
      .mockImplementation(async (raw, _guard, _signal, _publish, sources) => {
        const frame = JSON.parse(raw);
        if (frame.streamId === 'transient' && frame.type === 'item')
          throw new database.DEntryAccountPublicationUnavailable(
            'pg-contention',
            Error('fixture before enqueue'),
          );
        if (
          archiveOriginal &&
          frame.streamId === 'workspace' &&
          sources?.some(
            ({ nativeSessionId }) => nativeSessionId === root.nativeSessionId,
          )
        )
          throw new database.DEntryAccountPublicationSourceDenied();
      });
    const finishFollow = vi.fn<
      NonNullable<Parameters<typeof carrier.mux>[0]['finishFollow']>
    >(async (_raw, caller) => {
      caller.throwIfAborted();
      await new Promise<never>((_, reject) => {
        caller.addEventListener('abort', () => reject(caller.reason), {
          once: true,
        });
        terminalWaiting.resolve();
      });
    });
    const mux = carrier
      .mux({
        signal: stop.signal,
        current: async () => context,
        publication: true,
        publish: vi.fn(),
        send,
        finishFollow,
        incoming: (async function* () {
          yield {
            type: 'open' as const,
            streamId: 'workspace',
            endpoint: 'workspace/follow',
            payload: { args: {} },
          };
          await openTransient.promise;
          if (stop.signal.aborted) return;
          yield {
            type: 'open' as const,
            streamId: 'transient',
            endpoint: 'workspace/follow',
            payload: { args: {} },
          };
          await terminalWaiting.promise;
          yield { type: 'cancel' as const, streamId: 'transient' };
          await openSurvivor.promise;
          if (stop.signal.aborted) return;
          yield {
            type: 'open' as const,
            streamId: 'survivor',
            endpoint: 'workspace/follow',
            payload: { args: {} },
          };
          await finish.promise;
        })(),
      })
      .catch((error) => {
        if (!stop.signal.aborted) throw error;
      });
    try {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
      expect(JSON.parse(send.mock.calls[0]![0])).toEqual({
        type: 'item',
        streamId: 'allrice-account-mux-seats-v1',
        value: { type: 'mux-seats', limit: 64 },
      });
      expect(native.assertCurrent).toHaveBeenCalledWith(
        context,
        expect.any(AbortSignal),
        pinTransaction,
      );
      const beforeFocus = readDirectory.mock.calls.length;
      carrier.setSelection?.(focused);
      await vi.waitFor(() => expect(streams).toBe(2));
      expect(send).toHaveBeenCalledTimes(2);
      carrier.setSelection?.({ ...focused });
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
      expect(
        JSON.parse(send.mock.lastCall![0]).value.workspace.sessionIds,
      ).toEqual([root.nativeSessionId]);
      // A fresh selection receipt admits the draft while its native
      // baseline is blocked. The actual delta can deliver the same member.
      focusInNativeWorkspace = true;
      carrier.setSelection?.(focused, 2, focused.threadId, {
        revision: 2,
        roots: [root, focused],
        workspace: {
          organizationId: root.organizationId,
          workspaceId: root.workspaceId,
          viewerId: root.personId,
          employees: [],
          sessions: [],
        },
      });
      await vi.waitFor(() => expect(pendingBaseline).toBeDefined());
      expect(send).toHaveBeenCalledTimes(3);
      update.resolve();
      await vi.waitFor(() => expect(pendingBaseline?.aborted).toBe(true));
      await vi.waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(3));
      expect(readDirectory.mock.calls.slice(beforeFocus)).toHaveLength(1);
      const [frame, , , , sources] = send.mock.lastCall!;
      expect(JSON.parse(frame).value).toEqual({
        type: 'upsert',
        workspace: {
          workspaceId: root.nativeWorkspaceId,
          sessionIds: [root.nativeSessionId, focused.nativeSessionId],
        },
      });
      expect(sources).toContainEqual(
        expect.objectContaining({ nativeSessionId: focused.nativeSessionId }),
      );
      openTransient.resolve();
      await vi.waitFor(() => expect(finishFollow).toHaveBeenCalledOnce());
      await vi.waitFor(() =>
        expect(send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
          expect.objectContaining({
            value: { type: 'stream-released', streamId: 'transient' },
          }),
        ),
      );
      const sent = send.mock.calls.length;
      carrier.setSelection?.(root);
      await vi.waitFor(() =>
        expect(
          send.mock.calls.slice(sent).map(([raw]) => JSON.parse(raw)),
        ).toContainEqual(
          expect.objectContaining({ type: 'item', streamId: 'workspace' }),
        ),
      );
      // Losing a source at the refresh send gate terminates only that stream.
      archiveOriginal = true;
      carrier.setSelection?.(focused);
      await expect
        .poll(() =>
          send.mock.calls
            .filter(([raw]) => {
              const frame = JSON.parse(raw);
              return frame.streamId === 'workspace' && frame.type === 'error';
            })
            .map((call) => call[4]),
        )
        .toEqual([[]]);
      openSurvivor.resolve();
      await expect
        .poll(() => send.mock.calls.map(([raw]) => JSON.parse(raw)))
        .toContainEqual(
          expect.objectContaining({ type: 'item', streamId: 'survivor' }),
        );
    } finally {
      stop.abort();
      update.resolve();
      openTransient.resolve();
      openSurvivor.resolve();
      terminalWaiting.resolve();
      finish.resolve();
      await mux;
      await carrier.close();
    }
  });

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
    const values = {
      tokenUsage: {
        uncachedInputTokens: 910,
        outputTokens: 50,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
      },
      subagentTiming: { settledMs: 109_000, lastTurnCompleted: true },
      subagentCatalog: [],
    };
    const projectedChild = {
      ...child,
      projections: { asOfSeq: 42, kind: 'sequenced', values },
    };
    const childWithPrivatePath = {
      ...projectedChild,
      cwd: '/private',
      projections: {
        ...projectedChild.projections,
        values: { ...values, title: 'Private title' },
      },
    };
    const idleChild = {
      ...projectedChild,
      running: false,
      agentAvailable: false,
      projections: { ...projectedChild.projections, kind: 'cached' },
    };
    const withdrawnChild = {
      ...childWithPrivatePath,
      sessionId: 'withdrawn-child',
      parentSessionId: colleague.nativeSessionId,
    };
    const lateWithdrawalId = 'child-withdrawn-at-delivery';
    const stoppedChild = { ...projectedChild, running: false };
    const ownedStatus = {
      type: 'emit',
      event: 'api-session/status',
      args: [childId, true],
    };
    const settledStatus = { ...ownedStatus, args: [childId, false] };
    const background = {
      ...ownedStatus,
      args: [colleague.nativeSessionId, true],
    };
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
    let eventSnapshot: object | undefined;
    const attached = new Set<string>();
    async function* events(scopeId: string) {
      yield {
        scopeId,
        value: { type: 'ready', clientId: 'client', host: { home: '/work' } },
      };
      yield { scopeId, value: staleAdded };
      expect(roots).toEqual([root]);
      roots = [root, colleague];
      eventSnapshot = { ...withdrawnChild, sessionId: lateWithdrawalId };
      yield { scopeId, value: lateStatus };
      eventSnapshot = undefined;
      expect(roots).toEqual([root]);
      roots = [root, colleague];
      yield { scopeId, value: added };
      childRegistered = true;
      for (const value of [
        foreignStatus,
        background,
        ownedStatus,
        added,
        settledStatus,
        reminderChanged,
      ]) {
        eventSnapshot =
          value === settledStatus ? stoppedChild : childWithPrivatePath;
        yield { scopeId, value };
      }
      eventSnapshot = undefined;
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
                    items: [
                      session,
                      eventSnapshot ?? { ...idleChild, cwd: '/private' },
                    ],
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
        async (_context, _selection, _vm, _signal, options) =>
          // The unselected colleague is outside the first directory page.
          ({
            roots: roots.filter(({ nativeSessionId }) =>
              options?.nativeSessionIds
                ? options.nativeSessionIds.includes(nativeSessionId)
                : nativeSessionId === root.nativeSessionId,
            ),
          }) as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
      );
    const resolveOriginWithRoot = async ({
      nativeSessionId,
    }: {
      nativeSessionId: string;
    }) => {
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
          rootNativeSessionId: colleague.nativeSessionId,
        } as Awaited<
          ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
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
        rootNativeSessionId: root.nativeSessionId,
      } as Awaited<
        ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
      >;
    };
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginWithRoot',
    ).mockImplementation(resolveOriginWithRoot);
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginsWithRoots',
    ).mockImplementation(async (_scope, ids) => {
      const result = new Map();
      for (const id of ids) {
        const entry = await resolveOriginWithRoot({ nativeSessionId: id });
        if (entry) result.set(id, entry);
      }
      return result;
    });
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
        eventItem({ ...added, args: [projectedChild] }),
        eventItem(ownedStatus),
        eventItem({ ...added, args: [projectedChild] }),
        eventItem({ ...added, args: [stoppedChild] }),
        eventItem(settledStatus),
      ]);
      expect(received).toContainEqual(eventItem(background));
      expect(
        readDirectory.mock.calls.some(
          (call) =>
            call[4]?.nativeSessionIds?.length === 1 &&
            call[4].nativeSessionIds[0] === colleague.nativeSessionId,
        ),
      ).toBe(true);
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
      // The parent isn't a catalog item. Both lookup and delivery must prove
      // it by id, even if it isn't on the displayed directory page.
      for (const call of readDirectory.mock.calls.slice(-2))
        expect(call[4]?.nativeSessionIds).toContain(root.nativeSessionId);
      // session/list takes one scope admission, independent of child count.
      expect(pin).toHaveBeenCalledTimes(3);
      expect(scheduleNotices()).toBe(2);
      withdrawDuringChildProof = true;
      expect(await catalog()).toEqual({
        ok: true,
        value: { items: [idleChild] },
      });
      roots = [root, colleague];
      const beforeSelection = readDirectory.mock.calls.length;
      carrier.setSelection?.(colleague);
      carrier.setSelection?.({ ...colleague });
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
      expect(
        readDirectory.mock.calls
          .slice(beforeSelection)
          .map(([, selection, , , options]) => ({
            selected: selection.threadId,
            ids: options?.nativeSessionIds,
          })),
      ).toEqual([
        {
          selected: colleague.threadId,
          ids: [colleague.nativeSessionId, root.nativeSessionId],
        },
      ]);

      // A later directory version needs a new read even for the same root.
      publishDirectory(4, [colleague, root]);
      carrier.setSelection?.({ ...colleague });
      carrier.setSelection?.({ ...colleague });
      await expect
        .poll(() => readDirectory.mock.calls.length - beforeSelection)
        .toBe(2);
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

  it('keeps catalog titles only when the business directory confirms the same title', () => {
    const id = root.nativeSessionId;
    const directory = {
      ...allowed,
      titles: new Map([[id, 'Renamed in account']]),
    };
    const readTitle = (title: string) =>
      projectAccountCatalog(
        'session/list',
        {
          items: [
            {
              sessionId: id,
              projections: { kind: 'sequenced', asOfSeq: 3, values: { title } },
            },
          ],
        },
        directory,
      );
    expect(readTitle('Renamed in account')).toEqual({
      items: [
        {
          sessionId: id,
          projections: {
            kind: 'sequenced',
            asOfSeq: 3,
            values: { title: 'Renamed in account' },
          },
        },
      ],
    });
    expect(readTitle('Protected fallback')).toEqual({
      items: [
        {
          sessionId: id,
          projections: { kind: 'sequenced', asOfSeq: 3, values: {} },
        },
      ],
    });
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
      seq: 13,
      changes: [{ key: 'modelSelection', val: modelSelection }],
    };
    expect(
      projectAccountCatalog('session/control', update, allowed, managed),
    ).toEqual({
      ...update,
      changes: [{ key: 'modelSelection', val: projected }],
    });
    expect(projectAccountCatalog('session/control', update, allowed)).toEqual(
      update,
    );
  });

  it('projects Remote Event readiness independently of the session directory', async () => {
    const context = { sessionId: 'sidebar-login' } as RequestContext;
    const signal = new AbortController().signal;
    const directory = vi.fn(async () => {
      throw new DOMException(
        'Temporary account directory timeout',
        'TimeoutError',
      );
    });
    const { projectNativeStreamItem } = createAccountStreamPublication({
      native: {
        adapter: undefined,
        host: {
          ...root,
          instanceId: 'vm-instance',
          leaseEpoch: 1,
          generation: 'host-generation',
        },
      },
      workspaceId: root.workspaceId,
      directory,
      catalogState: () => ({
        selection: root,
        publishedRoots: new Map(),
        publishedRevision: -1,
        selectionDirectoryRevision: 0,
      }),
    });
    const ready = {
      type: 'ready',
      clientId: 'remote-client',
      host: { home: '/work' },
    };
    await expect(
      projectNativeStreamItem(context, '$events', ready, signal),
    ).resolves.toEqual(ready);
    await expect(
      projectNativeStreamItem(
        context,
        '$events',
        { ...ready, extra: true },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'authorization_denied' });
    expect(directory).not.toHaveBeenCalled();

    await expect(
      projectNativeStreamItem(
        context,
        '$events',
        {
          type: 'emit',
          event: 'api-session/status',
          args: [root.nativeSessionId, true],
        },
        signal,
      ),
    ).rejects.toThrow('Temporary account directory timeout');
    expect(directory).toHaveBeenCalledExactlyOnceWith(context, signal, [
      root.nativeSessionId,
    ]);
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
          changes: [{ key: 'title', val: 'Other scope' }],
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
            {
              ...grant,
              actions: [
                'session/follow',
                'session/fork',
                'sessionStatus/mark',
                'session/events',
              ],
            },
            {
              resource: { kind: 'global' },
              actions: ['sessionStatus/follow', 'models/catalog'],
            },
          ],
        },
        allowed,
      ),
    ).toEqual({
      type: 'baseline',
      owner: false,
      grants: [
        {
          ...grant,
          actions: ['session/follow', 'session/events', 'schedule/list'],
        },
        { resource: { kind: 'global' }, actions: ['models/catalog'] },
      ],
    });
    expect(
      projectAccountCatalog(
        'remoteAccess/follow',
        {
          type: 'upsert',
          grant: {
            ...grant,
            actions: ['session/events', 'session/fork', 'sessionStatus/mark'],
          },
        },
        allowed,
      ),
    ).toEqual({
      type: 'upsert',
      grant: {
        ...grant,
        actions: ['session/events', 'schedule/list'],
      },
    });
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

  it('advertises account automation with no sessions only while the page grant is active', () => {
    const global = {
      resource: { kind: 'global' },
      actions: ['settings/describe'],
    };
    const directory = { roots: [] };
    const baseline = { type: 'baseline', owner: false, grants: [] };
    expect(
      projectAccountCatalog('remoteAccess/follow', baseline, directory),
    ).toEqual(baseline);
    expect(
      projectAccountCatalog(
        'remoteAccess/follow',
        { ...baseline, grants: [global] },
        directory,
      ),
    ).toEqual({
      ...baseline,
      grants: [
        { ...global, actions: ['settings/describe', 'schedule/catalog'] },
      ],
    });
    expect(
      projectAccountCatalog(
        'remoteAccess/follow',
        { type: 'remove', resource: global.resource },
        directory,
      ),
    ).toEqual({ type: 'remove', resource: global.resource });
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
  const host = {
    organizationId: root.organizationId,
    personId: root.personId,
    vmId: root.vmId,
    instanceId: 'child-job-vm-instance',
    leaseEpoch: 1,
    generation: 'child-job-host',
  };
  const acquirePrincipal = vi.fn();
  const stop = new AbortController();
  const openNative =
    vi.fn<Parameters<typeof createProductionAccountCarrier>[0]>();
  openNative.mockResolvedValue({
    host,
    revoked: stop.signal,
    assertCurrent: vi.fn(async () => {}),
    owner: { acquirePrincipal },
  } as unknown as Awaited<ReturnType<typeof openNative>>);
  const open = createProductionAccountCarrier(openNative);
  const input = {
    host,
    jobId: 'child-catalog-job',
    initial: root,
    workspaceId: root.workspaceId,
    signal: stop.signal,
    context: {
      requestId: 'child-job-request',
      sessionId: 'child-job-login',
      actor: { type: 'user', id: root.personId },
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    },
  } satisfies Parameters<typeof open>[0];
  vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
    directory: 'sealed-fixture',
  } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
  vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
    injections: [],
  } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
  vi.spyOn(database, 'readDEntryAccountDirectory').mockResolvedValue(
    allowed as Awaited<ReturnType<typeof database.readDEntryAccountDirectory>>,
  );
  const origins = vi.spyOn(database, 'readDEntryEmployeeSessionOriginWithRoot');
  origins.mockImplementation(
    async ({ nativeSessionId }) =>
      ({
        binding: {
          ...source,
          nativeSessionId,
          parentNativeSessionId:
            nativeSessionId === childId ? root.nativeSessionId : null,
        },
        rootNativeSessionId: root.nativeSessionId,
      }) as Awaited<
        ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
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
    const send = vi.fn<(frame: string) => Promise<void>>(async (raw) => {
      if (JSON.parse(raw).streamId === 'child-job-catalog') replied();
    });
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
    ).toEqual([childId]);
    expect(pin).toHaveBeenCalledOnce();
    expect(acquirePrincipal).not.toHaveBeenCalled();
    expect(send.mock.calls.map(([raw]) => JSON.parse(raw))).toContainEqual(
      expect.objectContaining({
        type: 'error',
        streamId: 'child-job-catalog',
        error: expect.objectContaining({ code: 'gateway/forbidden' }),
      }),
    );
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
  vi.spyOn(
    database,
    'readDEntryEmployeeSessionOriginWithRoot',
  ).mockResolvedValue({
    binding: { ...root, parentNativeSessionId: null },
    rootNativeSessionId: root.nativeSessionId,
  } as Awaited<
    ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
  >);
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
  vi.spyOn(database, 'assertDEntryAccountActiveRootOpen').mockResolvedValue();
  vi.spyOn(database, 'hasDEntryAccountSourcesA2Freeze').mockResolvedValue(
    false,
  );
  vi.spyOn(database, 'watchDEntryNativeAuthority').mockImplementation(
    async (_context, _input, _identity, signal) =>
      ({
        revoked: signal,
        async close() {},
      }) as Awaited<ReturnType<typeof database.watchDEntryNativeAuthority>>,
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
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginWithRoot',
    ).mockResolvedValue({
      binding: origin,
      rootNativeSessionId: root.nativeSessionId,
    } as Awaited<
      ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
    >);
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

describe('account command catalog, office preview, and publication terminal mux', () => {
  afterEach(() => vi.restoreAllMocks());

  const platformModelAdapter = {
    origin: 'http://localhost',
    capability: 'test',
    provider: 'openai-codex',
    model: 'gpt-6.2-sol',
    modelInfo: { id: 'gpt-6.2-sol', provider: 'openai-codex', name: 'Sol' },
    accountModelSelection: { connectionId: 'codex', platformApi: true },
  } satisfies NativeWebModelAdapter;

  async function setupCarrier(
    options: { goalEnabled?: boolean; adapter?: NativeWebModelAdapter } = {},
  ) {
    const life = new AbortController();
    const host = {
      organizationId: root.organizationId,
      personId: root.personId,
      vmId: root.vmId,
      instanceId: 'carrier-vm-instance',
      leaseEpoch: 1,
      generation: 'carrier-generation',
    };
    const employeeInstanceId = '00000000-0000-4000-8000-000000000011';
    const carrierRoot = { ...root, employeeInstanceId };
    const origin = {
      ...carrierRoot,
      cwd: '/work/employees/' + employeeInstanceId,
      parentNativeSessionId: null,
    };
    vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
      directory: '/fixture',
      manifestSha256: 'a'.repeat(64),
    });
    vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
      manifestSha256: 'a'.repeat(64),
      graph: {},
      injections: [],
    } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
    const readDirectory = vi
      .spyOn(database, 'readDEntryAccountDirectory')
      .mockResolvedValue({
        roots: [carrierRoot],
        workspace: {
          organizationId: root.organizationId,
          workspaceId: root.workspaceId,
          viewerId: root.personId,
          sessions: [],
          employees: [
            {
              id: randomUUID(),
              instanceId: employeeInstanceId,
              employeeId: randomUUID(),
              isDefault: true,
              currentVersion: {
                id: '00000000-0000-4000-8000-000000000099',
                manifest: { name: 'Primary' },
              },
              versions: [],
            },
          ],
        },
      } as unknown as Awaited<
        ReturnType<typeof database.readDEntryAccountDirectory>
      >);
    const rootIdentity = {
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      personId: root.personId,
      employeeInstanceId,
      employeeRevision: 2,
      employeeVersionId: '00000000-0000-4000-8000-000000000099',
      threadId: root.threadId,
    };
    vi.spyOn(
      database,
      'readDEntryEmployeeSessionOriginWithRoot',
    ).mockImplementation(async ({ nativeSessionId }) =>
      nativeSessionId === root.nativeSessionId
        ? ({
            binding: origin,
            rootNativeSessionId: root.nativeSessionId,
          } as unknown as Awaited<
            ReturnType<typeof database.readDEntryEmployeeSessionOriginWithRoot>
          >)
        : null,
    );
    const assertRootOpen = vi
      .spyOn(database, 'assertDEntryAccountActiveRootOpen')
      .mockResolvedValue();
    const hasA2Freeze = vi
      .spyOn(database, 'hasDEntryAccountSourcesA2Freeze')
      .mockResolvedValue(false);
    const pinRoot = vi
      .spyOn(database, 'requireDEntryAccountSessionChangeRoot')
      .mockResolvedValue({
        identity: rootIdentity,
        rootNativeSessionId: root.nativeSessionId,
        rootOriginDigest: 'root-origin-digest',
        rootBindingRef: 'root-binding-ref',
      } as unknown as Awaited<
        ReturnType<typeof database.requireDEntryAccountSessionChangeRoot>
      >);
    const authorityRevoke = new AbortController();
    let capturedVerifyRevision:
      ((signal: AbortSignal) => Promise<void>) | undefined;
    vi.spyOn(database, 'watchDEntryNativeAuthority').mockImplementation(
      async (_context, _input, _identity, signal, _feed, verifyRevision) => {
        capturedVerifyRevision = verifyRevision;
        return {
          revoked: AbortSignal.any([signal, authorityRevoke.signal]),
          observation: {
            subscribe: () => () => {},
            observeThroughCommit: async () => {},
          },
          async close() {},
        } as unknown as Awaited<
          ReturnType<typeof database.watchDEntryNativeAuthority>
        >;
      },
    );
    vi.spyOn(database, 'subscribeDEntryScopedChanges').mockImplementation(
      async () => ({
        async throughCommit() {},
        close: () => true,
      }),
    );

    const terminalIds = new Set<string>();
    const terminalInputs: unknown[] = [];
    const terminalStreamControllers: {
      push: (value: unknown) => void;
      end: () => void;
    }[] = [];
    const closeScope = vi.fn(async () => {
      terminalIds.clear();
    });
    const invokePage = vi.fn(
      async (
        call: { endpoint: string; args: Record<string, unknown> },
        signal: AbortSignal,
      ): Promise<{
        endpoint?: string;
        value: unknown;
        attachments: unknown[];
      }> => {
        signal.throwIfAborted();
        if (call.endpoint === 'commands/list') {
          return {
            value: [
              { name: 'file', description: 'Attach' },
              { name: 'plan', description: 'Plan mode' },
              { name: 'compact', description: 'Compact history' },
              { name: 'goal', description: 'Goal' },
              { name: 'model', description: 'Model' },
              { name: 'export', description: 'Export' },
            ],
            attachments: [],
          };
        }
        if (call.endpoint === 'terminal/create') {
          const req = call.args.request as { id: string };
          terminalIds.add(req.id);
          return {
            value: { id: req.id, state: 'running' },
            attachments: [],
          };
        }
        if (call.endpoint === 'terminal/list') {
          return {
            value: [...terminalIds].map((id) => ({ id })),
            attachments: [],
          };
        }
        if (call.endpoint === 'terminal/close') {
          terminalIds.delete(String(call.args.id));
          return { value: null, attachments: [] };
        }
        if (call.endpoint === 'terminal/rename') {
          return {
            value: { id: call.args.id, title: call.args.title },
            attachments: [],
          };
        }
        return { value: null, attachments: [] };
      },
    );
    const streamPage = vi.fn(
      (
        call: {
          scopeId: string;
          endpoint: string;
          args: Record<string, unknown>;
        },
        signal: AbortSignal,
      ) => {
        const queue: unknown[] = [];
        let done = false;
        let wake: (() => void) | undefined;
        const notify = () => {
          const next = wake;
          wake = undefined;
          next?.();
        };
        const ctrl = {
          push(value: unknown) {
            queue.push(value);
            notify();
          },
          end() {
            done = true;
            notify();
          },
        };
        terminalStreamControllers.push(ctrl);
        if (call.endpoint === 'terminal/retain') {
          queue.push({ type: 'retained' });
        } else if (call.endpoint === 'terminal/attach') {
          queue.push({
            type: 'snapshot',
            info: { id: call.args.id, state: 'running', title: 'bash' },
            writable: true,
            screen: '',
          });
        }
        signal.addEventListener('abort', notify, { once: true });
        return {
          send(frame: { type: string; value?: unknown }) {
            terminalInputs.push(frame);
            if (
              frame.type === 'input' &&
              frame.value &&
              typeof frame.value === 'object' &&
              'sequence' in frame.value
            ) {
              const seq = (frame.value as { sequence: number }).sequence;
              ctrl.push({ type: 'ack', sequence: seq });
              if ('data' in frame.value) {
                ctrl.push({
                  type: 'output',
                  sequence: seq,
                  data: String((frame.value as { data: string }).data),
                });
              }
            }
          },
          async *[Symbol.asyncIterator]() {
            while (!signal.aborted) {
              while (queue.length) {
                if (signal.aborted) return;
                yield { scopeId: call.scopeId, value: queue.shift() };
              }
              if (done || signal.aborted) return;
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
          },
        };
      },
    );
    const acquirePrincipal = vi.fn(() => ({
      async run() {
        return { revoked: life.signal, invokePage, streamPage };
      },
      close: closeScope,
    }));
    const native = {
      host,
      jobId: 'carrier-job',
      assertCurrent: vi.fn(async () => {}),
      authorizePreview: vi.fn(
        async (
          _ctx: RequestContext,
          sessionId: string,
          request: { path: string; baseFile?: string },
        ) => {
          if (sessionId !== root.nativeSessionId)
            throw new database.DataAccessError('authorization_denied');
          const resolved = accountPreviewPath(
            origin.cwd,
            request.path,
            request.baseFile,
          );
          return {
            ...resolved,
            sources: [
              {
                employeeInstanceId,
                employeeVersionId: '00000000-0000-4000-8000-000000000099',
                employeeRevision: 2,
                threadId: root.threadId,
                nativeSessionId: root.nativeSessionId,
                a2WriteOpen: true as const,
              },
            ],
          };
        },
      ),
      revoked: life.signal,
      owner: { acquirePrincipal },
      adapter: options.adapter,
      ...(options.goalEnabled && {
        goal: {
          get: vi.fn(),
          mutate: vi.fn(),
          command: vi.fn(),
          pause: vi.fn(),
          clear: vi.fn(),
        },
      }),
    } as unknown as Awaited<
      ReturnType<Parameters<typeof createProductionAccountCarrier>[0]>
    >;
    const context = {
      requestId: randomUUID(),
      sessionId: 'login-session-1',
      actor: { type: 'user', id: root.personId },
      organizationId: root.organizationId,
      workspaceId: root.workspaceId,
      memberships: [],
      authenticatedAt: new Date().toISOString(),
    } satisfies RequestContext;
    const carrier = await createProductionAccountCarrier(async () => native)({
      host: native.host,
      jobId: native.jobId,
      context,
      workspaceId: root.workspaceId,
      initial: carrierRoot,
      signal: life.signal,
    });
    const rpcWithContext = async (
      callerContext: RequestContext,
      method: string,
      args: object,
    ) => {
      const response = await carrier.rpc(
        callerContext,
        {
          accountId: 'test-account',
          endpoint: method,
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'rpc-' + method,
            method,
            payload: { args },
          }),
        },
        life.signal,
      );
      return (await response.json()).result;
    };
    const rpc = (method: string, args: object) =>
      rpcWithContext(context, method, args);
    return {
      carrier,
      context,
      life,
      rpc,
      rpcWithContext,
      readDirectory,
      pinRoot,
      assertRootOpen,
      hasA2Freeze,
      getVerifyRevision: () => capturedVerifyRevision,
      invokePage,
      acquirePrincipal,
      streamPage,
      closeScope,
      terminalInputs,
      terminalStreamControllers,
      authorityRevoke,
      carrierRoot,
    };
  }

  it('encodes the full platform model catalog with absent native reasoning defaults', async () => {
    const directory = (await readPlatformModelCatalog()).models;
    const models = directory.get('openai')!;
    vi.spyOn(database, 'readDEntryAccountModelPool').mockResolvedValue(
      models.map(({ id, reasoning }) => {
        const levels = reasoning?.efforts.map(({ id }) => id) ?? [];
        const defaultEffort =
          reasoning?.defaultEffort ?? PLATFORM_MODEL_DEFAULT_EFFORT;
        return {
          provider: 'openai',
          connectionId: 'configured-openai',
          credentialRevision: 1,
          model: id,
          defaultEffort,
          efforts: [...new Set([defaultEffort, ...levels])],
          explicitPolicy: false,
          platformDefault: id === 'gpt-4.1',
          platformDefaultConfigured: true,
        };
      }),
    );
    const f = await setupCarrier({ adapter: platformModelAdapter });
    f.invokePage.mockResolvedValueOnce({
      value: {
        default: { provider: 'deepseek', model: 'deepseek-v4-pro' },
        groups: [
          {
            id: 'deepseek',
            name: 'DeepSeek',
            models: directory.get('deepseek'),
          },
        ],
        routableProviders: ['deepseek'],
        failures: [],
      },
      attachments: [],
    });
    try {
      const result = await f.rpc('models/catalog', {});
      expect(result).toMatchObject({
        ok: true,
        value: { routableProviders: ['openai'] },
      });
      expect(result.value.default).toEqual({
        provider: 'openai',
        model: 'gpt-4.1',
      });
      expect(result.value.groups).toHaveLength(1);
      const wireModels = result.value.groups[0].models;
      expect(wireModels).toHaveLength(models.length);
      const reasoning = wireModels.find(
        ({ id }: { id: string }) => id === 'gpt-5-pro',
      )?.reasoning;
      expect(reasoning).toEqual({
        efforts: [expect.objectContaining({ id: 'high' })],
      });
    } finally {
      await f.carrier.close();
    }
  });

  it.each([
    {
      provider: 'openai',
      model: 'gpt-4.1',
      hasEfforts: false,
      nativeDefault: undefined,
      configuredDefault: undefined,
    },
    {
      provider: 'openai',
      model: 'gpt-5-pro',
      hasEfforts: true,
      nativeDefault: undefined,
      configuredDefault: 'high',
    },
    {
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      hasEfforts: true,
      nativeDefault: 'off',
      configuredDefault: undefined,
    },
  ] as const)(
    'publishes $provider/$model with native default reasoning and the durable proof',
    async ({
      provider,
      model,
      hasEfforts,
      nativeDefault,
      configuredDefault,
    }) => {
      const reasoning = (await readPlatformModelCatalog()).models
        .get(provider)
        ?.find(({ id }) => id === model)?.reasoning;
      const levels = reasoning?.efforts.map(({ id }) => id) ?? [];
      expect(levels.length > 0).toBe(hasEfforts);
      expect(reasoning?.defaultEffort).toBe(nativeDefault);

      const connectionId = randomUUID();
      const reasoningEffort = nativeDefault ?? PLATFORM_MODEL_DEFAULT_EFFORT;
      const proof = {
        connectionId,
        credentialRevision: 2,
        provider,
        model,
        efforts: [reasoningEffort],
      };
      vi.spyOn(database, 'readDEntryAccountModelSelection').mockResolvedValue({
        connectionId,
        revision: 3,
        selected: { provider, model, reasoningEffort },
      });
      vi.spyOn(database, 'readDEntryAccountModelPool').mockResolvedValue([
        {
          ...proof,
          efforts: [...new Set([...levels, reasoningEffort])],
          defaultEffort: configuredDefault ?? reasoningEffort,
          explicitPolicy: false,
          platformDefault: configuredDefault !== undefined,
          platformDefaultConfigured: configuredDefault !== undefined,
        },
      ]);
      const f = await setupCarrier({ adapter: platformModelAdapter });
      const target = f.carrierRoot;
      f.carrier.didPublishDirectory?.({
        revision: 1,
        roots: [target],
      } as DEntryAccountDirectory);
      const stop = deferred<void>();
      const projected = vi.fn();
      const mux = f.carrier
        .mux({
          signal: f.life.signal,
          current: async () => f.context,
          publication: true,
          publish: vi.fn(),
          async send(raw, _assertObserved, _caller, _publish, sources) {
            const { value } = JSON.parse(raw);
            const selection = value?.changes?.find(
              ({ key }: { key: string }) => key === 'modelSelection',
            );
            if (selection) projected(selection.val, sources);
          },
          incoming: (async function* () {
            yield {
              type: 'open' as const,
              streamId: 'model-control',
              endpoint: 'session/control',
              payload: { args: {} },
            };
            await stop.promise;
          })(),
        })
        .catch((error: unknown) => {
          if (!f.life.signal.aborted) throw error;
        });
      try {
        if (configuredDefault) {
          f.invokePage.mockResolvedValueOnce({
            value: {
              default: { provider: '', model: '' },
              groups: [],
              routableProviders: [],
              failures: [],
            },
            attachments: [],
          });
          const catalog = await f.rpc('models/catalog', {});
          expect(catalog.ok).toBe(true);
          expect(catalog.value.default).toEqual({
            provider,
            model,
            reasoningEffort: configuredDefault,
          });
          expect(catalog.value.groups[0].models[0].reasoning).toEqual({
            efforts: [expect.objectContaining({ id: configuredDefault })],
          });
        }
        await vi.waitFor(() =>
          expect(f.terminalStreamControllers).toHaveLength(1),
        );
        f.terminalStreamControllers[0]!.push({
          type: 'baseline',
          value: { projections: {} },
        });
        await vi.waitFor(() => expect(projected).toHaveBeenCalledOnce());
        expect(projected).toHaveBeenCalledWith(
          {
            next: {
              provider,
              model,
              ...(nativeDefault && { reasoningEffort: nativeDefault }),
            },
            lastUsed: null,
          },
          [
            expect.objectContaining({
              nativeSessionId: target.nativeSessionId,
              modelSelectionRevision: 3,
              modelRoutes: [proof],
            }),
          ],
        );
        if (configuredDefault) {
          const save = vi.spyOn(database, 'saveDEntryAccountModelSelection');
          save.mockImplementation(
            async (_context, _host, _root, _id, requested) => ({
              connectionId,
              credentialRevision: proof.credentialRevision,
              revision: 4,
              selected: {
                provider,
                model,
                reasoningEffort: requested.reasoningEffort ?? configuredDefault,
              },
            }),
          );
          const request = {
            sessionId: target.nativeSessionId,
            provider,
            model,
          };
          const result = await f.rpc('session/selectModel', { request });
          expect(save.mock.calls[0]?.[4]).toMatchObject({ reasoningEffort });
          expect(result.ok).toBe(true);
          expect(result.value.selected).toEqual({ provider, model });

          const explicit = await f.rpc('session/selectModel', {
            request: { ...request, reasoningEffort: configuredDefault },
          });
          expect(save.mock.calls[1]?.[4]).toMatchObject({
            reasoningEffort: configuredDefault,
          });
          expect(explicit.ok).toBe(true);
          expect(explicit.value.selected).toEqual({
            provider,
            model,
            reasoningEffort: configuredDefault,
          });
        }
      } finally {
        stop.resolve();
        f.life.abort();
        await mux;
        await f.carrier.close();
      }
    },
  );

  it('publishes final timing and usage together under the direct child pin', async () => {
    const f = await setupCarrier();
    const child = 'direct-child';
    const parent = f.carrierRoot;
    const ready = deferred<void>();
    const row = {
      sessionId: child,
      parentSessionId: parent.nativeSessionId,
      origin: 'subagent',
      running: false,
      blank: false,
      agentAvailable: false,
      updatedAt: 1,
    };
    const tokenUsage = {
      uncachedInputTokens: 220,
      outputTokens: 43,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    const subagentTiming = { settledMs: 1521, lastTurnCompleted: false };
    const edge = {
      type: 'projection',
      changes: [{ key: 'subagentTiming', val: subagentTiming }],
      seq: 28,
      sessionId: child,
    };
    const origins = vi
      .spyOn(database, 'readDEntryEmployeeSessionOriginsWithRoots')
      .mockResolvedValue(
        new Map([
          [
            child,
            {
              binding: {
                ...parent,
                nativeSessionId: child,
                parentNativeSessionId: parent.nativeSessionId,
              },
              rootNativeSessionId: parent.nativeSessionId,
            },
          ],
        ]) as Awaited<
          ReturnType<typeof database.readDEntryEmployeeSessionOriginsWithRoots>
        >,
      );
    f.carrier.didPublishDirectory?.({
      revision: 1,
      roots: [parent],
    } as DEntryAccountDirectory);
    const receipt = (asOfSeq: number) => ({
      endpoint: 'allrice/subagent-publication',
      attachments: [],
      value: {
        observedMs: 0,
        validForMs: 745,
        list: {
          items: [
            {
              ...row,
              projections: {
                kind: 'sequenced',
                asOfSeq,
                values: { tokenUsage, subagentTiming },
              },
            },
          ],
        },
        removed: [],
      },
    });
    f.invokePage
      .mockResolvedValueOnce(receipt(27))
      .mockResolvedValueOnce(receipt(31));
    const output: unknown[] = [];
    const sendPinned = vi.fn<
      NonNullable<Parameters<typeof f.carrier.mux>[0]['sendPinned']>
    >(async (_sources, signal, claim) => {
      const held = await claim(signal);
      if (held && Array.isArray(held.frame))
        output.push(...held.frame.map((frame) => JSON.parse(frame).value));
    });
    const send = vi.fn<(frame: string) => Promise<void>>(async () => {});
    const mux = f.carrier
      .mux({
        signal: f.life.signal,
        current: async () => f.context,
        publication: true,
        publish: vi.fn(),
        send,
        sendPinned,
        incoming: (async function* () {
          yield {
            type: 'open' as const,
            streamId: 'control',
            endpoint: 'session/control',
            payload: { args: {} },
          };
          await ready.promise;
        })(),
      })
      .catch((error: unknown) => {
        if (!f.life.signal.aborted) throw error;
      });
    try {
      await vi.waitFor(() => {
        expect(
          send.mock.calls.map(([frame]) => JSON.parse(frame)),
        ).not.toContainEqual(
          expect.objectContaining({ type: 'error', streamId: 'control' }),
        );
        expect(f.terminalStreamControllers).toHaveLength(1);
      });
      const stream = f.terminalStreamControllers[0]!;
      stream.push({ type: 'baseline', value: { projections: {} } });
      stream.push(edge);
      stream.push(edge);
      await expect
        .poll(() => output)
        .toEqual([
          {
            ...edge,
            seq: 31,
            changes: [
              { key: 'tokenUsage', val: tokenUsage },
              { key: 'subagentTiming', val: subagentTiming },
            ],
          },
        ]);
      expect(sendPinned).toHaveBeenCalledTimes(2);
      for (const [sources, , , streamId, mode] of sendPinned.mock.calls) {
        expect(sources).toEqual([
          expect.objectContaining({
            nativeSessionId: parent.nativeSessionId,
            directSubagentIds: [child],
          }),
        ]);
        expect([streamId, mode]).toEqual(['control', 'activity']);
      }
      expect(origins).toHaveBeenCalledTimes(2);
      expect(f.pinRoot).toHaveBeenCalledOnce();
      expect(f.invokePage.mock.calls.map(([call]) => call.args)).toEqual([
        { targets: [[child, parent.nativeSessionId]], terminalSeq: 28 },
        { targets: [[child, parent.nativeSessionId]], terminalSeq: 28 },
      ]);
    } finally {
      f.life.abort();
      ready.resolve();
      await mux;
      await f.carrier.close();
    }
  });

  it('filters /plan and /compact from commands/list while keeping /goal tied to native.goal', async () => {
    const withoutGoal = await setupCarrier({ goalEnabled: false });
    try {
      const result = await withoutGoal.rpc('commands/list', {
        agentId: root.nativeSessionId,
      });
      expect(result).toEqual({
        ok: true,
        value: [
          { name: 'file', description: 'Attach' },
          { name: 'model', description: 'Model' },
        ],
      });
    } finally {
      await withoutGoal.carrier.close();
    }

    const withGoal = await setupCarrier({ goalEnabled: true });
    try {
      const result = await withGoal.rpc('commands/list', {
        agentId: root.nativeSessionId,
      });
      expect(result).toEqual({
        ok: true,
        value: [
          { name: 'file', description: 'Attach' },
          { name: 'goal', description: 'Goal' },
          { name: 'model', description: 'Model' },
        ],
      });
    } finally {
      await withGoal.carrier.close();
    }
  });

  it('returns explicit gateway/invocation-unavailable for officeToPdf and rejects unauthorized paths', async () => {
    const f = await setupCarrier();
    try {
      expect(await f.rpc('officeKit/generation', {})).toEqual({
        ok: false,
        error: {
          code: 'gateway/invocation-unavailable',
          message: 'Office document preview is unavailable.',
          details: { endpoint: 'officeKit/generation' },
        },
      });
      expect(
        await f.rpc('officeKit/render', {
          workspaceFileScopeId: root.nativeSessionId,
          path: 'report.docx',
          priority: 'foreground',
        }),
      ).toEqual({
        ok: false,
        error: {
          code: 'gateway/invocation-unavailable',
          message: 'Office document preview is unavailable.',
          details: { endpoint: 'officeKit/render' },
        },
      });
      expect(
        await f.rpc('officeKit/render', {
          workspaceFileScopeId: foreignId,
          path: 'report.docx',
          priority: 'foreground',
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'gateway/forbidden' },
      });
      expect(
        await f.rpc('officeKit/render', {
          workspaceFileScopeId: root.nativeSessionId,
          path: '../etc/passwd',
          priority: 'foreground',
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'gateway/forbidden' },
      });
      // O(1) targeted authorization must never trigger a full directory scan.
      expect(f.readDirectory).not.toHaveBeenCalled();
    } finally {
      await f.carrier.close();
    }
  });

  it('isolates terminal/list, terminal/rename, and terminal/close by login owner and reaps idle terminals on authority loss', async () => {
    const f = await setupCarrier();
    try {
      expect(
        await f.rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-owned', cols: 80, rows: 24 },
        }),
      ).toMatchObject({ ok: true, value: { id: 'term-owned' } });
      expect(f.readDirectory).not.toHaveBeenCalled();

      // Single-authorization check: create/list/rename each run pinRoot ONCE
      // and terminal/list calls Guest terminal/list ONCE (no second sync sweep).
      f.pinRoot.mockClear();
      f.invokePage.mockClear();
      expect(
        await f.rpc('terminal/list', { sessionId: root.nativeSessionId }),
      ).toEqual({ ok: true, value: [{ id: 'term-owned' }] });
      expect(f.pinRoot).toHaveBeenCalledTimes(1);
      expect(
        f.invokePage.mock.calls.filter(
          ([call]) => call.endpoint === 'terminal/list',
        ),
      ).toHaveLength(1);
      f.pinRoot.mockClear();
      expect(
        await f.rpc('terminal/rename', {
          agentId: root.nativeSessionId,
          id: 'term-owned',
          title: 'Build shell',
        }),
      ).toEqual({
        ok: true,
        value: { id: 'term-owned', title: 'Build shell' },
      });
      expect(f.pinRoot).toHaveBeenCalledTimes(1);
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(1);

      // Verify terminalScope's native authority watcher rejects active A2 freeze.
      f.hasA2Freeze.mockResolvedValueOnce(true);
      await expect(
        f.getVerifyRevision()!(AbortSignal.timeout(5_000)),
      ).rejects.toBeInstanceOf(database.DEntryA2WriteFrozenError);

      // A different login session for the same user cannot see, rename, or close it.
      const otherLogin: RequestContext = {
        ...f.context,
        sessionId: 'other-login-session',
      };
      expect(
        await f.rpcWithContext(otherLogin, 'terminal/list', {
          sessionId: root.nativeSessionId,
        }),
      ).toEqual({ ok: true, value: [] });
      expect(
        await f.rpcWithContext(otherLogin, 'terminal/rename', {
          agentId: root.nativeSessionId,
          id: 'term-owned',
          title: 'Hijacked',
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'terminal/unavailable' },
      });
      expect(
        await f.rpcWithContext(otherLogin, 'terminal/close', {
          agentId: root.nativeSessionId,
          id: 'term-owned',
        }),
      ).toMatchObject({
        ok: false,
        error: { code: 'terminal/unavailable' },
      });
      // Still only the original terminalOwner scope (never fell back to use()).
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(1);

      // With zero active attach/retain streams, native authority revocation
      // immediately closes the terminalOwner scope and reaps the idle PTY.
      f.authorityRevoke.abort(
        new database.DataAccessError('authorization_denied'),
      );
      await vi.waitFor(() => expect(f.closeScope).toHaveBeenCalledOnce());
    } finally {
      await f.carrier.close();
    }
  });

  it('waits for a closing terminalScope before opening a fresh scope on concurrent terminal/create', async () => {
    const f = await setupCarrier();
    try {
      expect(
        await f.rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-1', cols: 80, rows: 24 },
        }),
      ).toMatchObject({ ok: true, value: { id: 'term-1' } });
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(1);

      let releaseOldClose!: () => void;
      let oldCloseStarted!: () => void;
      const oldCloseHeld = new Promise<void>((resolve) => {
        oldCloseStarted = resolve;
      });
      f.closeScope.mockImplementationOnce(async () => {
        oldCloseStarted();
        await new Promise<void>((resolve) => {
          releaseOldClose = resolve;
        });
      });

      const closing = f.rpc('terminal/close', {
        agentId: root.nativeSessionId,
        id: 'term-1',
      });
      await oldCloseHeld;

      // Fire terminal/create while the previous scope's close() is still in flight.
      let createdSettled = false;
      const creating = f
        .rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-2', cols: 80, rows: 24 },
        })
        .finally(() => {
          createdSettled = true;
        });
      await Promise.resolve();
      await Promise.resolve();
      expect(createdSettled).toBe(false);

      releaseOldClose();
      expect(await closing).toMatchObject({ ok: true });
      expect(await creating).toMatchObject({
        ok: true,
        value: { id: 'term-2' },
      });
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(2);
    } finally {
      await f.carrier.close();
    }
  });

  it('queues early uplink frames before attach settles, batches burst output over sendBatch, and sends single-stream error with empty sources', async () => {
    const f = await setupCarrier();
    try {
      expect(
        await f.rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-burst', cols: 80, rows: 24 },
        }),
      ).toMatchObject({ ok: true, value: { id: 'term-burst' } });

      const sent: { frame: Record<string, unknown>; sources: unknown }[] = [];
      const batchSizes: number[] = [];
      const incomingQueue: Record<string, unknown>[] = [];
      let wakeIncoming: (() => void) | undefined;
      let incomingDone = false;
      const pushIncoming = (msg: Record<string, unknown>) => {
        incomingQueue.push(msg);
        const w = wakeIncoming;
        wakeIncoming = undefined;
        w?.();
      };
      const muxStop = new AbortController();
      let holdFirstBatch: (() => void) | undefined;
      const firstBatchHeld = new Promise<void>((resolve) => {
        holdFirstBatch = resolve;
      });
      let releaseFirstBatch!: () => void;
      const gateFirstBatch = new Promise<void>((resolve) => {
        releaseFirstBatch = resolve;
      });
      const muxDone = f.carrier
        .mux({
          signal: muxStop.signal,
          publication: true,
          current: async () => f.context,
          publish: async () => {},
          incoming: {
            async *[Symbol.asyncIterator]() {
              while (!muxStop.signal.aborted) {
                while (incomingQueue.length) {
                  yield incomingQueue.shift() as never;
                }
                if (incomingDone) return;
                await new Promise<void>((resolve) => {
                  wakeIncoming = resolve;
                });
              }
            },
          },
          async send(raw, _assertObserved, _caller, _publish, sources) {
            sent.push({ frame: JSON.parse(raw), sources });
          },
          async sendBatch(frames, _caller, sources) {
            batchSizes.push(frames.length);
            if (batchSizes.length === 1) {
              holdFirstBatch?.();
              await gateFirstBatch;
            }
            for (const raw of frames)
              sent.push({ frame: JSON.parse(raw), sources });
          },
        })
        .catch((error: unknown) => {
          if (!muxStop.signal.aborted) throw error;
        });

      try {
        // Push open AND an immediate uplink write back-to-back before open settles.
        pushIncoming({
          type: 'open',
          streamId: 'attach-early',
          endpoint: 'terminal/attach',
          payload: {
            args: { agentId: root.nativeSessionId, id: 'term-burst' },
          },
        });
        pushIncoming({
          type: 'item',
          streamId: 'attach-early',
          value: { type: 'write', sequence: 1, data: 'early\r' },
        });

        await firstBatchHeld;
        // Push a burst of 6 output frames while the first sendBatch is in flight.
        const ctrl = f.terminalStreamControllers.at(-1)!;
        for (let seq = 2; seq <= 7; seq++) {
          ctrl.push({ type: 'output', sequence: seq, data: `line-${seq}\n` });
        }
        // Allow the stream producer to drain the burst into the pending batch
        // while the first sendBatch is still in flight.
        await new Promise((resolve) => setTimeout(resolve, 10));
        releaseFirstBatch();

        await vi.waitFor(() =>
          expect(
            sent.filter(
              (entry) =>
                entry.frame.type === 'item' &&
                entry.frame.streamId === 'attach-early' &&
                (entry.frame.value as { type?: string }).type === 'output',
            ),
          ).toHaveLength(7),
        );
        // Early write was queued and delivered once inputReady resolved.
        expect(f.terminalInputs).toContainEqual({
          type: 'input',
          value: { type: 'write', sequence: 1, data: 'early\r' },
        });
        // Burst frames were coalesced into a multi-frame batch (fewer sendBatch calls than frames).
        expect(batchSizes.some((size) => size > 1)).toBe(true);

        // Revoking the terminal root sends a single-stream error frame with
        // sources: [] (account-level proof) so the mux WS itself is not crashed.
        f.authorityRevoke.abort(
          new database.DataAccessError('authorization_denied'),
        );
        await vi.waitFor(() =>
          expect(sent).toContainEqual(
            expect.objectContaining({
              frame: expect.objectContaining({
                type: 'error',
                streamId: 'attach-early',
              }),
              sources: [],
            }),
          ),
        );
        expect(f.readDirectory).not.toHaveBeenCalled();
      } finally {
        incomingDone = true;
        muxStop.abort();
        wakeIncoming?.();
        await muxDone;
      }
    } finally {
      await f.carrier.close();
    }
  });

  it('emits an error frame instead of silently hanging when terminal/attach uplink throws a non-RemoteError', async () => {
    const f = await setupCarrier();
    try {
      expect(
        await f.rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-uplink-err', cols: 80, rows: 24 },
        }),
      ).toMatchObject({ ok: true });

      const baseStreamPage = f.streamPage.getMockImplementation()!;
      f.streamPage.mockImplementationOnce(
        (
          call: {
            scopeId: string;
            endpoint: string;
            args: Record<string, unknown>;
          },
          signal: AbortSignal,
        ) => {
          const inner = baseStreamPage(call, signal);
          return {
            ...inner,
            send() {
              throw Error('PTY_TRANSPORT_BROKEN');
            },
          };
        },
      );

      const sent: { frame: Record<string, unknown>; sources: unknown }[] = [];
      const incomingQueue: Record<string, unknown>[] = [];
      let wakeIncoming: (() => void) | undefined;
      let incomingDone = false;
      const pushIncoming = (msg: Record<string, unknown>) => {
        incomingQueue.push(msg);
        wakeIncoming?.();
      };
      const muxStop = new AbortController();
      const muxDone = f.carrier
        .mux({
          signal: muxStop.signal,
          publication: true,
          current: async () => f.context,
          incoming: {
            async *[Symbol.asyncIterator]() {
              while (!muxStop.signal.aborted) {
                while (incomingQueue.length)
                  yield incomingQueue.shift() as never;
                if (incomingDone) return;
                await new Promise<void>((resolve) => {
                  wakeIncoming = resolve;
                });
              }
            },
          },
          publish: async () => {},
          async send(frame, _obs, _caller, _pub, sources) {
            sent.push({ frame: JSON.parse(frame), sources });
          },
          async sendBatch(frames, _caller, sources) {
            for (const raw of frames)
              sent.push({ frame: JSON.parse(raw), sources });
          },
        })
        .catch((error: unknown) => {
          if (!muxStop.signal.aborted) throw error;
        });

      pushIncoming({
        type: 'open',
        streamId: 'attach-err',
        endpoint: 'terminal/attach',
        payload: {
          args: { agentId: root.nativeSessionId, id: 'term-uplink-err' },
        },
      });
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: expect.objectContaining({
              type: 'item',
              streamId: 'attach-err',
            }),
          }),
        ),
      );
      pushIncoming({
        type: 'item',
        streamId: 'attach-err',
        value: { type: 'write', sequence: 1, data: 'boom\r' },
      });
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: expect.objectContaining({
              type: 'error',
              streamId: 'attach-err',
            }),
            sources: [],
          }),
        ),
      );

      incomingDone = true;
      muxStop.abort();
      wakeIncoming?.();
      await muxDone;
    } finally {
      await f.carrier.close();
    }
  });

  it('runs terminal/retain and terminal/attach over publication mux on the exact terminal owner scope', async () => {
    const f = await setupCarrier();
    try {
      expect(
        await f.rpc('terminal/create', {
          agentId: root.nativeSessionId,
          request: { id: 'term-1', cols: 80, rows: 24 },
        }),
      ).toMatchObject({ ok: true, value: { id: 'term-1', state: 'running' } });
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(1);

      const sent: { frame: Record<string, unknown>; sources: unknown }[] = [];
      const incomingQueue: Record<string, unknown>[] = [];
      let wakeIncoming: (() => void) | undefined;
      let incomingDone = false;
      const pushIncoming = (msg: Record<string, unknown>) => {
        incomingQueue.push(msg);
        const w = wakeIncoming;
        wakeIncoming = undefined;
        w?.();
      };
      const muxStop = new AbortController();
      const muxDone = f.carrier
        .mux({
          signal: muxStop.signal,
          publication: true,
          current: async () => f.context,
          publish: async () => {},
          incoming: {
            async *[Symbol.asyncIterator]() {
              while (!muxStop.signal.aborted) {
                while (incomingQueue.length) {
                  yield incomingQueue.shift() as never;
                }
                if (incomingDone) return;
                await new Promise<void>((resolve) => {
                  wakeIncoming = resolve;
                });
              }
            },
          },
          async send(raw, _assertObserved, _caller, _publish, sources) {
            sent.push({ frame: JSON.parse(raw), sources });
          },
        })
        .catch((error: unknown) => {
          if (!muxStop.signal.aborted) throw error;
        });

      // Unowned terminal id yields terminal/unavailable without opening Guest stream.
      pushIncoming({
        type: 'open',
        streamId: 'missing-retain',
        endpoint: 'terminal/retain',
        payload: { args: { sessionId: root.nativeSessionId, id: 'unknown-t' } },
      });
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: expect.objectContaining({
              type: 'error',
              streamId: 'missing-retain',
              error: expect.objectContaining({ code: 'terminal/unavailable' }),
            }),
          }),
        ),
      );
      expect(f.streamPage).not.toHaveBeenCalled();

      // Retain and attach the owned terminal on the exact same owner scope.
      pushIncoming({
        type: 'open',
        streamId: 'retain-1',
        endpoint: 'terminal/retain',
        payload: { args: { sessionId: root.nativeSessionId, id: 'term-1' } },
      });
      pushIncoming({
        type: 'open',
        streamId: 'attach-1',
        endpoint: 'terminal/attach',
        payload: { args: { agentId: root.nativeSessionId, id: 'term-1' } },
      });
      await vi.waitFor(() => {
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: {
              type: 'item',
              streamId: 'retain-1',
              value: { type: 'retained' },
            },
            sources: [
              expect.objectContaining({
                employeeInstanceId: '00000000-0000-4000-8000-000000000011',
                employeeVersionId: '00000000-0000-4000-8000-000000000099',
                employeeRevision: 2,
                threadId: root.threadId,
                nativeSessionId: root.nativeSessionId,
                a2WriteOpen: true,
              }),
            ],
          }),
        );
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: expect.objectContaining({
              type: 'item',
              streamId: 'attach-1',
              value: expect.objectContaining({ type: 'snapshot' }),
            }),
          }),
        );
      });
      // Still the single terminalOwner principal scope (no duplicate acquirePrincipal).
      expect(f.acquirePrincipal).toHaveBeenCalledTimes(1);
      expect(sent[0]).toEqual({
        frame: {
          type: 'item',
          streamId: 'allrice-account-mux-seats-v1',
          value: { type: 'mux-seats', limit: 64 },
        },
        sources: [],
      });

      // Send write and resize uplink inputs and verify ack + echoed output.
      pushIncoming({
        type: 'item',
        streamId: 'attach-1',
        value: { type: 'write', sequence: 1, data: 'echo hi\r' },
      });
      pushIncoming({
        type: 'item',
        streamId: 'attach-1',
        value: { type: 'resize', sequence: 2, cols: 100, rows: 30 },
      });
      await vi.waitFor(() =>
        expect(sent).toContainEqual(
          expect.objectContaining({
            frame: {
              type: 'item',
              streamId: 'attach-1',
              value: { type: 'output', sequence: 1, data: 'echo hi\r' },
            },
          }),
        ),
      );
      expect(f.terminalInputs).toEqual([
        {
          type: 'input',
          value: { type: 'write', sequence: 1, data: 'echo hi\r' },
        },
        {
          type: 'input',
          value: { type: 'resize', sequence: 2, cols: 100, rows: 30 },
        },
      ]);

      // Cancel streams and close mux cleanly.
      pushIncoming({ type: 'cancel', streamId: 'attach-1' });
      pushIncoming({ type: 'cancel', streamId: 'retain-1' });
      await vi.waitFor(() => {
        for (const streamId of ['attach-1', 'retain-1'])
          expect(sent).toContainEqual(
            expect.objectContaining({
              frame: {
                type: 'item',
                streamId: 'allrice-account-mux-seats-v1',
                value: { type: 'stream-released', streamId },
              },
            }),
          );
      });
      incomingDone = true;
      muxStop.abort();
      wakeIncoming?.();
      await muxDone;

      // Close terminal and verify owner scope sweeps and closes.
      expect(
        await f.rpc('terminal/close', {
          agentId: root.nativeSessionId,
          id: 'term-1',
        }),
      ).toMatchObject({ ok: true });
      expect(f.closeScope).toHaveBeenCalledOnce();
    } finally {
      await f.carrier.close();
    }
  });
});
