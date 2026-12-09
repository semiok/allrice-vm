import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  dEntryEmployeeAgentPresetId,
  sameDEntryAccountHost,
  type DEntryAccountHostKey,
  type DEntryAccountWorkbenchRoot,
} from '@allrice/contracts';
import {
  authenticateSession,
  claimDEntryEmployeeSessionRoot,
  closeDEntryAuthorityFeeds,
  createChatSession,
  createDEntryAccountHostStore,
  createDEntryCutoverGateStore,
  createEmployeeInstance,
  createSession,
  dEntryReleasePolicyKey,
  pinDEntryEmployeeSession,
  publishDEntryAccountOutput,
  readDEntryAccountDirectory,
  requireDEntryNativeIdentity,
} from '@allrice/database';
import { expect, it, vi } from 'vitest';
import * as database from '../../../packages/database/src/core/client.ts';
import { createRuntimeFixtureDatabase } from '../../../packages/database/src/runtime.fixture.ts';
import { createRunAuthorityFixture } from '../../../packages/database/src/run-authority.fixture.ts';
import { summary } from '../../../packages/d-entry-principal/test/host-fixture.js';
import { deferred } from '../src/d-entry/native-entry.fixture.js';
import * as profile from '../src/d-entry/released-profile.js';
import type { BusinessTransaction } from '../src/person-vm/production-dentry-business.js';
import {
  accountPresentationMutationArgs,
  writeAccountPresentation,
} from '../src/native-web/account-presentation-rpc.js';
import { setupNativeWebFixture } from '../src/native-web/owner.native.fixture.js';
import { createProductionAccountCarrier } from '../src/native-web/production-account-carrier.js';

async function accountResource(
  db: Awaited<ReturnType<typeof createRuntimeFixtureDatabase>>['db'],
) {
  const {
    org: organizationId,
    user: personId,
    workspace: workspaceId,
  } = await createRunAuthorityFixture(db, { configure: false });
  const cutover = createDEntryCutoverGateStore(db);
  const plan = {
    cutoverId: randomUUID(),
    generation: '41',
    fence: randomUUID(),
    plan: 'a'.repeat(64),
  };
  await cutover.freeze(plan);
  await cutover.openOnce(plan, 'b'.repeat(64), async () => 'b'.repeat(64));
  await db`insert into allrice_settings(scope_type,key,value)
      values ('system', ${dEntryReleasePolicyKey}, ${db.json({
        revision: randomUUID(),
        defaultGeneration: '3.x',
        selections: [{ organizationId, personId }],
      })}) on conflict (scope_type,scope_id,key) do update set value=excluded.value`;
  const login = await createSession(personId);
  const authenticated = await authenticateSession(login.token, {
    organizationId,
    workspaceId,
  });
  if (!authenticated) throw Error('Fixture login missing');
  const context = authenticated;
  const employee = await createEmployeeInstance(context, {
    expectedOwnerId: personId,
    workspaceId,
    requestId: randomUUID(),
    profile: { name: '实时会话验收' },
  });
  const selection = { workspaceId, employeeInstanceId: employee.id };
  const identity = await requireDEntryNativeIdentity(context, selection);
  const host: DEntryAccountHostKey = {
    organizationId,
    personId,
    vmId: randomUUID(),
    instanceId: randomUUID(),
    generation: randomUUID(),
    leaseEpoch: 1,
  };
  const jobId = randomUUID();
  const nativeWorkspaceId = randomUUID();
  await db`insert into person_virtual_machines
      (person_id,vm_id,organization_id,phase,disk_tier,native_created,instance_id,lease_epoch,egress_receipt)
      values (${personId},${host.vmId},${organizationId},'running','warm',true,
        ${host.instanceId},${host.leaseEpoch},'{}')`;
  await db`insert into allrice_d_entry_account_hosts
      (person_id,organization_id,vm_id,instance_id,lease_epoch,generation,phase,job_id,last_activity_at)
      values (${personId},${organizationId},${host.vmId},${host.instanceId},${host.leaseEpoch},
        ${host.generation},'running',${jobId},clock_timestamp())`;
  async function createRoot(): Promise<DEntryAccountWorkbenchRoot> {
    const session = await createChatSession(
      context,
      { ...selection, title: '新建对话' },
      { executionGeneration: '4.0' },
    );
    const root = {
      ...selection,
      organizationId,
      personId,
      vmId: host.vmId,
      nativeWorkspaceId,
      threadId: session.id,
      nativeSessionId: randomUUID(),
      cwd: '/work/employees/' + employee.id,
    };
    const preset = {
      agentPreset: dEntryEmployeeAgentPresetId(
        employee.id,
        identity.employeeRevision,
        identity.employeeVersionId,
      ),
      employeeRevision: identity.employeeRevision,
      employeeVersionId: identity.employeeVersionId,
    };
    await db.begin(async (tx) => {
      await claimDEntryEmployeeSessionRoot(tx, root, {
        ...preset,
        instructions: 'Fixture only',
      });
      await pinDEntryEmployeeSession(tx, {
        ...root,
        parentNativeSessionId: null,
        preset,
      });
    });
    return root;
  }
  return { context, login, host, jobId, identity, createRoot };
}

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'publishes running status and persists the title for a new selection on the open account mux',
  { timeout: 30_000 },
  async () => {
    const fixture = await createRuntimeFixtureDatabase({ ownSchemaOnly: true });
    const { db } = fixture;
    vi.spyOn(database, 'getDatabase').mockReturnValue(db);
    const stop = new AbortController();
    const firstPrompt = deferred<void>();
    const releaseList = deferred<void>();
    const revokedPrompt = deferred<void>();
    const releaseRevokedFrame = deferred<void>();
    const afterArchive = deferred<void>();
    const afterDirectory = deferred<void>();
    const openFocusedEvents = deferred<void>();
    const finish = deferred<void>();
    let closeCarrier: (() => Promise<void>) | undefined;
    let mux: Promise<void> | undefined;
    try {
      const { context, login, host, jobId, createRoot } =
        await accountResource(db);
      const initial = await createRoot();
      const nativeTitle = '整理本周交付清单';
      const foreignId = randomUUID();
      const hosts = createDEntryAccountHostStore(db);
      let selected = initial;
      let listRequested = false;
      let frameWaiting = false;
      let subscribedEvents = 0;
      let focusedEventsWatching = false;
      const event = (id: string, running: boolean) => ({
        type: 'emit',
        event: 'api-session/status',
        args: [id, running],
      });
      const title = (sessionId: string, seq: number) => ({
        type: 'projection',
        sessionId,
        key: 'title',
        seq,
        value: nativeTitle,
      });
      const workspace = {
        workspaceId: initial.nativeWorkspaceId,
        sessionIds: [initial.nativeSessionId],
      };
      const workspaceDelta = {
        type: 'upsert',
        workspace: { ...workspace, label: '仍获授权的工作区' },
      };
      const workspaceOrder = {
        type: 'order',
        workspaceIds: [workspace.workspaceId],
      };
      type OpenNative = Parameters<typeof createProductionAccountCarrier>[0];
      const native = {
        host,
        jobId,
        revoked: stop.signal,
        async assertCurrent(
          _context: unknown,
          signal: AbortSignal,
          tx?: BusinessTransaction,
        ) {
          const current = await hosts.read(host.personId, tx);
          if (
            !current ||
            current.phase !== 'running' ||
            current.jobId !== jobId ||
            !sameDEntryAccountHost(current.key, host)
          )
            throw Error('Fixture Host is unavailable');
          signal.throwIfAborted();
        },
        owner: {
          acquirePrincipal: ({ scopeId }: { scopeId: string }) => ({
            async run() {
              return {
                revoked: stop.signal,
                async *stream() {
                  const focusedEvents = ++subscribedEvents > 1;
                  yield {
                    scopeId,
                    value: {
                      type: 'ready',
                      clientId: 'fixture',
                      host: { home: '/work' },
                    },
                  };
                  if (focusedEvents) {
                    focusedEventsWatching = true;
                    await finish.promise;
                    return;
                  }
                  await firstPrompt.promise;
                  yield { scopeId, value: event(foreignId, true) };
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, true),
                  };
                  await revokedPrompt.promise;
                  yield {
                    scopeId,
                    value: event(selected.nativeSessionId, false),
                  };
                },
                async *streamPage({ endpoint }: { endpoint: string }) {
                  if (endpoint === 'workspace/follow') {
                    yield {
                      scopeId,
                      value: {
                        type: 'baseline',
                        value: {
                          items: [workspace],
                          archivedSessionIds: [],
                          pinnedSessionIds: [],
                        },
                      },
                    };
                    await afterArchive.promise;
                    yield { scopeId, value: workspaceDelta };
                    yield { scopeId, value: workspaceOrder };
                    await finish.promise;
                    return;
                  }
                  yield {
                    scopeId,
                    value: { type: 'baseline', value: { projections: {} } },
                  };
                  await firstPrompt.promise;
                  yield {
                    scopeId,
                    value: title(selected.nativeSessionId, 1),
                  };
                  await afterArchive.promise;
                  yield { scopeId, value: title(initial.nativeSessionId, 2) };
                  await afterDirectory.promise;
                  yield { scopeId, value: title(selected.nativeSessionId, 3) };
                  yield { scopeId, value: title(initial.nativeSessionId, 3) };
                  await finish.promise;
                },
                async invokePage({
                  endpoint,
                  args,
                }: {
                  endpoint: string;
                  args: unknown;
                }) {
                  switch (endpoint) {
                    case 'session/list': {
                      expect(args).toEqual({ _request: {} });
                      const snapshot = {
                        value: {
                          items: [
                            summary(initial.nativeSessionId),
                            summary(selected.nativeSessionId),
                            summary(foreignId),
                          ],
                        },
                        attachments: [],
                      };
                      if (!listRequested) {
                        listRequested = true;
                        await releaseList.promise;
                      }
                      return snapshot;
                    }
                    case 'session/projections':
                      return {
                        value: {
                          kind: 'sequenced',
                          asOfSeq: 1,
                          values: { title: nativeTitle },
                        },
                        attachments: [],
                      };
                    default:
                      throw Error('Unexpected fixture RPC ' + endpoint);
                  }
                },
              };
            },
            async close() {},
          }),
        },
      } as unknown as Awaited<ReturnType<OpenNative>>;
      vi.spyOn(profile, 'readWorkerEmployeeWebSeal').mockResolvedValue({
        directory: 'test-profile',
      } as Awaited<ReturnType<typeof profile.readWorkerEmployeeWebSeal>>);
      vi.spyOn(profile, 'holdReleasedProfile').mockResolvedValue({
        injections: [],
      } as unknown as Awaited<ReturnType<typeof profile.holdReleasedProfile>>);
      const accountId = randomUUID();
      const carrier = await createProductionAccountCarrier(async () => native)({
        host,
        jobId,
        workspaceId: initial.workspaceId,
        context,
        signal: stop.signal,
        initial,
      });
      closeCarrier = carrier.close;
      const directory = () =>
        readDEntryAccountDirectory(context, selected, host.vmId, stop.signal, {
          allowArchivedAnchor: true,
        });
      const originalDirectory = await directory();
      carrier.didPublishDirectory?.({ revision: 1, ...originalDirectory });
      const frames: { type: string; streamId: string }[] = [];
      let denied: unknown;
      mux = carrier
        .mux({
          signal: stop.signal,
          publication: true,
          current: async (signal) => {
            signal.throwIfAborted();
            return context;
          },
          publish: async () => {},
          async send(serialized, _guard, signal, _publish, sources) {
            const frame = JSON.parse(serialized);
            if (frame.value?.type === 'order')
              expect(sources).toEqual([
                { employeeInstanceId: initial.employeeInstanceId },
              ]);
            const revokeDuringPublish =
              frame.value?.event === 'api-session/status' &&
              frame.value.args[1] === false;
            if (revokeDuringPublish) {
              frameWaiting = true;
              await releaseRevokedFrame.promise;
            }
            try {
              await publishDEntryAccountOutput(
                {
                  organizationId: initial.organizationId,
                  workspaceId: initial.workspaceId,
                  personId: initial.personId,
                  loginSessionId: login.id,
                  owner: {
                    accountId,
                    jobId,
                    vmId: host.vmId,
                    instanceId: host.instanceId,
                    generation: host.generation,
                    leaseEpoch: host.leaseEpoch,
                  },
                  sources: sources ?? [],
                },
                login.token,
                signal ?? stop.signal,
                () => frames.push(frame),
              );
            } catch (error) {
              if (revokeDuringPublish) denied = error;
              throw error;
            }
          },
          incoming: (async function* () {
            for (const endpoint of [
              '$events',
              'session/control',
              'workspace/follow',
            ])
              yield {
                type: 'open' as const,
                endpoint,
                streamId: endpoint,
                payload: { args: {} },
              };
            await openFocusedEvents.promise;
            yield {
              type: 'open' as const,
              endpoint: '$events',
              streamId: 'focused-events',
              payload: { args: {} },
            };
            await finish.promise;
          })(),
        })
        .catch((error) => {
          if (!stop.signal.aborted) throw error;
        });
      await expect.poll(() => frames.length).toBe(3);

      // The browser has selected its new admitted root while the last
      // published directory still contains just the original root.
      const queuedDirectory = { revision: 2, ...(await directory()) };
      selected = await createRoot();
      carrier.setSelection?.(selected, queuedDirectory.revision);
      carrier.didPublishDirectory?.(queuedDirectory);
      await expect.poll(() => listRequested).toBe(true);
      firstPrompt.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: event(selected.nativeSessionId, true),
        });
      releaseList.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: '$events',
          value: {
            type: 'emit',
            event: 'api-session/added',
            args: [
              {
                ...summary(selected.nativeSessionId),
                running: true,
                agentAvailable: true,
              },
            ],
          },
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(foreignId, true),
      });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(selected.nativeSessionId, 1),
        });
      await expect
        .poll(async () => {
          const [session] =
            await db`select title from allrice_chat_sessions where id=${selected.threadId}`;
          return {
            title: session?.title,
            streamErrors: frames.filter(({ type }) => type === 'error'),
          };
        })
        .toEqual({ title: nativeTitle, streamErrors: [] });
      const list = await carrier.rpc(
        context,
        {
          accountId,
          endpoint: 'session/list',
          envelope: JSON.stringify({
            type: 'client-request',
            rpcId: 'new-session-list',
            method: 'session/list',
            payload: { args: { _request: {} } },
          }),
        },
        stop.signal,
      );
      expect(
        (await list.json()).result.value.items.map(
          (item: { sessionId: string }) => item.sessionId,
        ),
      ).toEqual([initial.nativeSessionId, selected.nativeSessionId]);

      const bothRoots = await directory();
      carrier.didPublishDirectory?.({
        revision: 3,
        ...bothRoots,
        roots: bothRoots.roots.toSorted(
          (left, right) =>
            Number(right.nativeSessionId === selected.nativeSessionId) -
            Number(left.nativeSessionId === selected.nativeSessionId),
        ),
      });
      openFocusedEvents.resolve();
      await expect.poll(() => focusedEventsWatching).toBe(true);
      revokedPrompt.resolve();
      await expect.poll(() => frameWaiting).toBe(true);
      await db`update allrice_chat_sessions set archived_at=clock_timestamp() where id=${selected.threadId}`;
      afterArchive.resolve();
      // The unrelated root can still publish while the directory is stale.
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 2),
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceDelta,
        });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'workspace/follow',
          value: workspaceOrder,
        });
      carrier.didPublishDirectory?.({ revision: 4, ...(await directory()) });
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'focused-events',
          value: { type: 'emit', event: 'schedule/changed', args: [] },
        });
      afterDirectory.resolve();
      await expect
        .poll(() => frames)
        .toContainEqual({
          type: 'item',
          streamId: 'session/control',
          value: title(initial.nativeSessionId, 3),
        });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: 'session/control',
        value: title(selected.nativeSessionId, 3),
      });
      releaseRevokedFrame.resolve();
      await expect
        .poll(() => denied)
        .toMatchObject({ code: 'authorization_denied' });
      expect(frames).not.toContainEqual({
        type: 'item',
        streamId: '$events',
        value: event(selected.nativeSessionId, false),
      });
    } finally {
      stop.abort();
      firstPrompt.resolve();
      releaseList.resolve();
      revokedPrompt.resolve();
      releaseRevokedFrame.resolve();
      afterArchive.resolve();
      afterDirectory.resolve();
      openFocusedEvents.resolve();
      finish.resolve();
      try {
        try {
          await mux;
        } finally {
          await closeCarrier?.();
        }
      } finally {
        vi.restoreAllMocks();
        await fixture.close();
      }
    }
  },
);

it.skipIf(process.env.ALLRICE_RUN_DB_INTEGRATION !== '1')(
  'saves validated font settings through the real DSH settings RPC and reads them in a fresh scope',
  { timeout: 60_000 },
  async ({ onTestFinished }) => {
    const fixture = await createRuntimeFixtureDatabase({ ownDatabase: true });
    const databaseMock = vi
      .spyOn(database, 'getDatabase')
      .mockReturnValue(fixture.db);
    const roots: string[] = [];
    const cleanup: (() => Promise<void>)[] = [];
    onTestFinished(async () => {
      try {
        const closed = await Promise.allSettled(
          cleanup.reverse().map((close) => close()),
        );
        await Promise.all(
          roots.map((root) => rm(root, { recursive: true, force: true })),
        );
        for (const result of closed)
          if (result.status === 'rejected') throw result.reason;
      } finally {
        try {
          await closeDEntryAuthorityFeeds();
        } finally {
          vi.unstubAllEnvs();
          databaseMock.mockRestore();
          await fixture.close();
        }
      }
    });
    vi.stubEnv('DATABASE_URL', fixture.databaseUrl);
    const { context, host, identity, createRoot } = await accountResource(
      fixture.db,
    );
    const { threadId } = await createRoot();
    const requireDsh = createRequire(
      new URL(
        '../../../packages/dsh-web-composition/package.json',
        import.meta.url,
      ),
    );
    const cli = join(
      dirname(requireDsh.resolve('@deepseek-ai/dsh/package.json')),
      'lib/bin.js',
    );
    const native = await setupNativeWebFixture(cli, roots, cleanup, undefined, {
      accountHost: true,
      accountHostKey: host,
      identity,
      loginSessionId: context.sessionId,
      startupTimeoutMs: 20_000,
    });
    const signal = AbortSignal.timeout(15_000);
    const withPage = async <T>(
      use: (
        page: Awaited<
          ReturnType<ReturnType<typeof native.owner.acquirePrincipal>['run']>
        >,
        scopeId: string,
      ) => Promise<T>,
    ) => {
      const scopeId = randomUUID();
      const activity = native.owner.acquirePrincipal(
        {
          scopeId,
          access: 'page',
          identity: { ...identity, threadId: null },
        },
        signal,
        native.context,
      );
      try {
        return await use(await activity.run(signal), scopeId);
      } finally {
        await activity.close();
      }
    };
    const changes = accountPresentationMutationArgs.parse({
      ns: 'ui-theme',
      ops: [
        { op: 'set', path: ['fontSize'], value: 18 },
        { op: 'set', path: ['codeFontSize'], value: 13 },
        { op: 'set', path: ['terminalFontSize'], value: 16 },
      ],
    });
    const saved = {
      ns: 'ui-theme',
      value: { fontSize: 18, codeFontSize: 13, terminalFontSize: 16 },
    };
    await expect(
      withPage((page, scopeId) =>
        writeAccountPresentation(
          context,
          { ...identity, threadId },
          changes,
          page,
          scopeId,
          signal,
        ),
      ),
    ).resolves.toMatchObject({ value: saved });
    await expect(
      withPage((page, scopeId) =>
        page.invokePage(
          {
            kind: 'page',
            scopeId,
            endpoint: 'settings/describe',
            args: {},
          },
          signal,
        ),
      ),
    ).resolves.toMatchObject({
      value: {
        namespaces: expect.arrayContaining([
          expect.objectContaining({
            ns: saved.ns,
            value: expect.objectContaining(saved.value),
          }),
        ]),
      },
    });
  },
);
